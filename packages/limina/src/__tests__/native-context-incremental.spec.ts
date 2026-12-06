import { compareCodeUnits } from '#utils/collections';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { registerAnalysisRecordScan } from '../core/analysis-cache/record-iteration';
import { bindResolutionExecutionInputs } from '../core/analysis-cache/resolution-execution-inputs';
import { occurrenceKey } from '../core/analysis-cache/semantic-state';
import {
  parseAnalysisSnapshot,
  parseStoredAnalysisSnapshot,
} from '../core/analysis-cache/snapshot-schema';
import { validatedSnapshot } from '../core/analysis-cache/snapshot-validation';
import { createImportAnalysisContext } from '../core/import-analysis/runner';
import {
  createTypeScriptDependencyContext,
  createWorkspaceSourceBoundary,
} from '../core/typescript-semantic';
import type { TypeScriptSemanticProject } from '../core/typescript-semantic/contracts';
import { composeNativeContext } from '../core/typescript-semantic/native-context-composition';
import { nativeContextInputs } from '../core/typescript-semantic/native-context-inputs';
import { NativeDependencyContext } from '../core/typescript-semantic/native-dependency-context';
import {
  nativeFingerprint,
  nativeSourceTextVersion,
} from '../core/typescript-semantic/native-file-identity';
import { NativeObservationAdapter } from '../core/typescript-semantic/native-observation-adapter';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { roundTripAnalysisSnapshot } from './helpers/analysis-snapshot';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it('preserves the JSON source fingerprint for large declarations with escaped text and surrogate pairs', () => {
  const prefix = 'a'.repeat(65_535);
  const suffix = '"\\\n漢字'.repeat(20_000);
  const source = `${prefix}🚀\u{D800}\0\u{DC00}${suffix}`;
  const expected = createHash('sha256')
    .update(JSON.stringify(source))
    .digest('hex');
  expect(nativeFingerprint(source)).toBe(expected);
});

it('rechecks source text on an updated compiler node and on a separate syntax input', () => {
  const source = ts.createSourceFile(
    'main.ts',
    'export {}',
    ts.ScriptTarget.Latest,
  );
  const digest = (text: string) =>
    createHash('sha256').update(JSON.stringify(text)).digest('hex');
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    digest('export {}'),
  );
  source.text = 'export const value = 1';
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    digest('export const value = 1'),
  );
  expect(nativeSourceTextVersion('overlay', source)).toBe(digest('overlay'));
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    digest('export const value = 1'),
  );
});

it('keeps canonical proof identities across shared wrappers and mutable replacements', () => {
  const mutable = { z: { later: 2, first: 1 }, a: ['second', 'first'] };
  const published = freezeNativeData(mutable);
  const reordered = { a: ['second', 'first'], z: { first: 1, later: 2 } };
  const expected = nativeFingerprint([reordered]);
  expect(nativeFingerprint([published])).toBe(expected);
  expect(nativeFingerprint([published])).toBe(expected);
  mutable.z.first = 3;
  expect(nativeFingerprint([mutable])).not.toBe(expected);
  expect(nativeFingerprint([published])).toBe(expected);
  expect(nativeFingerprint([freezeNativeData(mutable)])).not.toBe(expected);
  expect(
    nativeFingerprint([{ ...reordered, a: ['first', 'second'] }]),
  ).not.toBe(expected);
});

it.each(['member-version', 'target-identity'] as const)(
  'requalifies changed coverage after validating a restored DTO (%s)',
  (change) => {
    const f = fixture();
    f.write(
      'a.ts',
      'import { value } from "./value"; export { value } from "./value";',
    );
    f.write('value.ts', 'export const value = 1;');
    const project = f.project(['a.ts', 'value.ts']);
    const first = collect(project);
    const snapshot = structuredClone(first.cache.snapshot());
    expect(validatedSnapshot(snapshot)).toBe(snapshot);
    const native = Object.values(snapshot.contexts).find(
      (record) => record.native!.snapshot.resolutions.length > 0,
    )!.native!;
    if (change === 'member-version') {
      const config = native.snapshot.coverageIndexes[0]!.configurations.find(
        (entry) => entry.state === 'enumerated',
      )!;
      if (config.state !== 'enumerated')
        throw new Error('Missing fixture members.');
      Object.assign(config.members[0]!.physical, { inputVersion: 'stale' });
    } else {
      Object.assign(native.snapshot.resolutions[0]!.target!.physical, {
        canonicalId: 'different-file',
      });
    }
    expect(validatedSnapshot(snapshot)).toBeUndefined();
    const cache = new NativeAnalysisCache('test', snapshot, 'config');
    expect(cache.restoreContext(project)).toBeUndefined();
    expect(cache.metrics.restoredContexts ?? 0).toBe(0);
  },
);

it.each(['query', 'project', 'importer'] as const)(
  'revalidates a stored Native context when its %s binding changes',
  (change) => {
    const f = fixture();
    f.write('a.ts', 'import "./dep";');
    f.write('dep.ts', 'export {};');
    const project = f.project(['a.ts', 'dep.ts']);
    const first = collect(project);
    const snapshot = parseStoredAnalysisSnapshot(
      serializedSnapshot(first.cache),
      'test',
      'config',
    )!;
    const [id, record] = Object.entries(snapshot.contexts)[0]!;
    const control = new NativeAnalysisCache('test', snapshot, 'config');
    const restored = control.restoreContext(project)!;
    const [occurrence] = restored.getImportRecords(f.file('a.ts'));
    expect(
      restored.getDependencyFact(occurrence).resolution.target,
    ).toMatchObject({
      resolvedFileName: f.file('dep.ts'),
    });
    expect(control.metrics.semanticPrograms).toBe(0);

    const altered = new NativeAnalysisCache(
      'test',
      change === 'importer'
        ? missingStoredImporter(snapshot, record.sources[f.file('a.ts')]!)
        : snapshot,
      'config',
    );
    if (change === 'query') {
      const key = record.queryIds[0]!;
      altered.queries[key] = {
        ...snapshot.queries[key],
        contextId: 'another-context',
      };
    } else if (change === 'project') {
      const state = snapshot.projects[id];
      altered.projects[id] = {
        ...state,
        members: state.members.filter((file) => file !== f.file('dep.ts')),
      };
    }
    expect(altered.restoreContext(project)).toBeUndefined();
    expect(altered.metrics.restoredContexts ?? 0).toBe(0);
  },
);

function missingStoredImporter(
  snapshot: ReturnType<NativeAnalysisCache['snapshot']>,
  key: string,
) {
  const importers = { ...snapshot.importers };
  delete importers[key];
  return {
    ...snapshot,
    header: { ...snapshot.header, revision: randomUUID() },
    importers,
  };
}

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-programless-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  const fixtureFiles = new Set<string>();
  const write = (name: string, text: string | Buffer) => {
    fixtureFiles.add(name);
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), text);
  };
  write('tsconfig.json', '{}');
  const project = (
    names: string[],
    options: ts.CompilerOptions = {},
  ): TypeScriptSemanticProject => {
    // Explicit fixture selection, independent of resolutions and compiler roots.
    const writeConfig = (name: string, members: string[]) => {
      const text = JSON.stringify({
        compilerOptions: { allowJs: true },
        files: members,
      });
      if (!existsSync(file(name)) || readFileSync(file(name), 'utf8') !== text)
        write(name, text);
    };
    writeConfig('tsconfig.json', names);
    const support = [...fixtureFiles].filter(
      (name) => /\.[cm]?[jt]sx?$/u.test(name) && !names.includes(name),
    );
    writeConfig('tsconfig.support.json', support);
    const selected = [
      'tsconfig.json',
      ...(support.length > 0 ? ['tsconfig.support.json'] : []),
    ];
    return {
      configPath: file('tsconfig.json'),
      fileNames: names.map((name) => file(name)),
      admissionMode: 'coverage-bounded',
      compilationObligationScope: 'generated-declaration-project-v1',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      options: {
        noLib: true,
        types: [],
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        ...options,
      },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        [...names, ...support].map((name) => file(name)),
        undefined,
        readFixtureSourceCoverage(selected.map((name) => file(name))),
      ),
    };
  };
  return { file, write, project };
}

