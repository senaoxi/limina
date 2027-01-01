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
import { InputCheckpoint } from '../core/analysis-cache/input-checkpoint';
import {
  AnalysisInvalidation,
  bindInvalidationPages,
  InvalidationPage,
} from '../core/analysis-cache/invalidation';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { registerAnalysisRecordScan } from '../core/analysis-cache/record-iteration';
import { bindResolutionExecutionInputs } from '../core/analysis-cache/resolution-execution-inputs';
import { occurrenceKey } from '../core/analysis-cache/semantic-state';
import {
  parseAnalysisSnapshot,
  parseStoredAnalysisSnapshot,
} from '../core/analysis-cache/snapshot-schema';
import { emptyRecords } from '../core/analysis-cache/snapshot-shards';
import { validatedSnapshot } from '../core/analysis-cache/snapshot-validation';
import { compareSourceInputs } from '../core/analysis-cache/source-impact';
import { createImportAnalysisContext } from '../core/import-analysis/runner';
import { projectNativeReferenceFacts } from '../core/project-dependencies/native-reference-facts';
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
  withNativeFingerprintRecords,
} from '../core/typescript-semantic/native-file-identity';
import { NativeObservationAdapter } from '../core/typescript-semantic/native-observation-adapter';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { roundTripAnalysisSnapshot } from './helpers/analysis-snapshot';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';

type FixtureContent = string | Buffer | Record<string, unknown>;

const COMPILER_OPTIONS: ts.CompilerOptions = {
  noLib: true,
  types: [],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};

const TSCONFIG_OPTIONS = {
  noLib: true,
  types: [],
  module: 'ESNext',
  moduleResolution: 'Bundler',
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const sha256 = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');

const jsonDigest = (text: string) => sha256(JSON.stringify(text));

function serializedSnapshot(cache: NativeAnalysisCache, advanceMs?: number) {
  const snapshot = cache.snapshot();
  if (advanceMs !== undefined)
    snapshot.header.baselineTime = Date.now() + advanceMs;
  return roundTripAnalysisSnapshot(snapshot);
}

const parseCache = (
  cache: NativeAnalysisCache,
  key = 'test',
  advanceMs?: number,
) => parseAnalysisSnapshot(serializedSnapshot(cache, advanceMs), key, 'config');

const newCache = (
  snapshot?: ReturnType<typeof parseAnalysisSnapshot>,
  key = 'test',
) => new NativeAnalysisCache(key, snapshot, 'config');

function disposeContext(context: object) {
  if ('dispose' in context && typeof context.dispose === 'function')
    (context as { dispose(): void }).dispose();
}

const openContext = (
  project: TypeScriptSemanticProject,
  cache: NativeAnalysisCache,
) =>
  cache.restoreContext(project) ??
  createTypeScriptDependencyContext(project, { analysisCache: cache });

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

function fixture(initialFiles: Record<string, FixtureContent> = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-programless-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  const fixtureFiles = new Set<string>();
  const write = (name: string, content: FixtureContent) => {
    fixtureFiles.add(name);
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(
      file(name),
      typeof content === 'string' || Buffer.isBuffer(content)
        ? content
        : JSON.stringify(content),
    );
  };
  write('tsconfig.json', '{}');
  for (const [name, content] of Object.entries(initialFiles))
    write(name, content);

  const boundary = (
    workspaceFiles: readonly string[],
    configs: readonly string[],
  ) =>
    createWorkspaceSourceBoundary(
      workspaceFiles.map((name) => file(name)),
      undefined,
      readFixtureSourceCoverage(configs.map((name) => file(name))),
    );

  const semanticProject = (
    files: readonly string[],
    descriptor: {
      configName?: string;
      workspaceFiles?: readonly string[];
      configs?: readonly string[];
      options?: ts.CompilerOptions;
    } = {},
  ): TypeScriptSemanticProject => {
    const configName = descriptor.configName ?? 'tsconfig.json';
    return {
      configPath: file(configName),
      fileNames: files.map((name) => file(name)),
      admissionMode: 'coverage-bounded',
      compilationObligationScope: 'generated-declaration-project-v1',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      options: { ...COMPILER_OPTIONS, ...descriptor.options },
      workspaceSourceBoundary: boundary(
        descriptor.workspaceFiles ?? files,
        descriptor.configs ?? [configName],
      ),
    };
  };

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
    return semanticProject(names, {
      workspaceFiles: [...names, ...support],
      configs: selected,
      options,
    });
  };

  return { file, write, boundary, semanticProject, project };
}

function collect(
  project: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const restored = previous === undefined ? undefined : parseCache(previous);
  if (previous !== undefined) expect(restored).toBeDefined();
  const cache = newCache(restored);
  const context = openContext(project, cache);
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
  disposeContext(context);
  return { cache, records, facts, members, targets };
}

function runClosure<T>(
  projects: readonly TypeScriptSemanticProject[],
  previous: NativeAnalysisCache | undefined,
  inspect: (context: ReturnType<typeof openContext>) => T,
) {
  const cache = newCache(
    previous === undefined ? undefined : parseCache(previous, 'test', 60_000),
  );
  const contexts = projects.map((project) => {
    cache.configClosures.set(project.configPath, [project.configPath]);
    cache.inputs.observeConfig([{ filePath: project.configPath }]);
    const context = openContext(project, cache);
    const result = inspect(context);
    disposeContext(context);
    return result;
  });
  return { cache, contexts };
}

const tsconfig = (body: Record<string, unknown>) => ({
  compilerOptions: TSCONFIG_OPTIONS,
  ...body,
});

const expectPartial = (cache: NativeAnalysisCache, restoredImporters: number) =>
  expect(cache.metrics).toMatchObject({
    semanticPrograms: 1,
    partialContexts: 1,
    restoredImporters,
  });

const expectRestored = (cache: NativeAnalysisCache) =>
  expect(cache.metrics).toMatchObject({
    semanticPrograms: 0,
    restoredContexts: 1,
  });

const jsSupportCase = (
  loader: 'require' | 'loader',
  overrides: Partial<{
    skipLibCheck: boolean;
    noResolve: boolean;
    independent: boolean;
  }> = {},
) => ({
  loader,
  skipLibCheck: false,
  noResolve: false,
  independent: false,
  ...overrides,
});

it('preserves the JSON source fingerprint for large declarations with escaped text and surrogate pairs', () => {
  const prefix = 'a'.repeat(65_535);
  const suffix = '"\\\n漢字'.repeat(20_000);
  const source = `${prefix}🚀\u{D800}\0\u{DC00}${suffix}`;
  expect(nativeFingerprint(source)).toBe(jsonDigest(source));
});

it('rechecks source text on an updated compiler node and on a separate syntax input', () => {
  const source = ts.createSourceFile(
    'main.ts',
    'export {}',
    ts.ScriptTarget.Latest,
  );
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    jsonDigest('export {}'),
  );
  source.text = 'export const value = 1';
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    jsonDigest('export const value = 1'),
  );
  expect(nativeSourceTextVersion('overlay', source)).toBe(
    jsonDigest('overlay'),
  );
  expect(nativeSourceTextVersion(source.text, source)).toBe(
    jsonDigest('export const value = 1'),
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
  const frozenChild = Object.freeze({ b: 2, a: -0 });
  const complex = {
    z: [undefined, NaN, Infinity, Symbol('ignored'), () => 1, frozenChild],
    omitted: undefined,
    fn: () => 2,
    nested: frozenChild,
    custom: {
      toJSON: () => ({ d: 4, c: 3 }),
    },
    'quote"\\key': 'line\nbreak',
  };
  const canonicalJson = JSON.stringify({
    custom: { c: 3, d: 4 },
    nested: { a: 0, b: 2 },
    'quote"\\key': 'line\nbreak',
    z: [null, null, null, null, null, { a: 0, b: 2 }],
  });
  expect(nativeFingerprint(complex)).toBe(
    createHash('sha256').update(canonicalJson).digest('hex'),
  );
  const expectedFrozenPair = createHash('sha256')
    .update('{"x":{"a":0,"b":2},"y":{"a":0,"b":2}}')
    .digest('hex');
  expect(
    withNativeFingerprintRecords(() =>
      nativeFingerprint(Object.freeze({ x: frozenChild, y: frozenChild })),
    ),
  ).toBe(expectedFrozenPair);
  expect(withNativeFingerprintRecords(() => nativeFingerprint(complex))).toBe(
    createHash('sha256').update(canonicalJson).digest('hex'),
  );
});

it.each(['member-version', 'target-identity'] as const)(
  'requalifies changed coverage after validating a restored DTO (%s)',
  (change) => {
    const f = fixture({
      'a.ts':
        'import { value } from "./value"; export { value } from "./value";',
      'value.ts': 'export const value = 1;',
    });
    const project = f.project(['a.ts', 'value.ts']);
    const snapshot = structuredClone(collect(project).cache.snapshot());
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
    const cache = newCache(snapshot);
    expect(cache.restoreContext(project)).toBeUndefined();
    expect(cache.metrics.restoredContexts ?? 0).toBe(0);
  },
);

it.each(['query', 'project', 'importer', 'facts'] as const)(
  'revalidates a stored Native context when its %s binding changes',
  (change) => {
    const { file, project: makeProject } = fixture({
      'a.ts': 'import "./dep";',
      'dep.ts': 'export {};',
    });
    const project = makeProject(['a.ts', 'dep.ts']);
    const snapshot = parseStoredAnalysisSnapshot(
      serializedSnapshot(collect(project).cache),
      'test',
      'config',
    )!;
    const [id, record] = Object.entries(snapshot.contexts)[0]!;
    const control = newCache(snapshot);
    const restored = control.restoreContext(project)!;
    const [occurrence] = restored.getImportRecords(file('a.ts'));
    expect(
      restored.getDependencyFact(occurrence).resolution.target,
    ).toMatchObject({ resolvedFileName: file('dep.ts') });
    expect(control.metrics.semanticPrograms).toBe(0);

    let altered = newCache(snapshot);
    switch (change) {
      case 'query': {
        const key = record.queryIds[0]!;
        altered.queries[key] = {
          ...snapshot.queries[key],
          contextId: 'another-context',
        };
        break;
      }
      case 'project': {
        const state = snapshot.projects[id];
        altered.projects[id] = {
          ...state,
          members: state.members.filter((entry) => entry !== file('dep.ts')),
        };
        break;
      }
      case 'facts': {
        const key = record.sources[file('a.ts')]!;
        altered.importers[key] = { ...snapshot.importers[key], facts: {} };
        break;
      }
      case 'importer': {
        altered = newCache(
          missingStoredImporter(snapshot, record.sources[file('a.ts')]!),
        );
        break;
      }
    }
    expect(altered.restoreContext(project)).toBeUndefined();
    expect(altered.metrics.restoredContexts ?? 0).toBe(0);
  },
);