it('keeps generated checker targets mutable without sharing origin edits or merging different requests', () => {
  const f = fixture();
  f.write(
    'a.ts',
    '/// <reference path="./item.d.ts" />\nexport type { Item } from "./item";\nimport "./view.vue";',
  );
  f.write('item.d.ts', 'export type Item = string;');
  const project = f.project(['a.ts', 'item.d.ts']);
  const imports = createImportAnalysisContext();
  function read(name: string) {
    f.write(name, '{"extends":"./tsconfig.json"}');
    const configPath = f.file(name);
    const context = createTypeScriptDependencyContext({
      ...project,
      configPath,
      sourceConfigPath: project.configPath,
    });
    try {
      const targets = new Map(
        context.getImportRecords(f.file('a.ts')).map((record) => {
          const evidence = imports.resolveCheckerImportEvidence(
            record,
            record.filePath,
            project.options,
            {
              configPath,
              resolverConfigPath: project.configPath,
              extensions: ['.ts', '.vue'],
              checkerPresets: ['tsc'],
              semanticFamily: 'typescript',
              typeScriptSemanticContext: context,
            },
          );
          return [record.specifier, evidence.typeScriptResolution];
        }),
      );
      expect(targets.get('./item.d.ts')!.resolvedFileName).toBe(
        f.file('item.d.ts'),
      );
      expect(targets.get('./item.d.ts')!.resolutionOrigin).toBeUndefined();
      return targets;
    } finally {
      context.dispose();
    }
  }
  try {
    const first = read('tsconfig.first.json');
    expect(first.get('./view.vue')).toBeNull();
    expect(first.get('./item')?.resolutionOrigin?.target).toBe(
      f.file('item.d.ts'),
    );
    f.write('view.vue', '<template />');
    const second = read('tsconfig.second.json');
    expect(second.get('./view.vue')?.resolvedBy).toBe('checker-source');
    first.get('./item')!.resolutionOrigin!.target = 'changed';
    expect(second.get('./item')!.resolutionOrigin!.target).toBe(
      f.file('item.d.ts'),
    );
  } finally {
    imports.dispose?.();
  }
});

function collect(
  project: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const restored =
    previous === undefined
      ? undefined
      : parseAnalysisSnapshot(serializedSnapshot(previous), 'test', 'config');
  if (previous !== undefined) expect(restored).toBeDefined();
  const cache = new NativeAnalysisCache('test', restored, 'config');
  const context =
    cache.restoreContext(project) ??
    createTypeScriptDependencyContext(project, { analysisCache: cache });
  const members = [...context.getContributionFileNames!()];
  const records = members.flatMap((file) => [
    ...context.getImportRecords(file),
  ]);
  const facts = records.map((record) => context.getDependencyFact(record));
  const targets = [
    ...new Set(
      facts.flatMap((fact) =>
        fact.referenceRequirement === null
          ? []
          : [fact.referenceRequirement.targetFileName],
      ),
    ),
  ].sort(compareCodeUnits);
  if ('dispose' in context && typeof context.dispose === 'function')
    context.dispose();
  return { cache, records, facts, members, targets };
}