it('keeps generated checker targets mutable without sharing origin edits or merging different requests', () => {
  const {
    file,
    write,
    project: makeProject,
  } = fixture({
    'a.ts':
      '/// <reference path="./item.d.ts" />\nexport type { Item } from "./item";\nimport "./view.vue";',
    'item.d.ts': 'export type Item = string;',
  });
  const project = makeProject(['a.ts', 'item.d.ts']);
  const imports = createImportAnalysisContext();
  function read(name: string) {
    write(name, '{"extends":"./tsconfig.json"}');
    const configPath = file(name);
    const context = createTypeScriptDependencyContext({
      ...project,
      configPath,
      sourceConfigPath: project.configPath,
    });
    try {
      const targets = new Map(
        context.getImportRecords(file('a.ts')).map((record) => {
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
        file('item.d.ts'),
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
      file('item.d.ts'),
    );
    write('view.vue', '<template />');
    const second = read('tsconfig.second.json');
    expect(second.get('./view.vue')?.resolvedBy).toBe('checker-source');
    first.get('./item')!.resolutionOrigin!.target = 'changed';
    expect(second.get('./item')!.resolutionOrigin!.target).toBe(
      file('item.d.ts'),
    );
  } finally {
    imports.dispose?.();
  }
});

describe('checkpoint guards for unreported inputs', () => {
  it('detects a nested type manifest change without a type root membership change', () => {
    const manifest = 'node_modules/@types/probe/package.json';
    const { file, write } = fixture({ [manifest]: '{"version":"1.0.0"}' });
    const cache = newCache();
    const archive = new Date('2020-01-01T00:00:00Z');
    utimesSync(file(manifest), archive, archive);
    cache.inputs.observe(file('node_modules/@types'), 'type-packages');
    const guard = InputCheckpoint.capture(cache, new Map())!;
    expect(guard.current()).toBe(true);
    write(manifest, '{"version":"2.0.0"}');
    utimesSync(file(manifest), archive, archive);
    expect(guard.current()).toBe(false);
  });

  it('guards a content input even if a plan owns the same output', () => {
    const name = 'generated/tsconfig.json';
    const { file, write } = fixture({ [name]: '{}' });
    const cache = newCache();
    cache.inputs.observe(file(name), 'content');
    const guard = InputCheckpoint.capture(
      cache,
      new Map(),
      new Set([file(name)]),
    )!;
    expect(guard.current()).toBe(true);
    write(name, '{"files":[]}');
    expect(guard.current()).toBe(false);
  });

  it('accepts a new lexical parent only while the file probe still misses', () => {
    const { file, write } = fixture();
    const cache = newCache();
    cache.inputs.observe(file('out/sub/package.json'), 'file');
    const guard = InputCheckpoint.capture(cache, new Map())!;
    expect(guard.current()).toBe(true);
    write('out/sub/index.d.ts', 'export {};');
    expect(guard.current()).toBe(true);
    write('out/sub/package.json', '{}');
    expect(guard.current()).toBe(false);
  });

  it('rejects a newly linked ancestor even if the file probe still misses', () => {
    const { file } = fixture();
    const cache = newCache();
    mkdirSync(file('target'));
    cache.inputs.observe(file('out/package.json'), 'file');
    const guard = InputCheckpoint.capture(cache, new Map())!;
    expect(guard.current()).toBe(true);
    symlinkSync(file('target'), file('out'), 'junction');
    expect(guard.current()).toBe(false);
  });

  it('rejects new directories that were probed directly', () => {
    const { file } = fixture();
    const cache = newCache();
    cache.inputs.observe(file('out/package.json'), 'file');
    cache.inputs.observe(file('out'), 'directory');
    const guard = InputCheckpoint.capture(cache, new Map())!;
    expect(guard.current()).toBe(true);
    mkdirSync(file('out'));
    expect(guard.current()).toBe(false);
  });
});

describe('bounded compiler context replacement and incremental inputs', () => {
  it('preserves module specifier code units in stored and restored compiler facts', () => {
    const names = [
      './missing-漢字🚀',
      './missing-\u{D800}',
      './missing-\u{DC00}',
    ];
    const f = fixture({
      'a.ts': names.map((name) => `import ${JSON.stringify(name)};`).join('\n'),
    });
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
      const {
        file,
        write,
        project: makeProject,
      } = fixture({
        'dirty.ts': 'import "./env.js"; export {};',
        'clean.ts':
          role === 'augmentation'
            ? 'export {}; declare module "./env.js" {}'
            : 'import "./env.js"; export {};',
        'producer.ts': 'export interface Value {}',
      });
      writeFileSync(
        file('env.d.ts'),
        'export type { Value } from "./producer.js";',
      );
      const project = makeProject(['dirty.ts', 'clean.ts']);
      const before = observe(project).context;
      expect(before.hasSourceFile(file('env.d.ts'))).toBe(true);
      const priorClean = before.getImportRecords(file('clean.ts'))[0]!;
      expect(before.getDependencyFact(priorClean).admission).toBe('admitted');

      write('dirty.ts', 'export const edited = 1;');
      const shard = observe(project, [file('dirty.ts')]);
      const assembled = composeNativeContext({
        adapter: shard.adapter,
        observed: shard.context,
        previous: before,
        reusableFiles: new Set([file('clean.ts'), file('env.d.ts')]),
      })?.context;
      const cold = observe(project).context;
      expect(assembled?.getImportRecords(file('dirty.ts'))).toEqual([]);
      expect(assembled?.hasSourceFile(file('env.d.ts'))).toBe(
        role === 'import',
      );
      expect(assembled?.getImportRecords(file('env.d.ts'))).toEqual(
        cold.getImportRecords(file('env.d.ts')),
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
    const {
      file,
      write,
      project: makeProject,
    } = fixture({
      'package.json': '{"type":"module"}',
      'dirty.ts': 'import "helper"; export {};',
      'helper/package.json':
        '{"name":"helper","type":"module","exports":"./index.ts"}',
      'helper/index.ts': 'export { value } from "../producer.js";',
      'producer.ts': 'export const value = 1;',
    });
    mkdirSync(file('node_modules'));
    symlinkSync(file('helper'), file('node_modules/helper'), 'junction');
    const project = makeProject(['dirty.ts', 'helper/index.ts'], {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    });
    const before = observe(project).context;
    write('dirty.ts', 'import "helper"; export const edited = 1;');
    const shard = observe(project, [file('dirty.ts')]);
    const helperPath = file('helper/index.ts');
    const helperSource = shard.adapter.program.getSourceFile(helperPath)!;
    const record = shard.context.getImportRecords(helperPath)[0]!;
    expect(
      shard.adapter.program.isSourceFileFromExternalLibrary(helperSource),
    ).toBe(true);
    expect(
      shard.context.getDependencyFact(record).referenceRequirement,
    ).toEqual({
      kind: 'compiler-membership',
      targetFileName: file('producer.ts'),
    });
    const assembled = composeNativeContext({
      adapter: shard.adapter,
      observed: shard.context,
      previous: before,
      reusableFiles: new Set([file('helper/index.ts')]),
    });
    expect(assembled?.restoredFiles.has(file('helper/index.ts'))).toBe(true);
    expect(
      assembled?.context.getDependencyFact(record).referenceRequirement,
    ).toEqual({
      kind: 'compiler-membership',
      targetFileName: file('producer.ts'),
    });
  });

  it('rebuilds occurrence positions without resolving unchanged module requests after a body edit', () => {
    const f = fixture({
      'a.ts': 'import { version } from "./one"; export const n = version;',
      'one.ts': 'export const version = 1;',
    });
    const project = f.project(['a.ts', 'one.ts']);
    const first = collect(project);
    f.write(
      'a.ts',
      '// shifted\nimport { version } from "./one"; export const n = version + 1;',
    );
    const warm = collect(project, first.cache);
    const cold = collect(project);
    expect(warm.records).not.toEqual(first.records);
    expect(warm.records).toEqual(cold.records);
    expect(warm.facts.map((fact) => fact.resolution.target)).toEqual(
      cold.facts.map((fact) => fact.resolution.target),
    );
    expect(warm.targets).toEqual(cold.targets);
    expect(warm.cache.metrics.syntaxFactBuilds).toBe(1);
    expect(warm.cache.metrics.resolverCalls).toBe(0);
    expect(warm.cache.metrics.queryHits).toBe(1);
    expect(collect(project, warm.cache).cache.metrics.semanticPrograms).toBe(0);
  });

  it('distinguishes require and import conditions for a repeated module specifier', () => {
    const f = fixture({
      'a.mts':
        'import type { V } from "conditional" with { "resolution-mode": "import" }; export type T = V;',
      'node_modules/conditional/package.json': {
        name: 'conditional',
        type: 'module',
        exports: { '.': { import: './index.d.mts', require: './index.d.cts' } },
      },
      'node_modules/conditional/index.d.mts': 'export type V = 1;',
      'node_modules/conditional/index.d.cts': 'export type V = 2;',
    });
    const project = f.project(['a.mts'], {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    });
    const first = collect(project);
    f.write(
      'a.mts',
      'import type { V } from "conditional" with { "resolution-mode": "require" }; export type T = V;',
    );
    const warm = collect(project, first.cache);
    const cold = collect(project);
    expect(first.facts[0]?.resolution.target?.resolvedFileName).toBe(
      f.file('node_modules/conditional/index.d.mts'),
    );
    expect(warm.facts[0]?.resolution.target?.resolvedFileName).toBe(
      f.file('node_modules/conditional/index.d.cts'),
    );
    expect(warm.facts.map((fact) => fact.resolution.target)).toEqual(
      cold.facts.map((fact) => fact.resolution.target),
    );
    expect(warm.targets).toEqual(cold.targets);
    expect(warm.cache.metrics.resolverCalls).toBe(1);
  });

  it('reuses the unchanged peer callback and rebuilds the edited import in the current Program', () => {
    const f = fixture({
      'a.ts': 'import "./one";',
      'b.ts': 'import "./one";',
      'one.ts': 'export {};',
      'two.ts': 'export {};',
    });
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

  it('propagates a shared query across pages and keeps runtime-only dependencies local', () => {
    const f = fixture({
      'a.ts': 'import "./value";',
      'value.ts': 'export {};',
    });
    const snapshot = parseCache(
      collect(f.project(['a.ts', 'value.ts'])).cache,
    )!;
    const context = Object.values(snapshot.contexts)[0]!;
    const query = Object.values(snapshot.queries)[0]!;
    const importer = Object.values(snapshot.importers)[0]!;
    const input = (inputId: string) => ({
      inputId,
      expectedVersion: 'previous',
    });
    const writer = emptyRecords();
    const reader = emptyRecords();
    const ledger = emptyRecords();
    writer.contexts.writer = {
      ...context,
      environment: {
        ...context.environment,
        dependencies: [input('environment')],
      },
    };
    writer.importers.writer = {
      ...importer,
      contextId: 'writer',
      queryIds: ['shared'],
    };
    reader.contexts.reader = {
      ...context,
      sharedEnvironment: {
        ...context.sharedEnvironment,
        dependencies: [input('types')],
        queryIds: ['shared'],
      },
    };
    reader.importers.reader = {
      ...importer,
      contextId: 'reader',
      queryIds: [],
    };
    reader.importers.unrelated = {
      ...importer,
      contextId: 'unrelated',
      queryIds: [],
    };
    ledger.queries.shared = {
      ...query,
      contextId: 'writer',
      dependencies: [input('lookup')],
    };
    ledger.runtimeQueries.runtime = {
      ...query,
      contextId: 'writer',
      dependencies: [input('runtime')],
    };
    // The consumer precedes both the producer and the shared query.
    // Invalidating pages independently would miss the reader.
    bindInvalidationPages(
      snapshot,
      [reader, writer, ledger].map((page) => new InvalidationPage(page)),
    );
    const changed = (id: string) =>
      new AnalysisInvalidation(snapshot, newCache().inputs, new Set([id]), []);
    for (const event of ['environment', 'lookup']) {
      const dirty = changed(event);
      expect(dirty.resolutionDirty).toEqual(new Set(['shared']));
      expect(dirty.semanticDirty).toEqual(new Set(['reader', 'writer']));
      expect(dirty.runtimeResolutionDirty.size).toBe(0);
    }
    const types = changed('types');
    expect(types.semanticDirty).toEqual(new Set(['reader']));
    expect(types.resolutionDirty.size).toBe(0);
    const runtime = changed('runtime');
    expect(runtime.runtimeResolutionDirty).toEqual(new Set(['runtime']));
    expect(runtime.resolutionDirty.size).toBe(0);
    expect(runtime.semanticDirty.size).toBe(0);
    runtime.invalidateContext('writer');
    expect(runtime.resolutionDirty).toEqual(new Set(['shared']));
    expect(runtime.semanticDirty).toEqual(new Set(['writer']));
  });

  it('invalidates a stored project through transient scans without pinning its rows', () => {
    const f = fixture({
      'a.ts': 'import "./value";',
      'value.ts': 'export {};',
    });
    const project = f.project(['a.ts', 'value.ts']);
    const snapshot = parseCache(collect(project).cache)!;
    function scanned<T>(records: Record<string, T>) {
      const table = new Proxy(records, {
        get() {
          throw new Error('Invalidation requested a resident row');
        },
      });
      registerAnalysisRecordScan(table, () => Object.entries(records));
      return table;
    }
    const cache = newCache({
      ...snapshot,
      contexts: scanned(snapshot.contexts),
      queries: scanned(snapshot.queries),
      importers: scanned(snapshot.importers),
    });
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
    const f = fixture({
      'a.ts': 'import "./value";',
      'b.ts': 'import "./value";',
      'value.ts': 'export {};',
    });
    const project = f.project(['a.ts', 'b.ts', 'value.ts']);
    const first = collect(project);
    const cache = newCache(parseCache(first.cache)!);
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

  it.each([
    'affecting mtime',
    'failed candidate',
    'new type package',
    'additional type package',
  ] as const)(
    'protects cold and restored launch receipts from a changed %s',
    async (change) => {
      const f = fixture({
        'a.ts': 'import "pkg"; import "./missing";',
        'node_modules/pkg/package.json': { name: 'pkg', types: 'index.d.ts' },
        'node_modules/pkg/index.d.ts': 'export {};',
      });
      if (change === 'additional type package')
        f.write('node_modules/@types/existing/index.d.ts', 'export {};');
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
      else if (
        change === 'new type package' ||
        change === 'additional type package'
      )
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
      const f = fixture({
        'a.ts': 'import "./external";',
        'b.ts': 'import "./local";',
        'local.ts': 'export {};',
        'external.ts': 'export {};',
      });
      const project = f.project(['a.ts', 'b.ts', 'local.ts']);
      const first = collect(project);
      f.write('tsconfig.other.json', { files: ['external.ts'] });
      const configs = ['tsconfig.json', 'tsconfig.other.json'];
      if (state === 'overlapping') configs.push('tsconfig.support.json');
      const next = {
        ...project,
        workspaceSourceBoundary: f.boundary(
          ['a.ts', 'b.ts', 'local.ts', 'external.ts'],
          configs,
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
      const bytes = encode('import "./裿";');
      const f = fixture({ 'a.ts': bytes, '裿.ts': 'export {};' });
      const project = f.project(['a.ts', '裿.ts']);
      const cold = collect(project);
      expect(cold.cache.files[f.file('a.ts')]!.physicalVersion).toBe(
        sha256(bytes),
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
    const text = Buffer.from('import "./dep"; // ');
    const f = fixture({
      'a.ts': Buffer.concat([text, Buffer.from([0x80])]),
      'dep.ts': 'export {};',
    });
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
    const f = fixture({
      'a.ts': 'import "pkg";',
      'b.ts': 'export const n = 1;',
      'node_modules/pkg/package.json': { name: 'pkg', exports: './index.d.ts' },
      'node_modules/pkg/index.d.ts': 'export {};',
    });
    const names = ['a.ts', 'b.ts'];
    const first = collect(f.project(names));
    expect(first.cache.metrics.resolverFileReads).toBeGreaterThan(0);
    const manifest = f.file('node_modules/pkg/package.json');
    const packageQuery = Object.values(first.cache.queries).find(
      (query) => query.file === f.file('a.ts'),
    )!;
    const hasManifestInput = (kind: string) =>
      packageQuery.dependencies.some((input) => {
        const record = first.cache.inputs.records[input.inputId];
        return record.path === manifest && record.kind === kind;
      });
    expect(hasManifestInput('manifest')).toBe(true);
    expect(hasManifestInput('content')).toBe(false);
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
      const f = fixture({ 'a.ts': 'import "./dep";', 'dep.ts': 'export {};' });
      const project = f.project(['a.ts', 'dep.ts']);
      const snapshot = structuredClone(collect(project).cache.snapshot());
      const context = Object.values(snapshot.contexts)[0]!;
      const key = context.queryIds[0]!;
      if (damage === 'omitted subscription') context.queryIds = [];
      else snapshot.queries[key]!.dependencies = [];
      expect(validatedSnapshot(snapshot)).toBeUndefined();
      const cache = newCache(snapshot);
      expect(cache.restoreContext(project)).toBeUndefined();
      if (damage !== 'omitted dependency') return;
      createTypeScriptDependencyContext(project, { analysisCache: cache });
      expect(cache.metrics.resolverCalls).toBe(1);
    },
  );

  it('shares freshly extracted text facts only within the invalidated Source Config', () => {
    const f = fixture({
      'a.ts': 'import "./value";',
      'value.ts': 'export {};',
    });
    const first = f.project(['a.ts', 'value.ts']);
    f.write('tsconfig.other.json', { files: ['a.ts', 'value.ts'] });
    const second = { ...first, configPath: f.file('tsconfig.other.json') };
    const cache = newCache(undefined, 'syntax');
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

  it.each([
    {
      edit: 'an ES2022 module body',
      before: 'export const a = 1;',
      after: 'export const a = 2;',
      target: ts.ScriptTarget.ES2022,
      accepted: true,
      requests: [],
    },
    {
      edit: 'an ES5 identifier adjacent to require',
      before: 'export {};',
      after: 'export {}; 𐀀require("./a");',
      target: ts.ScriptTarget.ES5,
      accepted: false,
      requests: ['./a'],
    },
    {
      edit: 'a forced module with a top-level await regular expression',
      before: 'require("pkg");',
      after: 'await /require("pkg")/g;',
      target: ts.ScriptTarget.ES2022,
      accepted: false,
      requests: [],
    },
  ])(
    'compares $edit against the current bounded Program',
    ({ before, after, target, accepted, requests }) => {
      const f = fixture({ 'index.ts': before });
      const file = f.file('index.ts');
      const project = f.project(['index.ts'], {
        target,
        moduleDetection: ts.ModuleDetectionKind.Force,
      });
      const { configPath, workspaceSourceBoundary } = project;
      const { cache } = runClosure([project], undefined, (context) =>
        context.getFileDependencyFacts!(file),
      );
      const snapshot = parseCache(cache, 'test', 60_000);
      f.write('index.ts', after);
      const current = newCache(snapshot);
      current.configClosures.set(configPath, [configPath]);
      const moves = compareSourceInputs(
        current,
        workspaceSourceBoundary!,
        new Map([[configPath, new Set([file])]]),
      );
      expect(moves).toEqual(accepted ? new Map() : undefined);
      expect(current.metrics.semanticPrograms).toBe(1);
      const facts = current.files[file]!;
      expect(facts.sourceVersion).toBe(nativeSourceTextVersion(after));
      expect(facts.requests.map((item) => item.occurrence.specifier)).toEqual(
        requests,
      );
    },
  );

  it('reuses neutral text facts while Pending and Locked retain independent compiler evidence', () => {
    const f = fixture({
      'a.ts': 'import type { Value } from "./value"; export type T = Value;',
      'value.ts': 'export interface Value {}',
    });
    const project = f.project(['a.ts', 'value.ts']);
    const cache = newCache(undefined, 'syntax');
    const pending = createTypeScriptDependencyContext(
      { ...project, analysisBinding: { phase: 'pending', checker: 'tsc' } },
      { analysisCache: cache },
    );
    const fileA = f.file('a.ts');
    const original = pending.getFileDependencyFacts!(fileA)!;
    const expected = structuredClone(original);
    original.requests[0]!.occurrence.specifier = './unobserved';
    const locked = createTypeScriptDependencyContext(project, {
      analysisCache: cache,
    });
    expect(cache.metrics.semanticPrograms).toBe(2);
    expect(cache.metrics.syntaxFactHits).toBeGreaterThan(0);
    expect(locked.getFileDependencyFacts!(fileA)).toEqual(expected);
    expect(pending.nativeEvidence!.contexts[0]!.authority.phase).toBe(
      'pending',
    );
    expect(locked.nativeEvidence!.contexts[0]!.authority.phase).toBe('locked');
    expect(pending.nativeEvidence!.contexts[0]!.id).not.toBe(
      locked.nativeEvidence!.contexts[0]!.id,
    );
    const changed = cache.readFileSyntax(fileA, 'import "./new";');
    expect(
      changed.requests.map((request) => request.occurrence.specifier),
    ).toEqual(['./new']);
    expect(changed.sourceVersion).not.toBe(expected.sourceVersion);
    expect(pending.getFileDependencyFacts!(fileA)).toEqual(expected);
    expect(locked.getFileDependencyFacts!(fileA)).toEqual(expected);
    const next = newCache(undefined, 'syntax');
    expect(next.readFileSyntax(fileA, 'import "./new";')).toEqual(changed);
    expect(next.metrics.syntaxFactBuilds).toBe(1);
    changed.requests[0]!.occurrence.specifier = './another';
    expect(cache.readFileSyntax(fileA, 'import "./new";')).toEqual(
      next.readFileSyntax(fileA, 'import "./new";'),
    );
  });

  it('isolates caller modifications from live and restored occurrence facts', () => {
    const f = fixture({
      'a.ts': 'import "./value";',
      'value.ts': 'export {};',
    });
    const project = f.project(['a.ts', 'value.ts']);
    const cache = newCache();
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

    const snapshot = parseCache(cache);
    expect(snapshot).toBeDefined();
    const restored = newCache(snapshot);
    const replay = restored.restoreContext(project);
    expect(replay?.getImportRecords(file)).toEqual([original]);
    expect(replay?.findDependencyFact!(alternate)).toEqual(exact);
    expect(restored.metrics.semanticPrograms).toBe(0);
  });

  it('protects repeated restored graph occurrences while callers edit their copies', () => {
    const f = fixture({
      'a.ts': 'import "./value";\nimport "./value";',
      'value.ts': 'export {};',
    });
    const project = f.project(['a.ts', 'value.ts']);
    const snapshot = parseStoredAnalysisSnapshot(
      serializedSnapshot(collect(project).cache),
      'test',
      'config',
    )!;
    const context = newCache(snapshot).restoreContext(project)!;
    const facts = projectNativeReferenceFacts(context, {
      fileNames: project.fileNames,
      compilerOptions: project.options,
      extensions: [],
    })!;
    const file = f.file('a.ts');
    const requests = context.getNativeFileRequests!(file);
    requests[0]!.record.locator.occurrence = 99;
    const records = facts.dependencies.map(({ importRecord }) => importRecord);
    expect(records.map(({ locator }) => locator.occurrence)).toEqual([0, 1]);
    expect(Reflect.set(records[0]!.locator, 'occurrence', 99)).toBe(false);
    expect(Reflect.set(records[1]!, 'specifier', './other')).toBe(false);
    expect(context.getImportRecords(file)).toEqual(records);
  });

  it('rebuilds only subscribers of a changed type package manifest', () => {
    const manifest = 'node_modules/@types/probe/package.json';
    const archiveTime = new Date('2020-01-01T00:00:00Z');
    const fixtures = [0, 1].map(() => {
      const f = fixture({
        'a.ts': 'export const value = 1;',
        [manifest]: '{"name":"@types/probe","version":"1.0.0"}',
        'node_modules/@types/probe/index.d.ts': 'declare const probe: number;',
      });
      utimesSync(f.file(manifest), archiveTime, archiveTime);
      return f;
    });
    const projects = fixtures.map((f) =>
      f.project(['a.ts'], {
        types: ['probe'],
        typeRoots: [f.file('node_modules/@types')],
      }),
    );
    const run = (previous?: NativeAnalysisCache) => {
      const snapshot =
        previous === undefined
          ? undefined
          : parseCache(previous, 'type-packages');
      if (previous !== undefined) expect(snapshot).toBeDefined();
      const cache = newCache(snapshot, 'type-packages');
      for (const project of projects) {
        const context = openContext(project, cache);
        const files = context.getContributionFileNames!();
        for (const file of files)
          for (const request of context.getImportRecords(file))
            context.getDependencyFact(request);
        disposeContext(context);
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
    const f = fixture({
      'a.ts': 'import type { Value } from "./b"; export type T = Value;',
      'b.ts': 'export interface Value {}',
      '.limina/provider.json': {
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
          outDir: 'dts',
        },
        files: ['../b.ts'],
      },
    });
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
    expectRestored(warm.cache);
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
      const f = fixture({
        'a.js': '/** @type {import("./value").Value} */\nexport let value;',
        'value.d.ts': 'export interface Value {}',
      });
      const project = f.project(['a.js', 'value.d.ts'], {
        allowJs: true,
        checkJs: true,
      });
      const first = collect(project);
      const independent = fixture({
        'independent.ts': 'export const value = 1;',
      });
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
      const cache = newCache(snapshot);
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
    const f = fixture({ 'a.ts': source, 'b.ts': 'export interface Value {}' });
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
      const f = fixture({ 'a.ts': source, 'b.ts': 'export {};' });
      expect(collect(f.project(['a.ts'])).targets).toEqual([]);
    },
  );

  it('separates augmentation resolution from declaration admission and script ambient names', () => {
    const f = fixture({
      'a.ts': 'export {}; declare module "./b" {} declare module "./env" {}',
      'b.ts': 'export {};',
      'env.d.ts': 'import "./c"; export {};',
      'c.ts': 'export {};',
    });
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
    jsSupportCase('require'),
    jsSupportCase('require', { skipLibCheck: true }),
    jsSupportCase('loader'),
    jsSupportCase('require', { noResolve: true }),
    jsSupportCase('require', { noResolve: true, independent: true }),
    jsSupportCase('loader', { independent: true }),
  ])(
    'preserves qualified JS compiler support separately from runtime calls: %j',
    (input) => {
      const f = fixture({
        'a.js': `function use(${input.loader}) { return ${input.loader}("./env"); } export {};`,
        'env.d.ts':
          'import type {Value} from "./b"; export declare const value: Value;',
        'b.ts': 'export interface Value { n: number }',
      });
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
    const f = fixture({
      'a.ts': 'import "./b"; import "./env"; export {};',
      'b.ts': 'export {};',
      'env.d.ts': 'import "./c"; export {};',
      'c.ts': 'export {};',
    });
    const obligations = (cache: NativeAnalysisCache) =>
      Object.values(cache.contexts).flatMap((record) =>
        record.native!.snapshot.obligations.map(summarizeCompilationObligation),
      );
    const first = collect(f.project(['a.ts'], { noResolve: true }));
    expect(first.targets).toEqual([]);
    expect(first.members).not.toContain(f.file('env.d.ts'));
    expect(obligations(first.cache)).toEqual(['not-required', 'not-required']);
    const next = collect(
      f.project(['a.ts', 'env.d.ts'], { noResolve: true }),
      first.cache,
    );
    expect(next.targets).toEqual([]);
    expect(next.members).toContain(f.file('env.d.ts'));
    expect(obligations(next.cache)).toEqual([
      'not-required',
      'not-required',
      'not-required',
    ]);
  });

  it('collects separate compiler implicit requests for distinct TSX contexts', () => {
    const f = fixture({
      'a.tsx': '<div />;',
      'node_modules/react/jsx-runtime.d.ts': 'export {};',
      'node_modules/preact/jsx-runtime.d.ts': 'export {};',
    });
    const cache = newCache();
    const requests = ['react', 'preact'].map((jsxImportSource) => {
      const context = createTypeScriptDependencyContext(
        f.project(['a.tsx'], { jsx: ts.JsxEmit.ReactJSX, jsxImportSource }),
        { analysisCache: cache },
      );
      const specifiers = context
        .getImportRecords(f.file('a.tsx'))
        .map((record) => record.specifier);
      context.dispose();
      return specifiers;
    });
    expect(requests).toEqual([['react/jsx-runtime'], ['preact/jsx-runtime']]);
    expect(cache.metrics.semanticPrograms).toBe(2);
  });

  it('recollects incoming occurrences without loading an external declaration cycle', () => {
    const f = fixture({
      'a.ts': 'import "./env"; export {};',
      'second.ts': 'import "./env"; export {};',
      'env.d.ts': 'import "./cycle"; import "./b"; export {};',
      'cycle.d.ts': 'import "./env"; export {};',
      'b.ts': 'export {};',
    });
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
    const f = fixture({ 'a.ts': 'import "./b"; export {};' });
    let result = collect(f.project(['a.ts']));
    expect(result.targets).toEqual([]);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    f.write('b.ts', 'export {};');
    result = collect(f.project(['a.ts']), result.cache);
    expect(result.targets).toEqual([f.file('b.ts')]);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  });

  it('stops at JS implementations without a full-Program fallback and recollects a changed declaration', () => {
    const f = fixture({
      'a.ts': 'import "./env"; export {};',
      'env.d.ts': 'import "./helper.js"; export {};',
      'helper.js':
        'function f(require) { return require("./nested"); } export {};',
      'nested.d.ts': 'import "./b"; export {};',
      'b.ts': 'export {};',
    });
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
      const f = fixture({
        'a.ts': 'import "pkg";',
        'node_modules/pkg/package.json': {
          name: 'pkg',
          type,
          types: 'index.d.ts',
        },
        'node_modules/pkg/index.d.ts':
          'import type {Value} from "choice";export type T=Value;',
        'node_modules/choice/package.json': {
          name: 'choice',
          exports: { import: './esm.d.ts', require: './cjs.d.ts' },
        },
        'node_modules/choice/esm.d.ts': 'export interface Value {}',
        'node_modules/choice/cjs.d.ts': 'export interface Value {}',
      });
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
    const f = fixture({
      'pkg-a/a.ts': 'export const a = 1;',
      'pkg-a/shared.d.ts': 'import "./inner.js"; export const s: 1;',
      'pkg-a/inner.d.ts': 'export const inner: 1;',
      'pkg-b/clean.ts': 'export const clean = 1;',
      'pkg-b/b.ts':
        'import { s } from "../pkg-a/shared.js"; export const b = s;',
      'pkg-c/c.ts': 'export const c = 1;',
      'pkg-a/tsconfig.json': tsconfig({ files: ['a.ts', 'shared.d.ts'] }),
      'pkg-b/tsconfig.json': tsconfig({ files: ['clean.ts', 'b.ts'] }),
      'pkg-c/tsconfig.json': tsconfig({ files: ['c.ts'] }),
    });
    const configs = [
      'pkg-a/tsconfig.json',
      'pkg-b/tsconfig.json',
      'pkg-c/tsconfig.json',
    ];
    const packageBFiles = ['pkg-b/clean.ts', 'pkg-b/b.ts'];
    const makeProject = (
      configName: string,
      files: readonly string[],
      workspaceFiles: readonly string[],
    ) => f.semanticProject(files, { configName, workspaceFiles, configs });
    const inspect = (context: ReturnType<typeof openContext>) => ({
      members: [...context.getContributionFileNames!()],
      evidence: context.nativeEvidence,
    });

    const shared = f.file('pkg-a/shared.d.ts');
    const inner = f.file('pkg-a/inner.d.ts');
    const allRun1 = [
      'pkg-a/a.ts',
      'pkg-a/shared.d.ts',
      ...packageBFiles,
      'pkg-c/c.ts',
    ];
    const run1 = runClosure(
      [
        makeProject('pkg-b/tsconfig.json', packageBFiles, allRun1),
        makeProject('pkg-c/tsconfig.json', ['pkg-c/c.ts'], allRun1),
      ],
      undefined,
      inspect,
    );
    expect(run1.cache.metrics.semanticPrograms).toBe(2);
    expect(run1.contexts[0]!.members).not.toContain(shared);

    // Sibling pkg-a adds a new governed file -> workspace Coverage changes, pkg-c must restore with 0 Programs.
    f.write('pkg-a/added.ts', 'export const added = 1;');
    f.write(
      'pkg-a/tsconfig.json',
      tsconfig({ files: ['a.ts', 'shared.d.ts', 'added.ts'] }),
    );
    const allRun2 = [...allRun1, 'pkg-a/added.ts'];
    const packageCRun2 = makeProject(
      'pkg-c/tsconfig.json',
      ['pkg-c/c.ts'],
      allRun2,
    );
    const run2 = runClosure([packageCRun2], run1.cache, inspect);
    expectRestored(run2.cache);
    expect(run2.contexts[0]!.evidence?.contexts[0]?.inputs.coverage).toBe(
      nativeFingerprint(
        packageCRun2.workspaceSourceBoundary.sourceConfigCoverage,
      ),
    );
    expect(validatedSnapshot(run2.cache.snapshot())).toBeDefined();

    // stop -> expand: pkg-a drops shared.d.ts (file stays untouched on disk!) -> pkg-b must re-observe b.ts incrementally and expand shared.d.ts + inner.d.ts.
    f.write('pkg-a/tsconfig.json', tsconfig({ files: ['a.ts', 'added.ts'] }));
    const allRun3 = [
      'pkg-a/a.ts',
      'pkg-a/added.ts',
      ...packageBFiles,
      'pkg-c/c.ts',
    ];
    const run3 = runClosure(
      [makeProject('pkg-b/tsconfig.json', packageBFiles, allRun3)],
      run1.cache,
      inspect,
    );
    expectPartial(run3.cache, 1);
    expect(run3.contexts[0]!.members).toEqual(
      expect.arrayContaining([shared, inner]),
    );

    // expand -> stop: pkg-a re-claims shared.d.ts -> pkg-b must re-observe b.ts incrementally and stop before loading shared.d.ts.
    f.write(
      'pkg-a/tsconfig.json',
      tsconfig({ files: ['a.ts', 'shared.d.ts', 'added.ts'] }),
    );
    const run4 = runClosure(
      [makeProject('pkg-b/tsconfig.json', packageBFiles, allRun2)],
      run3.cache,
      inspect,
    );
    expectPartial(run4.cache, 1);
    expect(run4.contexts[0]!.members).not.toContain(shared);
    expect(run4.contexts[0]!.members).not.toContain(inner);
  });

  it.each([
    ['ordinary', '', 0],
    ['no-default-lib', '/// <reference no-default-lib="true" />\n', 'compiler'],
    ['explicit library', '/// <reference lib="es2015.collection" />\n', 1],
  ] as const)(
    'rechecks the library environment on deletion of a root with %s syntax',
    (_name, directive, programs) => {
      const f = fixture({
        'src/keep.ts': 'export const keep = 1;',
        'src/retire.ts': `${directive}export const retire = 2;`,
        'tsconfig.json': tsconfig({
          compilerOptions: { ...TSCONFIG_OPTIONS, noLib: false, lib: ['ES5'] },
          include: ['src'],
        }),
      });
      const observe = (files: string[], previous?: NativeAnalysisCache) =>
        runClosure(
          [
            f.semanticProject(files, {
              options: { noLib: false, lib: ['lib.es5.d.ts'] },
            }),
          ],
          previous,
          (context) =>
            context.nativeEvidence?.requests
              .filter((request) => request.channel === 'library')
              .map((request) => request.specifier),
        );
      const seed = observe(['src/keep.ts', 'src/retire.ts']);
      rmSync(f.file('src/retire.ts'));
      const incremental = observe(['src/keep.ts'], seed.cache);
      const cold = observe(['src/keep.ts']);
      expect(cold.contexts[0]).toContain('lib.es5.d.ts');
      // Some supported compilers parse the directive but leave hasNoDefaultLib false.
      const expected =
        programs === 'compiler'
          ? Number(
              ts.createSourceFile(
                'retire.ts',
                directive,
                ts.ScriptTarget.Latest,
              ).hasNoDefaultLib,
            )
          : programs;
      expect(incremental.cache.metrics.semanticPrograms).toBe(expected);
      expect(incremental.contexts).toEqual(cold.contexts);
      expect(validatedSnapshot(incremental.cache.snapshot())).toBeDefined();
      const restored = observe(['src/keep.ts'], incremental.cache);
      expectRestored(restored.cache);
      expect(restored.contexts).toEqual(cold.contexts);
    },
  );

  it('incrementally observes added and deleted governed roots without editing tsconfig and restores cleanly on the next run', () => {
    const f = fixture({
      'src/clean.ts': 'export const clean = 1;',
      'src/importer.ts':
        'import { helper } from "./helper"; export const used = helper;',
      'src/unused.ts': 'export const unused = 1;',
      'tsconfig.json': tsconfig({ include: ['src'] }),
    });
    const sortedFiles = (names: string[]) =>
      names.map((name) => f.file(name)).sort(compareCodeUnits);

    const runStep = (
      project: TypeScriptSemanticProject,
      previous?: NativeAnalysisCache,
    ) => {
      const { cache, contexts } = runClosure([project], previous, (context) => {
        const members = [...context.getContributionFileNames!()].sort(
          compareCodeUnits,
        );
        const [record] = context.getImportRecords(f.file('src/importer.ts'));
        const importerTarget = record
          ? context.getDependencyFact(record).resolution.target
              ?.resolvedFileName
          : undefined;
        return { members, importerTarget };
      });
      return { cache, ...contexts[0]! };
    };

    const run1 = runStep(
      f.semanticProject(['src/clean.ts', 'src/importer.ts', 'src/unused.ts']),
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
    const run2 = runStep(f.semanticProject(afterAddFiles), run1.cache);
    expectPartial(run2.cache, 2);
    expect(run2.importerTarget).toBe(f.file('src/helper.ts'));
    expect(run2.members).toEqual(sortedFiles(afterAddFiles));
    expect(validatedSnapshot(run2.cache.snapshot())).toBeDefined();

    // Delete unreferenced unused.ts without editing tsconfig.json.
    rmSync(f.file('src/unused.ts'));
    const afterDeleteFiles = [
      'src/clean.ts',
      'src/extra.ts',
      'src/helper.ts',
      'src/importer.ts',
    ];
    const afterDeleteProject = f.semanticProject(afterDeleteFiles);
    const run3 = runStep(afterDeleteProject, run2.cache);
    expect(run3.cache.metrics).toMatchObject({
      semanticPrograms: 0,
      partialContexts: 1,
      restoredImporters: 4,
    });
    expect(run3.importerTarget).toBe(f.file('src/helper.ts'));
    expect(run3.members).toEqual(sortedFiles(afterDeleteFiles));
    expect(validatedSnapshot(run3.cache.snapshot())).toBeDefined();

    // Subsequent unchanged run must restore with 0 Programs (proving deleted discovery receipts were pruned).
    const run4 = runStep(afterDeleteProject, run3.cache);
    expectRestored(run4.cache);
    expect(run4.importerTarget).toBe(f.file('src/helper.ts'));
  });

  it('preserves independent resolution dependencies and directory isolation across sibling files', async () => {
    const f = fixture({
      'dir1/a.ts': 'import "pkg"; import "./shared"; import "./missing";',
      'dir1/b.ts': 'import "pkg"; import "./shared"; import "./missing";',
      'dir1/shared.ts': 'export const one = 1;',
      'dir2/c.ts': 'import "./shared";',
      'dir2/shared.ts': 'export const two = 2;',
      'node_modules/pkg/package.json': { name: 'pkg', types: 'index.d.ts' },
      'node_modules/pkg/index.d.ts': 'export {};',
    });
    const names = [
      'dir1/a.ts',
      'dir1/b.ts',
      'dir1/shared.ts',
      'dir2/c.ts',
      'dir2/shared.ts',
    ];
    const project = f.project(names);
    const cold = collect(project);

    expect(cold.cache.metrics.resolverCalls).toBe(7);
    const targetFor = (
      result: ReturnType<typeof collect>,
      file: string,
      specifier: string,
    ) => {
      const index = result.records.findIndex(
        (record) =>
          record.filePath === f.file(file) && record.specifier === specifier,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      return result.facts[index]?.resolution.target?.resolvedFileName;
    };

    expect(targetFor(cold, 'dir1/a.ts', './shared')).toBe(
      f.file('dir1/shared.ts'),
    );
    expect(targetFor(cold, 'dir1/b.ts', './shared')).toBe(
      f.file('dir1/shared.ts'),
    );
    expect(targetFor(cold, 'dir2/c.ts', './shared')).toBe(
      f.file('dir2/shared.ts'),
    );
    expect(targetFor(cold, 'dir1/a.ts', 'pkg')).toBe(
      f.file('node_modules/pkg/index.d.ts'),
    );
    expect(targetFor(cold, 'dir1/b.ts', 'pkg')).toBe(
      f.file('node_modules/pkg/index.d.ts'),
    );
    expect(targetFor(cold, 'dir1/a.ts', './missing')).toBeUndefined();
    expect(targetFor(cold, 'dir1/b.ts', './missing')).toBeUndefined();

    const siblingQueries = Object.entries(cold.cache.queries)
      .filter(([, query]) => query.file === f.file('dir1/b.ts'))
      .map(([id, query]) => {
        expect(query.dependencies.length).toBeGreaterThan(0);
        return id;
      });
    expect(siblingQueries).toHaveLength(3);

    const siblingScope = new EpochInputs();
    const contextRecord = Object.values(cold.cache.contexts)[0]!;
    bindResolutionExecutionInputs(
      siblingScope,
      cold.cache,
      siblingQueries,
      contextRecord.environment.dependencies,
    );
    await siblingScope.assertStable();

    f.write('dir1/missing.ts', 'export const appeared = true;');
    await expect(siblingScope.assertStable()).rejects.toThrow();

    const warm = collect(f.project([...names, 'dir1/missing.ts']), cold.cache);
    expect(targetFor(warm, 'dir1/a.ts', './missing')).toBe(
      f.file('dir1/missing.ts'),
    );
    expect(targetFor(warm, 'dir1/b.ts', './missing')).toBe(
      f.file('dir1/missing.ts'),
    );
    expect(targetFor(warm, 'dir2/c.ts', './shared')).toBe(
      f.file('dir2/shared.ts'),
    );
    expect(validatedSnapshot(warm.cache.snapshot())).toBeDefined();

    const restored = collect(
      f.project([...names, 'dir1/missing.ts']),
      warm.cache,
    );
    expect(restored.cache.metrics.semanticPrograms).toBe(0);
    expect(restored.targets).toEqual(warm.targets);
  });
});