describe('bounded compiler context replacement and incremental inputs', () => {
  it('preserves module specifier code units in stored and restored compiler facts', () => {
    const f = fixture();
    const names = [
      './missing-漢字🚀',
      './missing-\u{D800}',
      './missing-\u{DC00}',
    ];
    f.write(
      'a.ts',
      names.map((name) => `import ${JSON.stringify(name)};`).join('\n'),
    );
    const project = f.project(['a.ts']);
    const cold = collect(project);
    const restored = collect(project, cold.cache);
    for (const { records, cache } of [cold, restored]) {
      expect(records.map((record) => record.specifier)).toEqual(names);
      const requests = Object.values(cache.contexts).flatMap(
        (entry) => entry.native?.snapshot.requests ?? [],
      );
      expect(requests.map((request) => request.specifier)).toEqual(names);
    }
  });

  function observe(
    project: TypeScriptSemanticProject,
    observationRootNames?: readonly string[],
  ) {
    const options = { ...nativeContextInputs(project), observationRootNames };
    const adapter = new NativeObservationAdapter(options);
    return { adapter, context: new NativeDependencyContext(options, adapter) };
  }

  it.each(['augmentation', 'import'] as const)(
    'replaces a zero-request source and preserves support only with a real %s inclusion',
    (role) => {
      const f = fixture();
      f.write('dirty.ts', 'import "./env.js"; export {};');
      f.write(
        'clean.ts',
        role === 'augmentation'
          ? 'export {}; declare module "./env.js" {}'
          : 'import "./env.js"; export {};',
      );
      writeFileSync(
        f.file('env.d.ts'),
        'export type { Value } from "./producer.js";',
      );
      f.write('producer.ts', 'export interface Value {}');
      const project = f.project(['dirty.ts', 'clean.ts']);
      const before = observe(project).context;
      expect(before.hasSourceFile(f.file('env.d.ts'))).toBe(true);
      const priorClean = before.getImportRecords(f.file('clean.ts'))[0]!;
      expect(before.getDependencyFact(priorClean).admission).toBe('admitted');

      f.write('dirty.ts', 'export const edited = 1;');
      const shard = observe(project, [f.file('dirty.ts')]);
      const assembled = composeNativeContext({
        adapter: shard.adapter,
        observed: shard.context,
        previous: before,
        reusableFiles: new Set([f.file('clean.ts'), f.file('env.d.ts')]),
      })?.context;
      const cold = observe(project).context;
      expect(assembled?.getImportRecords(f.file('dirty.ts'))).toEqual([]);
      expect(assembled?.hasSourceFile(f.file('env.d.ts'))).toBe(
        role === 'import',
      );
      expect(assembled?.getImportRecords(f.file('env.d.ts'))).toEqual(
        cold.getImportRecords(f.file('env.d.ts')),
      );
      const currentClean = assembled?.getDependencyFact(priorClean);
      expect(currentClean?.admission).toBe(
        cold.getDependencyFact(priorClean).admission,
      );
      expect(currentClean?.nativeEvidence?.origin.context.id).toBe(
        shard.context.identity,
      );
    },
  );

  it('keeps a clean root local when the dirty Program loads it through a package alias', () => {
    const f = fixture();
    f.write('package.json', '{"type":"module"}');
    f.write('dirty.ts', 'import "helper"; export {};');
    f.write(
      'helper/package.json',
      '{"name":"helper","type":"module","exports":"./index.ts"}',
    );
    f.write('helper/index.ts', 'export { value } from "../producer.js";');
    f.write('producer.ts', 'export const value = 1;');
    mkdirSync(f.file('node_modules'));
    symlinkSync(f.file('helper'), f.file('node_modules/helper'), 'junction');
    const project = f.project(['dirty.ts', 'helper/index.ts'], {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    });
    const before = observe(project).context;
    f.write('dirty.ts', 'import "helper"; export const edited = 1;');
    const shard = observe(project, [f.file('dirty.ts')]);
    const record = shard.context.getImportRecords(
      f.file('helper/index.ts'),
    )[0]!;
    expect(
      shard.context.getDependencyFact(record).referenceRequirement,
    ).toBeNull();
    const assembled = composeNativeContext({
      adapter: shard.adapter,
      observed: shard.context,
      previous: before,
      reusableFiles: new Set([f.file('helper/index.ts')]),
    });
    expect(assembled?.restoredFiles.has(f.file('helper/index.ts'))).toBe(true);
    expect(
      assembled?.context.getDependencyFact(record).referenceRequirement,
    ).toEqual({
      kind: 'compiler-membership',
      targetFileName: f.file('producer.ts'),
    });
  });

  it('reuses the unchanged peer callback and rebuilds the edited import in the current Program', () => {
    const f = fixture();
    f.write('a.ts', 'import "./one";');
    f.write('b.ts', 'import "./one";');
    f.write('one.ts', 'export {};');
    f.write('two.ts', 'export {};');
    const names = ['a.ts', 'b.ts', 'one.ts', 'two.ts'];
    const first = collect(f.project(names));
    expect(first.cache.metrics.resolverCalls).toBe(2);
    f.write('a.ts', 'import "./two";');
    const project = f.project(names);
    const warm = collect(project, first.cache);
    const cold = collect(project);
    expect(warm.cache.metrics.resolverCalls).toBe(1);
    expect(warm.cache.metrics.queryHits).toBe(1);
    expect(warm.cache.metrics.syntaxFactBuilds).toBe(1);
    expect(warm.records).toEqual(cold.records);
    expect(warm.facts.map((fact) => fact.resolution.target)).toEqual(
      cold.facts.map((fact) => fact.resolution.target),
    );
    const replay = collect(project, warm.cache);
    expect(replay.cache.metrics.semanticPrograms).toBe(0);
    expect(replay.facts).toEqual(warm.facts);
  });

  it('invalidates a stored project through transient scans without pinning its rows', () => {
    const f = fixture();
    f.write('a.ts', 'import "./value";');
    f.write('value.ts', 'export {};');
    const project = f.project(['a.ts', 'value.ts']);
    const first = collect(project);
    const snapshot = parseAnalysisSnapshot(
      serializedSnapshot(first.cache),
      'test',
      'config',
    )!;
    function scanned<T>(records: Record<string, T>) {
      const table = new Proxy(records, {
        get() {
          throw new Error('Invalidation requested a resident row');
        },
      });
      registerAnalysisRecordScan(table, () => Object.entries(records));
      return table;
    }
    const cache = new NativeAnalysisCache(
      'test',
      {
        ...snapshot,
        contexts: scanned(snapshot.contexts),
        queries: scanned(snapshot.queries),
        importers: scanned(snapshot.importers),
      },
      'config',
    );
    cache.invalidateSourceConfig(project.configPath);
    expect(cache.invalidation.contextDirty).toEqual(
      new Set(Object.keys(snapshot.contexts)),
    );
    expect(cache.invalidation.resolutionDirty).toEqual(
      new Set(Object.keys(snapshot.queries)),
    );
    expect(cache.invalidation.semanticDirty).toEqual(
      new Set(Object.keys(snapshot.importers)),
    );
  });

  it('reparses every source and reissues every callback for an invalidated config closure', () => {
    const f = fixture();
    f.write('a.ts', 'import "./value";');
    f.write('b.ts', 'import "./value";');
    f.write('value.ts', 'export {};');
    const project = f.project(['a.ts', 'b.ts', 'value.ts']);
    const first = collect(project);
    const snapshot = parseAnalysisSnapshot(
      serializedSnapshot(first.cache),
      'test',
      'config',
    )!;
    const cache = new NativeAnalysisCache('test', snapshot, 'config');
    expect(cache.restoreContext(project)).toBeDefined();
    cache.invalidateSourceConfig(project.configPath);
    expect(cache.restoreContext(project)).toBeUndefined();
    const context = createTypeScriptDependencyContext(project, {
      analysisCache: cache,
    });
    expect(cache.metrics.resolverCalls).toBe(2);
    expect(cache.metrics.queryHits).toBe(0);
    expect(cache.metrics.syntaxFactBuilds).toBe(3);
    expect(context.getImportRecords(f.file('a.ts'))).toEqual(
      first.records.filter((record) => record.filePath === f.file('a.ts')),
    );
  });

  it.each(['affecting mtime', 'failed candidate', 'new type package'] as const)(
    'protects cold and restored launch receipts from a changed %s',
    async (change) => {
      const f = fixture();
      f.write('a.ts', 'import "pkg"; import "./missing";');
      f.write(
        'node_modules/pkg/package.json',
        JSON.stringify({ name: 'pkg', types: 'index.d.ts' }),
      );
      f.write('node_modules/pkg/index.d.ts', 'export {};');
      const project = f.project(['a.ts']);
      const first = collect(project);
      const second = collect(project, first.cache);
      const scopes = [first, second].map(({ cache }) => {
        const scope = new EpochInputs();
        const record = Object.values(cache.contexts)[0]!;
        expect(record.queryIds.length).toBeGreaterThan(0);
        bindResolutionExecutionInputs(
          scope,
          cache,
          record.queryIds,
          record.environment.dependencies,
        );
        return scope;
      });
      for (const scope of scopes) await scope.assertStable();
      if (change === 'failed candidate') f.write('missing.ts', 'export {};');
      else if (change === 'new type package')
        f.write('node_modules/@types/additional/index.d.ts', 'export {};');
      else {
        const manifest = f.file('node_modules/pkg/package.json');
        const future = new Date(statSync(manifest).mtimeMs + 3000);
        utimesSync(manifest, future, future);
      }
      for (const scope of scopes)
        await expect(scope.assertStable()).rejects.toThrow();
    },
  );

  it.each(['moved', 'overlapping'] as const)(
    'requalifies only the resolved query whose Source Config owner is %s',
    (state) => {
      const f = fixture();
      f.write('a.ts', 'import "./external";');
      f.write('b.ts', 'import "./local";');
      f.write('local.ts', 'export {};');
      f.write('external.ts', 'export {};');
      const project = f.project(['a.ts', 'b.ts', 'local.ts']);
      const first = collect(project);
      f.write(
        'tsconfig.other.json',
        JSON.stringify({ files: ['external.ts'] }),
      );
      const configs = ['tsconfig.json', 'tsconfig.other.json'];
      if (state === 'overlapping') configs.push('tsconfig.support.json');
      const next = {
        ...project,
        workspaceSourceBoundary: createWorkspaceSourceBoundary(
          ['a.ts', 'b.ts', 'local.ts', 'external.ts'].map((name) =>
            f.file(name),
          ),
          undefined,
          readFixtureSourceCoverage(configs.map((name) => f.file(name))),
        ),
      };
      const warm = collect(next, first.cache);
      const cold = collect(next);
      expect(warm.cache.metrics.queryHits).toBe(1);
      expect(warm.cache.metrics.resolverCalls).toBeLessThan(
        cold.cache.metrics.resolverCalls,
      );
      const targetQuery = Object.values(warm.cache.queries).find(
        (query) => query.file === f.file('a.ts'),
      )!;
      expect(targetQuery.targetOwners).toEqual(
        state === 'moved' ? [f.file('tsconfig.other.json')] : null,
      );
      expect(
        warm.facts.map((fact) => fact.nativeEvidence?.coverage?.state),
      ).toEqual(cold.facts.map((fact) => fact.nativeEvidence?.coverage?.state));
      expect(warm.targets).toEqual(cold.targets);
    },
  );

  it.each([
    ['plain UTF-8', (text: string) => Buffer.from(text, 'utf8')],
    ['UTF-8 BOM', (text: string) => Buffer.from(`\u{FEFF}${text}`, 'utf8')],
    [
      'UTF-16LE BOM',
      (text: string) => Buffer.from(`\u{FEFF}${text}`, 'utf16le'),
    ],
    [
      'UTF-16BE BOM',
      (text: string) => Buffer.from(`\u{FEFF}${text}`, 'utf16le').swap16(),
    ],
  ] as const)(
    'round trips raw byte identities and compiler import locators for %s',
    (_encoding, encode) => {
      const f = fixture();
      const text = 'import "./裿";';
      const bytes = encode(text);
      f.write('a.ts', bytes);
      f.write('裿.ts', 'export {};');
      const project = f.project(['a.ts', '裿.ts']);
      const cold = collect(project);
      const syntax = cold.cache.files[f.file('a.ts')]!;
      expect(syntax.physicalVersion).toBe(
        createHash('sha256').update(bytes).digest('hex'),
      );
      expect(cold.facts[0]?.resolution.target?.resolvedFileName).toBe(
        f.file('裿.ts'),
      );
      const replay = collect(project, cold.cache);
      expect(replay.cache.metrics.semanticPrograms).toBe(0);
      expect(replay.records).toEqual(cold.records);
      const [record] = replay.cache.readSourceSyntax(f.file('a.ts'))!;
      expect(record).toMatchObject({
        specifier: './裿',
        locator: { sourceStart: 7, sourceEnd: 12 },
      });
    },
  );

  it('recollects a source when different bytes decode to identical compiler text', () => {
    const f = fixture();
    const text = Buffer.from('import "./dep"; // ');
    f.write('a.ts', Buffer.concat([text, Buffer.from([0x80])]));
    f.write('dep.ts', 'export {};');
    const project = f.project(['a.ts', 'dep.ts']);
    const first = collect(project);
    const file = f.file('a.ts');
    const decoded = ts.sys.readFile(file);
    f.write('a.ts', Buffer.concat([text, Buffer.from([0x81])]));
    const future = new Date(Date.now() + 3000);
    utimesSync(file, future, future);
    expect(ts.sys.readFile(file)).toBe(decoded);
    const next = collect(project, first.cache);
    expect(next.cache.metrics.semanticPrograms).toBe(1);
    expect(next.records).toEqual(first.records);
    expect(next.cache.files[file]?.physicalVersion).not.toBe(
      first.cache.files[file]?.physicalVersion,
    );
  });

  it('reuses an unchanged package query without reopening its manifest in the resolver', () => {
    const f = fixture();
    f.write('a.ts', 'import "pkg";');
    f.write('b.ts', 'export const n = 1;');
    f.write(
      'node_modules/pkg/package.json',
      JSON.stringify({ name: 'pkg', exports: './index.d.ts' }),
    );
    f.write('node_modules/pkg/index.d.ts', 'export {};');
    const names = ['a.ts', 'b.ts'];
    const first = collect(f.project(names));
    expect(first.cache.metrics.resolverFileReads).toBeGreaterThan(0);
    const manifest = f.file('node_modules/pkg/package.json');
    const packageQuery = Object.values(first.cache.queries).find(
      (query) => query.file === f.file('a.ts'),
    )!;
    expect(
      packageQuery.dependencies.some(
        (input) =>
          first.cache.inputs.records[input.inputId].path === manifest &&
          first.cache.inputs.records[input.inputId].kind === 'manifest',
      ),
    ).toBe(true);
    expect(
      packageQuery.dependencies.some(
        (input) =>
          first.cache.inputs.records[input.inputId].path === manifest &&
          first.cache.inputs.records[input.inputId].kind === 'content',
      ),
    ).toBe(false);
    f.write('b.ts', 'export const n = 2;');
    const warm = collect(f.project(names), first.cache);
    expect(warm.cache.metrics.queryHits).toBe(1);
    expect(warm.cache.metrics.resolverCalls).toBe(0);
    expect(warm.cache.metrics.resolverFileReads ?? 0).toBe(0);
    expect(warm.targets).toEqual(first.targets);
  });

  it.each(['omitted subscription', 'omitted dependency'] as const)(
    'rejects a bounded resolution with an %s even when the stored target still exists',
    (damage) => {
      const f = fixture();
      f.write('a.ts', 'import "./dep";');
      f.write('dep.ts', 'export {};');
      const project = f.project(['a.ts', 'dep.ts']);
      const first = collect(project);
      const snapshot = structuredClone(first.cache.snapshot());
      const context = Object.values(snapshot.contexts)[0]!;
      const key = context.queryIds[0]!;
      if (damage === 'omitted subscription') context.queryIds = [];
      else snapshot.queries[key]!.dependencies = [];
      expect(validatedSnapshot(snapshot)).toBeUndefined();
      const cache = new NativeAnalysisCache('test', snapshot, 'config');
      expect(cache.restoreContext(project)).toBeUndefined();
      if (damage !== 'omitted dependency') return;
      createTypeScriptDependencyContext(project, { analysisCache: cache });
      expect(cache.metrics.resolverCalls).toBe(1);
    },
  );

  it('shares freshly extracted text facts only within the invalidated Source Config', () => {
    const f = fixture();
    f.write('a.ts', 'import "./value";');
    f.write('value.ts', 'export {};');
    const first = f.project(['a.ts', 'value.ts']);
    f.write(
      'tsconfig.other.json',
      JSON.stringify({ files: ['a.ts', 'value.ts'] }),
    );
    const second = { ...first, configPath: f.file('tsconfig.other.json') };
    const cache = new NativeAnalysisCache('syntax', undefined, 'config');
    const read = (
      project: TypeScriptSemanticProject,
      phase: 'locked' | 'pending',
    ) =>
      createTypeScriptDependencyContext(
        { ...project, analysisBinding: { phase, checker: 'tsc' } },
        { analysisCache: cache },
      );
    read(first, 'pending');
    read(second, 'pending');
    const priorBuilds = cache.metrics.syntaxFactBuilds;
    const priorCalls = cache.metrics.resolverCalls;
    cache.invalidateSourceConfig(first.configPath);
    cache.invalidateSourceConfig(second.configPath);
    read(first, 'pending');
    expect(cache.metrics.syntaxFactBuilds - priorBuilds).toBe(2);
    read(second, 'pending');
    expect(cache.metrics.syntaxFactBuilds - priorBuilds).toBe(4);
    for (const project of [first, second]) {
      const context = read(project, 'locked');
      const [occurrence] = context.getImportRecords(f.file('a.ts'));
      expect(
        context.getDependencyFact(occurrence!).resolution.target
          ?.resolvedFileName,
      ).toBe(f.file('value.ts'));
    }
    expect(cache.metrics.syntaxFactBuilds - priorBuilds).toBe(4);
    expect(cache.metrics.resolverCalls - priorCalls).toBe(4);
  });

  it('reuses neutral text facts while Pending and Locked retain independent compiler evidence', () => {
    const f = fixture();
    f.write(
      'a.ts',
      'import type { Value } from "./value"; export type T = Value;',
    );
    f.write('value.ts', 'export interface Value {}');
    const project = f.project(['a.ts', 'value.ts']);
    const cache = new NativeAnalysisCache('syntax', undefined, 'config');
    const pending = createTypeScriptDependencyContext(
      { ...project, analysisBinding: { phase: 'pending', checker: 'tsc' } },
      { analysisCache: cache },
    );
    const original = pending.getFileDependencyFacts!(f.file('a.ts'))!;
    const expected = structuredClone(original);
    original.requests[0]!.occurrence.specifier = './unobserved';
    const locked = createTypeScriptDependencyContext(project, {
      analysisCache: cache,
    });
    expect(cache.metrics.semanticPrograms).toBe(2);
    expect(cache.metrics.syntaxFactHits).toBeGreaterThan(0);
    expect(locked.getFileDependencyFacts!(f.file('a.ts'))).toEqual(expected);
    expect(pending.nativeEvidence!.contexts[0]!.authority.phase).toBe(
      'pending',
    );
    expect(locked.nativeEvidence!.contexts[0]!.authority.phase).toBe('locked');
    expect(pending.nativeEvidence!.contexts[0]!.id).not.toBe(
      locked.nativeEvidence!.contexts[0]!.id,
    );
    const changed = cache.readFileSyntax(f.file('a.ts'), 'import "./new";');
    expect(
      changed.requests.map((request) => request.occurrence.specifier),
    ).toEqual(['./new']);
    expect(changed.sourceVersion).not.toBe(expected.sourceVersion);
    expect(pending.getFileDependencyFacts!(f.file('a.ts'))).toEqual(expected);
    expect(locked.getFileDependencyFacts!(f.file('a.ts'))).toEqual(expected);
    const next = new NativeAnalysisCache('syntax', undefined, 'config');
    expect(next.readFileSyntax(f.file('a.ts'), 'import "./new";')).toEqual(
      changed,
    );
    expect(next.metrics.syntaxFactBuilds).toBe(1);
    changed.requests[0]!.occurrence.specifier = './another';
    expect(cache.readFileSyntax(f.file('a.ts'), 'import "./new";')).toEqual(
      next.readFileSyntax(f.file('a.ts'), 'import "./new";'),
    );
  });

  it('isolates caller modifications from live and restored occurrence facts', () => {
    const f = fixture();
    f.write('a.ts', 'import "./value";');
    f.write('value.ts', 'export {};');
    const project = f.project(['a.ts', 'value.ts']);
    const cache = new NativeAnalysisCache('test', undefined, 'config');
    const context = createTypeScriptDependencyContext(project, {
      analysisCache: cache,
    });
    const file = f.file('a.ts');
    const [occurrence] = context.getImportRecords(file);
    const original = structuredClone(occurrence!);
    const exact = context.getDependencyFact(original);
    const alternate = { ...original, kind: 'import-type' as const };
    const matched = context.findDependencyFact!(alternate)!;
    expect(matched).toEqual(exact);
    expect(exact.resolution.target?.resolvedFileName).toBe(f.file('value.ts'));

    occurrence!.locator.occurrence = 10;
    matched.resolution.target!.resolvedFileName = f.file('elsewhere.ts');
    Object.assign(matched.nativeEvidence!.origin.context.inputs, {
      config: f.file('elsewhere.json'),
    });
    expect(context.getImportRecords(file)).toEqual([original]);
    expect(context.getDependencyFact(original)).toEqual(exact);
    expect(context.findDependencyFact!(alternate)).toEqual(exact);

    const snapshot = parseAnalysisSnapshot(
      serializedSnapshot(cache),
      'test',
      'config',
    );
    expect(snapshot).toBeDefined();
    const restored = new NativeAnalysisCache('test', snapshot, 'config');
    const replay = restored.restoreContext(project);
    expect(replay?.getImportRecords(file)).toEqual([original]);
    expect(replay?.findDependencyFact!(alternate)).toEqual(exact);
    expect(restored.metrics.semanticPrograms).toBe(0);
  });

  it('rebuilds only subscribers of a changed type package manifest', () => {
    const fixtures = [fixture(), fixture()];
    const manifest = 'node_modules/@types/probe/package.json';
    const archiveTime = new Date('2020-01-01T00:00:00Z');
    const projects = fixtures.map((f) => {
      f.write('a.ts', 'export const value = 1;');
      f.write(manifest, '{"name":"@types/probe","version":"1.0.0"}');
      utimesSync(f.file(manifest), archiveTime, archiveTime);
      f.write(
        'node_modules/@types/probe/index.d.ts',
        'declare const probe: number;',
      );
      return f.project(['a.ts'], {
        types: ['probe'],
        typeRoots: [f.file('node_modules/@types')],
      });
    });
    const run = (previous?: NativeAnalysisCache) => {
      const snapshot =
        previous === undefined
          ? undefined
          : parseAnalysisSnapshot(
              roundTripAnalysisSnapshot(previous.snapshot()),
              'type-packages',
              'config',
            );
      if (previous !== undefined) expect(snapshot).toBeDefined();
      const cache = new NativeAnalysisCache(
        'type-packages',
        snapshot,
        'config',
      );
      for (const project of projects) {
        const context =
          cache.restoreContext(project) ??
          createTypeScriptDependencyContext(project, { analysisCache: cache });
        const files = context.getContributionFileNames!();
        for (const file of files)
          for (const request of context.getImportRecords(file))
            context.getDependencyFact(request);
        if ('dispose' in context && typeof context.dispose === 'function')
          context.dispose();
      }
      return cache;
    };
    const first = run();
    expect(first.metrics.semanticPrograms).toBe(2);
    expect(
      Object.values(first.contexts).every(
        (record) => record.environment.evidence === 'observed',
      ),
    ).toBe(true);
    const warm = run(first);
    expect(warm.metrics.semanticPrograms).toBe(0);
    fixtures[0]!.write(manifest, '{"name":"@types/probe","version":"2.0.0"}');
    utimesSync(fixtures[0]!.file(manifest), archiveTime, archiveTime);
    const changed = run(warm);
    expect(changed.metrics.semanticPrograms).toBe(1);
    expect(changed.metrics.restoredContexts).toBe(1);
    expect(run(changed).metrics.semanticPrograms).toBe(0);
  });

  it('restores a compiler reference endpoint ahead of source Coverage ownership', () => {
    const f = fixture();
    f.write('a.ts', 'import type { Value } from "./b"; export type T = Value;');
    f.write('b.ts', 'export interface Value {}');
    f.write(
      '.limina/provider.json',
      JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
          outDir: 'dts',
        },
        files: ['../b.ts'],
      }),
    );
    const project = {
      ...f.project(['a.ts']),
      projectReferences: [{ path: f.file('.limina/provider.json') }],
    };
    const first = collect(project);
    const evidence = first.facts[0]!.nativeEvidence!;
    expect(evidence.coverage).toMatchObject({
      state: 'unique',
      members: [{ configId: f.file('tsconfig.support.json') }],
    });
    expect(evidence.obligation?.targetConfigId).toBe(
      f.file('.limina/provider.json'),
    );
    const warm = collect(project, first.cache);
    expect(warm.cache.metrics.restoredContexts).toBe(1);
    expect(warm.cache.metrics.semanticPrograms).toBe(0);
    expect(warm.facts).toEqual(first.facts);
  });

  it.each([
    'missing-facts',
    'shifted-range',
    'wrong-kind',
    'missing-member',
  ] as const)(
    'rejects %s before adoption while retaining independent contexts',
    (damage) => {
      const f = fixture();
      f.write(
        'a.js',
        '/** @type {import("./value").Value} */\nexport let value;',
      );
      f.write('value.d.ts', 'export interface Value {}');
      const project = f.project(['a.js', 'value.d.ts'], {
        allowJs: true,
        checkJs: true,
      });
      const first = collect(project);
      const independent = fixture();
      independent.write('independent.ts', 'export const value = 1;');
      const other = independent.project(['independent.ts']);
      createTypeScriptDependencyContext(other, { analysisCache: first.cache });
      const snapshot = first.cache.snapshot();
      const importer = Object.values(snapshot.importers).find(
        (item) => item.filePath === f.file('a.js'),
      )!;
      expect(importer.occurrences).toHaveLength(1);
      if (damage === 'missing-facts') {
        importer.occurrences = [];
        importer.facts = {};
      } else if (damage === 'missing-member') {
        const id = importer.contextId;
        const target = f.file('value.d.ts');
        delete snapshot.contexts[id].sources[target];
        snapshot.projects[id].members = snapshot.projects[id].members.filter(
          (member) => member !== target,
        );
      } else {
        const occurrence = importer.occurrences[0]!;
        const key = occurrenceKey(occurrence);
        const fact = importer.facts[key];
        delete importer.facts[key];
        if (damage === 'wrong-kind') occurrence.kind = 'export';
        else occurrence.locator.sourceEnd += 100_000;
        importer.facts[occurrenceKey(occurrence)] = fact;
      }
      // Call the production restore boundary directly; parsing the store must not
      // be the only defense before graph fallback can reuse a context.
      const cache = new NativeAnalysisCache('test', snapshot, 'config');
      expect(cache.restoreContext(project)).toBeUndefined();
      expect(
        cache
          .restoreContext(other)
          ?.hasSourceFile(independent.file('independent.ts')),
      ).toBe(true);
      expect(cache.metrics.restoredContexts).toBe(1);
      const rebuilt = createTypeScriptDependencyContext(project, {
        analysisCache: cache,
      });
      expect(rebuilt.getImportRecords(f.file('a.js'))).toHaveLength(1);
      expect(
        rebuilt.nativeEvidence?.requests.map((request) => request.specifier),
      ).toContain('./value');
      expect(cache.metrics.semanticPrograms).toBe(1);
    },
  );

  it.each([
    'import "./b"; export {};',
    'export * from "./b";',
    'import type {Value} from "./b"; export type {Value};',
    'export type Value = import("./b").Value;',
    'export const value = import("./b");',
    'import value = require("./b"); export {value};',
  ])('retains a resolved implementation requirement: %s', (source) => {
    const f = fixture();
    f.write('a.ts', source);
    f.write('b.ts', 'export interface Value {}');
    const result = collect(f.project(['a.ts']));
    expect(result.targets).toEqual([f.file('b.ts')]);
    expect(result.members).not.toContain(f.file('b.ts'));
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  });

  it.each([
    'function f(require: (x:string)=>unknown) { return require("./b"); } export {};',
    'function f(loader: (x:string)=>unknown) { return loader("./b"); } export {};',
    'const value = require("./b"); export {value};',
    'import {createRequire} from "node:module"; const load = createRequire(import.meta.url); export const value = load("./b");',
  ])(
    'does not promote TypeScript runtime calls to compiler obligations: %s',
    (source) => {
      const f = fixture();
      f.write('a.ts', source);
      f.write('b.ts', 'export {};');
      expect(collect(f.project(['a.ts'])).targets).toEqual([]);
    },
  );

  it('separates augmentation resolution from declaration admission and script ambient names', () => {
    const f = fixture();
    f.write(
      'a.ts',
      'export {}; declare module "./b" {} declare module "./env" {}',
    );
    f.write('b.ts', 'export {};');
    f.write('env.d.ts', 'import "./c"; export {};');
    f.write('c.ts', 'export {};');
    let result = collect(f.project(['a.ts']));
    expect(result.targets).toEqual([]);
    expect(result.facts[0]?.nativeEvidence?.obligation?.existence.state).toBe(
      'absent',
    );
    expect(result.members).not.toContain(f.file('env.d.ts'));
    f.write('a.ts', 'declare module "./b" {}');
    result = collect(f.project(['a.ts']), result.cache);
    expect(result.targets).toEqual([]);
    result = collect(
      f.project(['a.ts'], { moduleDetection: ts.ModuleDetectionKind.Force }),
      result.cache,
    );
    expect(result.targets).toEqual([]);
    expect(result.facts[0]?.nativeEvidence?.obligation?.existence.state).toBe(
      'absent',
    );
  });

  it.each([
    {
      loader: 'require',
      skipLibCheck: false,
      noResolve: false,
      independent: false,
    },
    {
      loader: 'require',
      skipLibCheck: true,
      noResolve: false,
      independent: false,
    },
    {
      loader: 'loader',
      skipLibCheck: false,
      noResolve: false,
      independent: false,
    },
    {
      loader: 'require',
      skipLibCheck: false,
      noResolve: true,
      independent: false,
    },
    {
      loader: 'require',
      skipLibCheck: false,
      noResolve: true,
      independent: true,
    },
    {
      loader: 'loader',
      skipLibCheck: false,
      noResolve: false,
      independent: true,
    },
  ])(
    'preserves qualified JS compiler support separately from runtime calls: %j',
    (input) => {
      const f = fixture();
      f.write(
        'a.js',
        `function use(${input.loader}) { return ${input.loader}("./env"); } export {};`,
      );
      f.write(
        'env.d.ts',
        'import type {Value} from "./b"; export declare const value: Value;',
      );
      f.write('b.ts', 'export interface Value { n: number }');
      const project = f.project(
        input.independent ? ['a.js', 'env.d.ts'] : ['a.js'],
        {
          allowJs: true,
          checkJs: true,
          composite: true,
          configFilePath: f.file('tsconfig.json'),
          skipLibCheck: input.skipLibCheck,
          noResolve: input.noResolve,
        },
      );
      const program = ts.createProgram({
        rootNames: project.fileNames,
        options: project.options,
      });
      const isLoaded =
        input.independent || (input.loader === 'require' && !input.noResolve);
      expect(program.getSourceFile(f.file('env.d.ts')) !== undefined).toBe(
        isLoaded,
      );
      expect(program.getSourceFile(f.file('b.ts')) !== undefined).toBe(
        isLoaded && !input.noResolve,
      );
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .some((diagnostic) => diagnostic.code === 6307),
      ).toBe(isLoaded && !input.noResolve && !input.skipLibCheck);
      const result = collect(project);
      expect(result.members.includes(f.file('env.d.ts'))).toBe(
        input.independent,
      );
      expect(result.targets.includes(f.file('b.ts'))).toBe(
        input.independent && !input.noResolve,
      );
      expect(
        result.records.filter((record) => record.filePath === f.file('a.js')),
      ).toHaveLength(input.loader === 'require' ? 1 : 0);
    },
  );

  it('proves request-local noResolve absence while retaining independently admitted declarations', () => {
    const f = fixture();
    f.write('a.ts', 'import "./b"; import "./env"; export {};');
    f.write('b.ts', 'export {};');
    f.write('env.d.ts', 'import "./c"; export {};');
    f.write('c.ts', 'export {};');
    const first = collect(f.project(['a.ts'], { noResolve: true }));
    expect(first.targets).toEqual([]);
    expect(first.members).not.toContain(f.file('env.d.ts'));
    expect(
      Object.values(first.cache.contexts).flatMap((record) =>
        record.native!.snapshot.obligations.map(summarizeCompilationObligation),
      ),
    ).toEqual(['not-required', 'not-required']);
    const next = collect(
      f.project(['a.ts', 'env.d.ts'], { noResolve: true }),
      first.cache,
    );
    expect(next.targets).toEqual([]);
    expect(next.members).toContain(f.file('env.d.ts'));
    expect(
      Object.values(next.cache.contexts).flatMap((record) =>
        record.native!.snapshot.obligations.map(summarizeCompilationObligation),
      ),
    ).toEqual(['not-required', 'not-required', 'not-required']);
  });

  it('collects separate compiler implicit requests for distinct TSX contexts', () => {
    const f = fixture();
    f.write('a.tsx', '<div />;');
    for (const name of ['react', 'preact'])
      f.write(`node_modules/${name}/jsx-runtime.d.ts`, 'export {};');
    const cache = new NativeAnalysisCache('test', undefined, 'config');
    const requests: string[][] = [];
    for (const jsxImportSource of ['react', 'preact']) {
      const context = createTypeScriptDependencyContext(
        f.project(['a.tsx'], { jsx: ts.JsxEmit.ReactJSX, jsxImportSource }),
        { analysisCache: cache },
      );
      requests.push(
        context
          .getImportRecords(f.file('a.tsx'))
          .map((record) => record.specifier),
      );
      context.dispose();
    }
    expect(requests).toEqual([['react/jsx-runtime'], ['preact/jsx-runtime']]);
    expect(cache.metrics.semanticPrograms).toBe(2);
  });

  it('recollects incoming occurrences without loading an external declaration cycle', () => {
    const f = fixture();
    f.write('a.ts', 'import "./env"; export {};');
    f.write('second.ts', 'import "./env"; export {};');
    f.write('env.d.ts', 'import "./cycle"; import "./b"; export {};');
    f.write('cycle.d.ts', 'import "./env"; export {};');
    f.write('b.ts', 'export {};');
    const project = f.project(['a.ts', 'second.ts']);
    let result = collect(project);
    f.write('a.ts', '\n\nimport "./env"; import "./env"; export {};');
    result = collect(project, result.cache);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    expect(
      result.records
        .filter((record) => record.filePath === f.file('a.ts'))
        .map((record) => [record.line, record.locator.occurrence]),
    ).toEqual([
      [3, 0],
      [3, 1],
    ]);
    f.write('a.ts', 'export {};');
    result = collect(project, result.cache);
    expect(result.members).not.toContain(f.file('cycle.d.ts'));
    expect(
      result.records.some((record) => record.filePath === f.file('second.ts')),
    ).toBe(true);
    f.write('second.ts', 'export {};');
    result = collect(project, result.cache);
    expect(result.members).not.toContain(f.file('cycle.d.ts'));
    expect(result.targets).toEqual([]);
    const snapshot = result.cache.snapshot();
    expect(snapshot.files[f.file('env.d.ts')]).toBeUndefined();
    const retained = Object.values(snapshot.importers).map(
      (importer) => importer.filePath,
    );
    for (const file of ['env.d.ts', 'cycle.d.ts'])
      expect(retained).not.toContain(f.file(file));
  });

  it('invalidates a complete miss when a resolution candidate appears without editing the importer', () => {
    const f = fixture();
    f.write('a.ts', 'import "./b"; export {};');
    const project = f.project(['a.ts']);
    let result = collect(project);
    expect(result.targets).toEqual([]);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    f.write('b.ts', 'export {};');
    result = collect(f.project(['a.ts']), result.cache);
    expect(result.targets).toEqual([f.file('b.ts')]);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  });

  it('stops at JS implementations without a full-Program fallback and recollects a changed declaration', () => {
    const f = fixture();
    f.write('a.ts', 'import "./env"; export {};');
    f.write('env.d.ts', 'import "./helper.js"; export {};');
    f.write(
      'helper.js',
      'function f(require) { return require("./nested"); } export {};',
    );
    f.write('nested.d.ts', 'import "./b"; export {};');
    f.write('b.ts', 'export {};');
    const project = f.project(['a.ts', 'env.d.ts'], {
      allowJs: true,
      checkJs: true,
    });
    let result = collect(project);
    expect(result.targets).toEqual([f.file('helper.js')]);
    expect(result.members).not.toContain(f.file('nested.d.ts'));
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    result = collect(project, result.cache);
    expect(result.targets).toEqual([f.file('helper.js')]);
    expect(result.cache.metrics.semanticPrograms).toBe(0);
    f.write('env.d.ts', 'import "./b"; export {};');
    result = collect(project, result.cache);
    expect(result.targets).toEqual([f.file('b.ts')]);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    expect(
      Object.values(result.cache.contexts).map(
        (context) => context.project.admissionMode,
      ),
    ).toEqual(['coverage-bounded']);
  });
  it.each(['module', 'commonjs'] as const)(
    'uses declaration package scope in Bundler resolution: %s',
    (type) => {
      const f = fixture();
      f.write('a.ts', 'import "pkg";');
      f.write(
        'node_modules/pkg/package.json',
        JSON.stringify({ name: 'pkg', type, types: 'index.d.ts' }),
      );
      f.write(
        'node_modules/pkg/index.d.ts',
        'import type {Value} from "choice";export type T=Value;',
      );
      f.write(
        'node_modules/choice/package.json',
        JSON.stringify({
          name: 'choice',
          exports: { import: './esm.d.ts', require: './cjs.d.ts' },
        }),
      );
      f.write('node_modules/choice/esm.d.ts', 'export interface Value {}');
      f.write('node_modules/choice/cjs.d.ts', 'export interface Value {}');
      const result = collect(
        f.project(['a.ts', 'node_modules/pkg/index.d.ts']),
      );
      const request = result.records.findIndex(
        (record) => record.specifier === 'choice',
      );
      expect(result.facts[request].resolution.target?.resolvedFileName).toBe(
        f.file(`node_modules/choice/${type === 'module' ? 'esm' : 'cjs'}.d.ts`),
      );
      expect(result.cache.metrics.semanticPrograms).toBe(1);
    },
  );

  it('rebinds an unaffected sibling Native context without a Program when workspace Coverage changes, and re-observes on stop<->expand transitions', () => {
    const f = fixture();
    f.write('pkg-a/a.ts', 'export const a = 1;');
    f.write('pkg-a/shared.d.ts', 'import "./inner.js"; export const s: 1;');
    f.write('pkg-a/inner.d.ts', 'export const inner: 1;');
    f.write('pkg-b/clean.ts', 'export const clean = 1;');
    f.write(
      'pkg-b/b.ts',
      'import { s } from "../pkg-a/shared.js"; export const b = s;',
    );
    f.write('pkg-c/c.ts', 'export const c = 1;');
    const writeConfig = (name: string, files: string[]) => {
      f.write(
        name,
        JSON.stringify({
          compilerOptions: {
            noLib: true,
            types: [],
            module: 'ESNext',
            moduleResolution: 'Bundler',
          },
          files,
        }),
      );
    };
    writeConfig('pkg-a/tsconfig.json', ['a.ts', 'shared.d.ts']);
    writeConfig('pkg-b/tsconfig.json', ['clean.ts', 'b.ts']);
    writeConfig('pkg-c/tsconfig.json', ['c.ts']);

    const makeProject = (
      configName: string,
      files: string[],
      allFiles: string[],
      configs: string[],
    ): TypeScriptSemanticProject => ({
      configPath: f.file(configName),
      fileNames: files.map((name) => f.file(name)),
      admissionMode: 'coverage-bounded',
      compilationObligationScope: 'generated-declaration-project-v1',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      options: {
        noLib: true,
        types: [],
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        allFiles.map((name) => f.file(name)),
        undefined,
        readFixtureSourceCoverage(configs.map((name) => f.file(name))),
      ),
    });

    const runWithClosure = (
      projects: TypeScriptSemanticProject[],
      previous?: NativeAnalysisCache,
    ) => {
      const priorSnapshot =
        previous === undefined
          ? undefined
          : (() => {
              const raw = previous.snapshot();
              raw.header.baselineTime = Date.now() + 60_000;
              return parseAnalysisSnapshot(
                roundTripAnalysisSnapshot(raw),
                'test',
                'config',
              );
            })();
      const cache = new NativeAnalysisCache('test', priorSnapshot, 'config');
      const contexts = projects.map((project) => {
        cache.configClosures.set(project.configPath, [project.configPath]);
        cache.inputs.observeConfig([{ filePath: project.configPath }]);
        const context =
          cache.restoreContext(project) ??
          createTypeScriptDependencyContext(project, { analysisCache: cache });
        const members = [...context.getContributionFileNames!()];
        const evidence = context.nativeEvidence;
        if ('dispose' in context && typeof context.dispose === 'function')
          context.dispose();
        return { members, evidence };
      });
      return { cache, contexts };
    };

    const configs = [
      'pkg-a/tsconfig.json',
      'pkg-b/tsconfig.json',
      'pkg-c/tsconfig.json',
    ];
    const allRun1 = [
      'pkg-a/a.ts',
      'pkg-a/shared.d.ts',
      'pkg-b/clean.ts',
      'pkg-b/b.ts',
      'pkg-c/c.ts',
    ];
    const run1 = runWithClosure([
      makeProject(
        'pkg-b/tsconfig.json',
        ['pkg-b/clean.ts', 'pkg-b/b.ts'],
        allRun1,
        configs,
      ),
      makeProject('pkg-c/tsconfig.json', ['pkg-c/c.ts'], allRun1, configs),
    ]);
    expect(run1.cache.metrics.semanticPrograms).toBe(2);
    expect(run1.contexts[0]!.members).not.toContain(
      f.file('pkg-a/shared.d.ts'),
    );

    // Sibling pkg-a adds a new governed file -> workspace Coverage changes, pkg-c must restore with 0 Programs.
    f.write('pkg-a/added.ts', 'export const added = 1;');
    writeConfig('pkg-a/tsconfig.json', ['a.ts', 'shared.d.ts', 'added.ts']);
    const allRun2 = [...allRun1, 'pkg-a/added.ts'];
    const packageCRun2 = makeProject(
      'pkg-c/tsconfig.json',
      ['pkg-c/c.ts'],
      allRun2,
      configs,
    );
    const run2 = runWithClosure([packageCRun2], run1.cache);
    expect(run2.cache.metrics.semanticPrograms).toBe(0);
    expect(run2.cache.metrics.restoredContexts).toBe(1);
    expect(run2.contexts[0]!.evidence?.contexts[0]?.inputs.coverage).toBe(
      nativeFingerprint(
        packageCRun2.workspaceSourceBoundary.sourceConfigCoverage,
      ),
    );
    expect(validatedSnapshot(run2.cache.snapshot())).toBeDefined();

    // stop -> expand: pkg-a drops shared.d.ts (file stays untouched on disk!) -> pkg-b must re-observe b.ts incrementally and expand shared.d.ts + inner.d.ts.
    writeConfig('pkg-a/tsconfig.json', ['a.ts', 'added.ts']);
    const allRun3 = [
      'pkg-a/a.ts',
      'pkg-a/added.ts',
      'pkg-b/clean.ts',
      'pkg-b/b.ts',
      'pkg-c/c.ts',
    ];
    const packageBRun3 = makeProject(
      'pkg-b/tsconfig.json',
      ['pkg-b/clean.ts', 'pkg-b/b.ts'],
      allRun3,
      configs,
    );
    const run3 = runWithClosure([packageBRun3], run1.cache);
    expect(run3.cache.metrics.semanticPrograms).toBe(1);
    expect(run3.cache.metrics.partialContexts).toBe(1);
    expect(run3.cache.metrics.restoredImporters).toBe(1);
    expect(run3.contexts[0]!.members).toContain(f.file('pkg-a/shared.d.ts'));
    expect(run3.contexts[0]!.members).toContain(f.file('pkg-a/inner.d.ts'));

    // expand -> stop: pkg-a re-claims shared.d.ts -> pkg-b must re-observe b.ts incrementally and stop before loading shared.d.ts.
    writeConfig('pkg-a/tsconfig.json', ['a.ts', 'shared.d.ts', 'added.ts']);
    const packageBRun4 = makeProject(
      'pkg-b/tsconfig.json',
      ['pkg-b/clean.ts', 'pkg-b/b.ts'],
      allRun2,
      configs,
    );
    const run4 = runWithClosure([packageBRun4], run3.cache);
    expect(run4.cache.metrics.semanticPrograms).toBe(1);
    expect(run4.cache.metrics.partialContexts).toBe(1);
    expect(run4.cache.metrics.restoredImporters).toBe(1);
    expect(run4.contexts[0]!.members).not.toContain(
      f.file('pkg-a/shared.d.ts'),
    );
    expect(run4.contexts[0]!.members).not.toContain(f.file('pkg-a/inner.d.ts'));
  });

  it('incrementally observes added and deleted governed roots without editing tsconfig and restores cleanly on the next run', () => {
    const f = fixture();
    f.write('src/clean.ts', 'export const clean = 1;');
    f.write(
      'src/importer.ts',
      'import { helper } from "./helper"; export const used = helper;',
    );
    f.write('src/unused.ts', 'export const unused = 1;');
    f.write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          noLib: true,
          types: [],
          module: 'ESNext',
          moduleResolution: 'Bundler',
        },
        include: ['src'],
      }),
    );

    const makeProject = (files: string[]): TypeScriptSemanticProject => ({
      configPath: f.file('tsconfig.json'),
      fileNames: files.map((name) => f.file(name)),
      admissionMode: 'coverage-bounded',
      compilationObligationScope: 'generated-declaration-project-v1',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      options: {
        noLib: true,
        types: [],
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        files.map((name) => f.file(name)),
        undefined,
        readFixtureSourceCoverage([f.file('tsconfig.json')]),
      ),
    });

    const runStep = (
      project: TypeScriptSemanticProject,
      previous?: NativeAnalysisCache,
    ) => {
      const priorSnapshot =
        previous === undefined
          ? undefined
          : (() => {
              const raw = previous.snapshot();
              raw.header.baselineTime = Date.now() + 60_000;
              return parseAnalysisSnapshot(
                roundTripAnalysisSnapshot(raw),
                'test',
                'config',
              );
            })();
      const cache = new NativeAnalysisCache('test', priorSnapshot, 'config');
      cache.configClosures.set(project.configPath, [project.configPath]);
      cache.inputs.observeConfig([{ filePath: project.configPath }]);
      const context =
        cache.restoreContext(project) ??
        createTypeScriptDependencyContext(project, { analysisCache: cache });
      const members = [...context.getContributionFileNames!()].sort(
        compareCodeUnits,
      );
      const importerRecords = context.getImportRecords(
        f.file('src/importer.ts'),
      );
      const importerTarget = importerRecords[0]
        ? context.getDependencyFact(importerRecords[0]).resolution.target
            ?.resolvedFileName
        : undefined;
      if ('dispose' in context && typeof context.dispose === 'function')
        context.dispose();
      return { cache, members, importerTarget };
    };

    const run1 = runStep(
      makeProject(['src/clean.ts', 'src/importer.ts', 'src/unused.ts']),
    );
    expect(run1.cache.metrics.semanticPrograms).toBe(1);
    expect(run1.importerTarget).toBeUndefined();

    // Add helper.ts (resolving importer.ts's previously missing import) + extra.ts without editing tsconfig.json.
    f.write('src/helper.ts', 'export const helper = 1;');
    f.write('src/extra.ts', 'export const extra = 1;');
    const afterAddFiles = [
      'src/clean.ts',
      'src/extra.ts',
      'src/helper.ts',
      'src/importer.ts',
      'src/unused.ts',
    ];
    const run2 = runStep(makeProject(afterAddFiles), run1.cache);
    expect(run2.cache.metrics.semanticPrograms).toBe(1);
    expect(run2.cache.metrics.partialContexts).toBe(1);
    expect(run2.cache.metrics.restoredImporters).toBe(2);
    expect(run2.importerTarget).toBe(f.file('src/helper.ts'));
    expect(run2.members).toEqual(
      afterAddFiles.map((name) => f.file(name)).sort(compareCodeUnits),
    );
    expect(validatedSnapshot(run2.cache.snapshot())).toBeDefined();

    // Delete unreferenced unused.ts without editing tsconfig.json.
    rmSync(f.file('src/unused.ts'));
    const afterDeleteFiles = [
      'src/clean.ts',
      'src/extra.ts',
      'src/helper.ts',
      'src/importer.ts',
    ];
    const afterDeleteProject = makeProject(afterDeleteFiles);
    const run3 = runStep(afterDeleteProject, run2.cache);
    expect(run3.cache.metrics.semanticPrograms).toBe(1);
    expect(run3.cache.metrics.partialContexts).toBe(1);
    expect(run3.cache.metrics.restoredImporters).toBe(3);
    expect(run3.members).toEqual(
      afterDeleteFiles.map((name) => f.file(name)).sort(compareCodeUnits),
    );
    expect(validatedSnapshot(run3.cache.snapshot())).toBeDefined();

    // Subsequent unchanged run must restore with 0 Programs (proving deleted discovery receipts were pruned).
    const run4 = runStep(afterDeleteProject, run3.cache);
    expect(run4.cache.metrics.semanticPrograms).toBe(0);
    expect(run4.cache.metrics.restoredContexts).toBe(1);
    expect(run4.importerTarget).toBe(f.file('src/helper.ts'));
  });
});

function serializedSnapshot(cache: NativeAnalysisCache): unknown {
  const snapshot = cache.snapshot();
  return roundTripAnalysisSnapshot(snapshot);
}
