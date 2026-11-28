import { configFileStamp } from '#utils/config-file-stamp';
import { createHash } from 'node:crypto';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { AnalysisInputs } from '../core/analysis-cache/inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { cloneAnalysisSnapshot } from '../core/analysis-cache/snapshot-receipts';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import { collectSourceConfigCoverage } from '../core/build-graph/source-config-coverage';
import { createImportAnalysisContext } from '../core/import-analysis/runner';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { collectProjectDependencies } from '../core/project-dependencies/provider';
import { createTypeScriptDependencyContext } from '../core/typescript-semantic';
import type { TypeScriptSemanticProject } from '../core/typescript-semantic/contracts';
import type { NativeDependencyFact } from '../core/typescript-semantic/dependency-fact';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { nativeCollectionStatus } from '../domain/analysis/native-collection';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import { createFixturePathResolver } from './helpers/path';

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-analysis-cache-'));
  const root = realpathSync.native(temporary);
  fixtures.push(root);
  const file = createFixturePathResolver(root);
  let revision = Date.now();
  const write = (name: string, text: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), text);
    revision += 1000;
    utimesSync(file(name), revision / 1000, revision / 1000);
  };
  write('tsconfig.json', '{}');
  return { file, write };
}

function analyze(
  project: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const snapshot =
    previous === undefined
      ? undefined
      : parseAnalysisSnapshot(diskSnapshot(previous), 'fixture');
  if (previous !== undefined) expect(snapshot).toBeDefined();
  const cache = new NativeAnalysisCache('fixture', snapshot, 'fixture-config');
  const bounded = withCoverage(project);
  const context =
    cache.restoreContext(bounded) ??
    createTypeScriptDependencyContext(bounded, { analysisCache: cache });
  const facts = project.fileNames.flatMap((file) =>
    context
      .getImportRecords(file)
      .map((record) => ({ record, fact: context.getDependencyFact(record) })),
  );
  const members = context.getContributionFileNames!();
  const evidence = context.nativeEvidence!;
  expect(evidence.failures).toEqual([]);
  if ('dispose' in context && typeof context.dispose === 'function')
    context.dispose();
  return { cache, facts, members, evidence };
}

// This fixture's selected U contains its actual source config. Members come
// from TypeScript config parsing, independently of the tested consumer roots.
function withCoverage(
  input: TypeScriptSemanticProject,
): TypeScriptSemanticProject {
  const coverage = collectSourceConfigCoverage({
    universe: {
      id: 'fixture',
      revision: 'fixture',
      scopeFingerprint: 'fixture',
      inputVersion: 'fixture',
      selectionEvidenceId: 'fixture-selected-config',
      sourceConfigIds: [input.configPath],
      discovery: 'closed',
    },
    parse: (config) =>
      ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (error) => {
            throw new Error(String(error.messageText));
          },
        },
      ),
  });
  return {
    ...input,
    admissionMode: 'coverage-bounded',
    workspaceSourceBoundary: createWorkspaceSourceBoundary(
      input.fileNames,
      undefined,
      coverage,
    ),
  };
}

// Compare meaning across independently collected contexts. Exact identities
// are asserted separately for restore, phase changes and source invalidation.
function factMeaning(fact: NativeDependencyFact) {
  const evidence = fact.nativeEvidence!;
  const obligation = evidence.obligation;
  const { identity: _identity, ...resolution } = fact.resolution;
  return {
    resolution,
    admission: fact.admission,
    redirect: fact.redirect,
    referenceRequirement: fact.referenceRequirement,
    coverage: evidence.coverage,
    inputs: evidence.origin.context.inputs,
    authority: evidence.origin.context.authority,
    obligation:
      obligation === null
        ? null
        : {
            target: obligation.targetConfigId,
            existence: obligation.existence.state,
            rule:
              obligation.existence.state === 'unknown'
                ? obligation.existence.gapIds.map((id) =>
                    id === evidence.requestId ? 'request' : id,
                  )
                : obligation.existence.proof.ruleOrObservation,
            structure: obligation.structure.state,
            artifact: obligation.artifact.state,
          },
  };
}

function project(
  configPath: string,
  fileNames: string[],
): TypeScriptSemanticProject {
  return {
    analysisBinding: { phase: 'locked', checker: 'tsc' },
    configPath,
    fileNames,
    options: {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
    },
    workspaceSourceBoundary: createWorkspaceSourceBoundary(fileNames),
  };
}

function expectCold(
  result: ReturnType<typeof analyze>,
  input: TypeScriptSemanticProject,
) {
  const cold = analyze(input);
  expect(
    result.facts.map(({ record, fact }) => ({
      record,
      fact: factMeaning(fact),
    })),
  ).toEqual(
    cold.facts.map(({ record, fact }) => ({ record, fact: factMeaning(fact) })),
  );
  expect(result.members).toEqual(cold.members);
}

describe('persistent native analysis facts', () => {
  it('counts resolver calls and both query reuse origins after omitting query detail', () => {
    const { file, write } = fixture();
    write('source.ts', 'import "./value.js";');
    write('value.ts', 'export {};');
    const input = project(file('tsconfig.json'), [file('source.ts')]);
    let resolverCalls = 0;
    const query = {
      contextId: 'resolution-profile-fixture',
      file: file('source.ts'),
      identity: ['module', './value.js'],
      retain: true,
      host: ts.sys,
      resolve: (host: ts.ModuleResolutionHost) => {
        resolverCalls++;
        return ts.resolveModuleName(
          './value.js',
          file('source.ts'),
          input.options,
          host,
        );
      },
    };
    const seed = new NativeAnalysisCache(
      'fixture',
      undefined,
      'fixture-config',
    );
    const observer = new AnalysisObserver('limina check', performance.now());
    const repeats = 750;
    runWithProfile(observer, () => {
      const cold = seed.query(query);
      expect(cold.resolvedModule?.resolvedFileName).toBe(file('value.ts'));
      for (let index = 0; index < repeats; index++) seed.query(query);
      const previous = parseAnalysisSnapshot(diskSnapshot(seed), 'fixture');
      expect(previous).toBeDefined();
      const restored = new NativeAnalysisCache('fixture', previous, {
        configVersion: 'fixture-config',
        previousOrigin: 'prior-disk',
      });
      expect(restored.query(query)).toEqual(cold);
      expect(restored.query(query)).toEqual(cold);
    });
    observer.stop(true);
    const { coverage, decisions, metrics } = observer.snapshot();
    expect(resolverCalls).toBe(1);
    expect(coverage.omittedByKind['native-resolution']).toBeGreaterThan(0);
    expect(decisions.some((decision) => decision.origin === 'prior-disk')).toBe(
      false,
    );
    for (const [key, value] of [
      ['cache.native-resolution.resolve', 1],
      ['cache.native-resolution.prior-admission.calls', 1],
      ['cache.native-resolution.adoption.adopted', repeats + 2],
      [
        'cache.native-resolution.adoption.adopted.invocation-memory',
        repeats + 1,
      ],
      ['cache.native-resolution.adoption.adopted.prior-disk', 1],
    ])
      expect(metrics).toContainEqual({
        key,
        value,
        scope: ['invocation'],
        kind: 'counter',
        unit: 'calls',
      });
    for (const key of [
      'cache.native-resolution.resolve-elapsed-sum',
      'cache.native-resolution.prior-admission.elapsed-sum',
    ])
      expect(metrics).toContainEqual({
        key,
        value: expect.any(Number),
        scope: ['invocation'],
        kind: 'counter',
        unit: 'us',
      });
  });

  it('links a Native context memory hit to its disk adoption only within the same profile', () => {
    const { file, write } = fixture();
    write('a.ts', 'export const a = 1;');
    const input = project(file('tsconfig.json'), [file('a.ts')]);
    const snapshot = parseAnalysisSnapshot(
      diskSnapshot(analyze(input).cache),
      'fixture',
    )!;
    const fromSnapshot = () =>
      new NativeAnalysisCache('fixture', snapshot, {
        configVersion: 'fixture-config',
        previousOrigin: 'prior-disk',
      });
    const cache = fromSnapshot();
    const bounded = withCoverage(input);
    const first = new AnalysisObserver('limina check', performance.now());
    runWithProfile(first, () => {
      const restored = cache.restoreContext(bounded);
      expect(restored).toBeDefined();
      expect(cache.restoreContext(bounded)).toBe(restored);
    });
    first.stop(true);
    const native = first
      .snapshot()
      .decisions.filter(({ layer }) => layer === 'native-context');
    const disk = native.find(
      (fact) => fact.outcome === 'adopted' && fact.origin === 'prior-disk',
    );
    expect(disk).toBeDefined();
    expect(native.findLast(({ stage }) => stage === 'lookup')?.basis).toEqual([
      disk!.id,
    ]);

    const second = new AnalysisObserver('limina check', performance.now());
    runWithProfile(second, () => {
      expect(fromSnapshot().restoreContext(bounded)).toBeDefined();
      expect(cache.restoreContext(bounded)).toBeDefined();
    });
    second.stop(true);
    const next = second
      .snapshot()
      .decisions.filter(({ layer }) => layer === 'native-context');
    const otherDisk = next.find(
      (fact) => fact.outcome === 'adopted' && fact.origin === 'prior-disk',
    );
    expect(otherDisk?.id).toBe(disk!.id);
    expect(next.findLast(({ stage }) => stage === 'adoption')).toMatchObject({
      outcome: 'adopted',
      origin: 'invocation-memory',
    });
    const nextLookup = next.findLast(({ stage }) => stage === 'lookup');
    expect(nextLookup).toBeDefined();
    expect(nextLookup?.basis).toBeUndefined();
  });

  it('reassembles runtime observations through missing, present and missing while native facts hit', () => {
    const { file, write } = fixture();
    write('a.ts', "import './theme.css'; export {};");
    const context = {
      analysisChecker: 'tsc',
      compilerOptions: {
        noLib: true,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      configPath: file('tsconfig.json'),
      fileNames: [file('a.ts')],
      extensions: [],
      generation: 0,
      packageRootByFileName: new Map([[file('a.ts'), file()]]),
      packageRootDir: file(),
      references: [],
      resolverConfigPath: file('tsconfig.json'),
      semanticAuthority: {
        family: 'typescript' as const,
        kind: 'locked' as const,
        source: 'explicit' as const,
      },
      workspaceSourceBoundary: createWorkspaceSourceBoundary([file('a.ts')]),
    };
    const collect = (cache: NativeAnalysisCache) =>
      collectProjectDependencies({
        context,
        caches: createProjectDependencyCaches(cache),
        importAnalysis: createImportAnalysisContext(),
      });
    let cache = new NativeAnalysisCache('fixture', undefined, 'fixture-config');
    let result = collect(cache);
    expect(result.observations[0]?.evidence.runtime?.runtime.kind).toBe(
      'missing',
    );
    for (const isPresent of [true, false]) {
      if (isPresent) write('theme.css', '.theme {}');
      else rmSync(file('theme.css'));
      cache = new NativeAnalysisCache(
        'fixture',
        parseAnalysisSnapshot(diskSnapshot(cache), 'fixture'),
        'fixture-config',
      );
      result = collect(cache);
      const cold = collect(
        new NativeAnalysisCache('fixture', undefined, 'fixture-config'),
      );
      expect(result.observations.map((item) => item.evidence.runtime)).toEqual(
        cold.observations.map((item) => item.evidence.runtime),
      );
      expect(
        result.dependencies.map((item) => factMeaning(item.nativeFact!)),
      ).toEqual(cold.dependencies.map((item) => factMeaning(item.nativeFact!)));
      expect(result.observations[0]?.evidence.runtime?.runtime.kind).toBe(
        isPresent ? 'file' : 'missing',
      );
      expect(cache.metrics.factQueries).toBe(0);
    }
  });

  it('keeps same specifiers isolated by containing file and native checker phase', () => {
    const { file, write } = fixture();
    for (const directory of ['one', 'two']) {
      write(`${directory}/a.ts`, "import { x } from './value'; export { x };");
      write(`${directory}/value.ts`, 'export const x = 1;');
    }
    const input = project(
      file('tsconfig.json'),
      ['one/a.ts', 'two/a.ts'].map((name) => file(name)),
    );
    const first = analyze(input);
    expect(
      first.facts.map(({ fact }) => fact.resolution.target?.resolvedFileName),
    ).toEqual([file('one/value.ts'), file('two/value.ts')]);
    const pending = analyze(
      { ...input, analysisBinding: { phase: 'pending', checker: 'tsc' } },
      first.cache,
    );
    expect(pending.cache.metrics.factHits).toBe(0);
    const tsgo = analyze(
      { ...input, analysisBinding: { phase: 'locked', checker: 'tsgo' } },
      first.cache,
    );
    expect(tsgo.cache.metrics.factHits).toBe(0);
  });

  it('confirms touch with a hash without propagating a content change', () => {
    const { file, write } = fixture();
    const text = "import { x } from './value'; export { x };";
    write('a.ts', text);
    write('value.ts', 'export const x = 1;');
    const input = project(file('tsconfig.json'), [file('a.ts')]);
    const first = analyze(input);
    write('a.ts', text);
    const next = analyze(input, first.cache);
    expect(next.cache.metrics.hashes).toBeGreaterThan(0);
    expect(next.cache.metrics.factQueries).toBe(0);
    expect(next.cache.invalidation.resolutionDirty.size).toBe(0);
    expect(next.cache.invalidation.semanticDirty.size).toBe(0);
    expect(next.cache.invalidation.syntaxDirty.size).toBe(0);
    expectCold(next, input);
  });

  it('blocks native reuse when query coverage is unknown', () => {
    const { file, write } = fixture();
    write('a.ts', "import './missing'; export {};");
    const input = project(file('tsconfig.json'), [file('a.ts')]);
    const first = analyze(input);
    for (const importer of Object.values(first.cache.importers))
      importer.coverage = 'unknown';
    const next = analyze(input, first.cache);
    expect(next.cache.metrics.semanticPrograms).toBe(1);
    expectCold(next, input);
  });

  it('rejects a late observed version after a consumer used the old input', () => {
    const { file, write } = fixture();
    write('a.ts', 'export {};');
    const cache = new NativeAnalysisCache(
      'fixture',
      undefined,
      'fixture-config',
    );
    const dependency = cache.inputs.observe(file('a.ts'), 'content');
    cache.inputs.consume([dependency]);
    write('a.ts', 'export const next = 1;');
    expect(() =>
      cache.inputs.observeContent({
        path: file('a.ts'),
        bytes: fs.readFileSync(file('a.ts')),
        beforeMtime: statSync(file('a.ts')).mtimeMs,
      }),
    ).toThrow(AnalysisInputDriftError);
    expect(dependency.expectedVersion).toBe(
      cache.inputs.records[dependency.inputId].version,
    );
  });

  it('restores a context and reacquires facts through change, undo and change again', () => {
    const { file, write } = fixture();
    write('a.ts', "import { x } from './value'; export const a = x;");
    write('b.ts', "import { x } from './value'; export const b = x;");
    write('value.ts', 'export const x = 1;');
    const input = project(
      file('tsconfig.json'),
      ['a.ts', 'b.ts', 'value.ts'].map((name) => file(name)),
    );
    let result = analyze(input);
    result = analyze(input, result.cache);
    expect(result.cache.metrics.factQueries).toBe(0);
    expect(result.cache.metrics.resolverCalls).toBe(0);
    for (const value of [2, 1, 3]) {
      write(
        'b.ts',
        `import { x } from './value'; export const b = x + ${value};`,
      );
      result = analyze(input, result.cache);
      expectCold(result, input);
      expect(result.cache.metrics.restoredContexts ?? 0).toBe(0);
      expect(result.cache.metrics.semanticPrograms).toBe(1);
    }
  });

  it('detects old-mtime failed candidates and replaces their observations across deletion', () => {
    const { file, write } = fixture();
    write('a.ts', "import { x } from './foo'; export { x };");
    write('foo/index.ts', 'export const x = 1;');
    const input = project(
      file('tsconfig.json'),
      ['a.ts', 'foo/index.ts'].map((name) => file(name)),
    );
    let result = analyze(input);
    write('foo.ts', 'export const x = 2;');
    utimesSync(file('foo.ts'), 1, 1);
    result = analyze(input, result.cache);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    expect(result.cache.metrics.restoredContexts ?? 0).toBe(0);
    expectCold(result, input);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('foo.ts'),
    );
    rmSync(file('foo.ts'));
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('foo/index.ts'),
    );
  });

  it('withdraws and restores incoming requests without loading a foreign ambient declaration', () => {
    const { file, write } = fixture();
    write('a.ts', '/// <reference path="./ambient.d.ts" />\nexport {};');
    write('b.ts', "import { x } from 'ambient-only'; export { x };");
    write(
      'ambient.d.ts',
      "declare module 'ambient-only' { export const x: number; }",
    );
    const input = project(
      file('tsconfig.json'),
      ['a.ts', 'b.ts'].map((name) => file(name)),
    );
    let result = analyze(input);
    expect(result.members).not.toContain(file('ambient.d.ts'));
    expect(
      result.evidence.requests.some(
        (request) => request.specifier === './ambient.d.ts',
      ),
    ).toBe(true);
    expect(
      result.facts.find(({ record }) => record.filePath === file('b.ts'))!.fact
        .resolution.target,
    ).toBeNull();
    write('a.ts', 'export {};');
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.members).not.toContain(file('ambient.d.ts'));
    expect(result.facts[0]!.fact.resolution.target).toBeNull();
    write('a.ts', '/// <reference path="./ambient.d.ts" />\nexport {};');
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.members).not.toContain(file('ambient.d.ts'));
    expect(
      result.evidence.requests.some(
        (request) => request.specifier === './ambient.d.ts',
      ),
    ).toBe(true);
    expect(
      result.facts.find(({ record }) => record.filePath === file('b.ts'))!.fact
        .resolution.target,
    ).toBeNull();
  });
});

describe('manifest and Program environment transitions', () => {
  it('reacquires exports consumers, including an earlier blocked request', () => {
    const { file, write } = fixture();
    write('a.ts', "import {x} from 'pkg/feature'; export {x};");
    write('b.ts', "import {y} from './local'; export {y};");
    write('local.ts', 'export const y = 1;');
    write('node_modules/pkg/value.d.ts', 'export declare const x: number;');
    const input = project(file('tsconfig.json'), [file('a.ts'), file('b.ts')]);
    const manifest = (exports: unknown) =>
      JSON.stringify({ name: 'pkg', exports });
    write(
      'node_modules/pkg/package.json',
      manifest({ './other': './value.d.ts' }),
    );
    let result = analyze(input);
    for (const exports of [
      { './feature': './value.d.ts' },
      { './feature': null },
      { './feature': './value.d.ts' },
    ]) {
      write('node_modules/pkg/package.json', manifest(exports));
      result = analyze(input, result.cache);
      expectCold(result, input);
      expect(result.cache.metrics.semanticPrograms).toBe(1);
      expect(result.cache.metrics.restoredContexts ?? 0).toBe(0);
    }
    write(
      'node_modules/pkg/package.json',
      JSON.stringify({
        name: 'pkg',
        type: 'module',
        exports: { './feature': './value.d.ts' },
      }),
    );
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.factHits).toBe(0);
  });

  it('distinguishes absent, null and condition order while ignoring formatting', () => {
    const { file, write } = fixture();
    write('a.ts', "import {x} from 'pkg'; export {x};");
    write('node_modules/pkg/one.d.ts', 'export declare const x: number;');
    write('node_modules/pkg/two.d.ts', 'export declare const x: string;');
    const input = project(file('tsconfig.json'), [file('a.ts')]);
    write(
      'node_modules/pkg/package.json',
      '{"exports":{"import":"./one.d.ts","default":"./two.d.ts"}}',
    );
    let result = analyze(input);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('node_modules/pkg/one.d.ts'),
    );
    write(
      'node_modules/pkg/package.json',
      '{ "exports": { "import": "./one.d.ts", "default": "./two.d.ts" } }',
    );
    result = analyze(input, result.cache);
    expect(result.cache.metrics.factQueries).toBe(0);
    write(
      'node_modules/pkg/package.json',
      '{"exports":{"default":"./two.d.ts","import":"./one.d.ts"}}',
    );
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('node_modules/pkg/two.d.ts'),
    );
    for (const manifest of [
      '{}',
      '{"exports":null}',
      '{"exports":"./one.d.ts"}',
    ]) {
      write('node_modules/pkg/package.json', manifest);
      result = analyze(input, result.cache);
      expectCold(result, input);
      expect(result.cache.metrics.factHits).toBe(0);
    }
  });

  it('retains alternative incoming paths without entering a foreign declaration cycle', () => {
    const { file, write } = fixture();
    const reference = '/// <reference path="./env.d.ts" />\nexport {};';
    write('a.ts', reference);
    write('b.ts', reference);
    write('use.ts', "import {x} from 'environment'; export {x};");
    write(
      'env.d.ts',
      '/// <reference path="./cycle.d.ts" />\ndeclare module "environment" { export const x: number; }',
    );
    write('cycle.d.ts', '/// <reference path="./env.d.ts" />\n');
    const input = project(file('tsconfig.json'), [
      file('a.ts'),
      file('b.ts'),
      file('use.ts'),
    ]);
    let result = analyze(input);
    for (const [source, text, present] of [
      ['a.ts', 'export {};', true],
      ['b.ts', 'export {};', false],
      ['a.ts', reference, true],
    ] as const) {
      write(source, text);
      result = analyze(input, result.cache);
      expectCold(result, input);
      expect(result.members).not.toContain(file('env.d.ts'));
      expect(
        result.evidence.requests.some(
          (request) => request.specifier === './env.d.ts',
        ),
      ).toBe(present);
      expect(result.members).not.toContain(file('cycle.d.ts'));
    }
  });

  it('reacquires the new root context without changing existing dependency meaning', () => {
    const { file, write } = fixture();
    write('a.ts', "import {x} from './value'; export {x};");
    write('value.ts', 'export const x = 1;');
    const input = project(file('tsconfig.json'), [
      file('a.ts'),
      file('value.ts'),
    ]);
    const first = analyze(input);
    write('new.ts', 'export const unrelated = 1;');
    const nextInput = project(file('tsconfig.json'), [
      ...input.fileNames,
      file('new.ts'),
    ]);
    const next = analyze(nextInput, first.cache);
    expectCold(next, nextInput);
    expect(next.cache.metrics.factQueries).toBe(0);
  });
});

function diskSnapshot(cache: NativeAnalysisCache): unknown {
  const encoded = JSON.stringify(cache.snapshot());
  return JSON.parse(encoded);
}

it.each(['types', 'jsx', 'import-mode', 'reference-types'] as const)(
  'reuses and invalidates native %s observations',
  (channel) => {
    const { file, write } = fixture();
    write(
      'package.json',
      '{"name":"native-cache-fixture","private":true,"packageManager":"npm@11.6.1","devDependencies":{"@types/environment":"1.0.0"}}',
    );
    write(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { devDependencies: { '@types/environment': '1.0.0' } },
          'node_modules/@types/environment': { version: '1.0.0' },
        },
      }),
    );
    write(
      'node_modules/@types/environment/package.json',
      '{"name":"@types/environment","version":"1.0.0","types":"index.d.ts"}',
    );
    write(
      'node_modules/@types/environment/index.d.ts',
      'declare module "configured-env" {export const x:number;}',
    );
    write(
      'runtime/jsx-runtime.ts',
      'export namespace JSX {export interface IntrinsicElements {div:{}}}',
    );
    write('dep.ts', 'export const x = 1;');
    const source = channel === 'jsx' ? 'a.tsx' : 'a.ts';
    const contents = {
      types: 'import {x} from "configured-env"; export {x};',
      jsx: 'export const element = <div/>;',
      'import-mode':
        'import type {x} from "./dep" with { "resolution-mode":"import" }; export type X = typeof x;',
      'reference-types':
        '/// <reference types="environment" />\nimport {x} from "configured-env"; export {x};',
    };
    write(source, contents[channel]);
    const input = project(file('tsconfig.json'), [file(source)]);
    input.options = {
      ...input.options,
      types: channel === 'types' ? ['environment'] : [],
      jsx: ts.JsxEmit.ReactJSX,
      jsxImportSource: './runtime',
    };
    let result = analyze(input);
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.factQueries).toBe(0);
    expect(result.cache.metrics.restoredContexts).toBe(1);
    expect(result.cache.metrics.semanticPrograms).toBe(0);
    write(source, `${contents[channel]}\nexport const changed = 1;`);
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  },
);

it('restores duplicate occurrences and removes a deleted occurrence', () => {
  const { file, write } = fixture();
  write('a.ts', 'import "./value"; import "./value"; export {};');
  write('value.ts', 'export {};');
  const input = project(file('tsconfig.json'), [file('a.ts')]);
  const first = analyze(input);
  expect(first.facts).toHaveLength(2);
  const queryCount = Object.keys(first.cache.queries).length;
  const next = analyze(input, first.cache);
  expectCold(next, input);
  expect(next.cache.metrics.restoredContexts).toBe(1);
  expect(next.evidence).toEqual(first.evidence);
  expect(Object.keys(next.cache.queries)).toHaveLength(queryCount);
  write('a.ts', 'import "./value"; export {};');
  const removed = analyze(input, next.cache);
  expectCold(removed, input);
  expect(removed.facts).toHaveLength(1);
});

it('invalidates redirected declaration providers through removal and restoration', () => {
  const { file, write } = fixture();
  write('a.ts', 'import {x} from "./dep/src/value"; export {x};');
  write('dep/src/value.ts', 'export const x=1;');
  write(
    'dep/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        rootDir: 'src',
        outDir: 'lib',
      },
      files: ['src/value.ts'],
    }),
  );
  write('dep/lib/value.d.ts', 'export declare const x:number;');
  const input = {
    ...project(file('tsconfig.json'), [file('a.ts')]),
    projectReferences: [{ path: file('dep/tsconfig.json') }],
  };
  let result = analyze(input);
  expect(result.facts[0]!.fact.redirect).toMatchObject({
    originalTarget: file('dep/src/value.ts'),
    declarationTarget: file('dep/lib/value.d.ts'),
    availability: 'present',
  });
  result = analyze(input, result.cache);
  expect(result.cache.metrics.factQueries).toBe(0);
  for (const isPresent of [false, true, false]) {
    if (isPresent)
      write('dep/lib/value.d.ts', 'export declare const x:number;');
    else rmSync(file('dep/lib/value.d.ts'));
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.facts[0]!.fact.redirect?.availability).toBe(
      isPresent ? 'present' : 'missing',
    );
    expect(result.facts[0]!.fact.referenceRequirement).toBeNull();
  }
});

it('tracks imports aliases, self-name exports and direct JSON consumers separately', () => {
  const { file, write } = fixture();
  write('a.ts', 'import {x} from "#alias"; export {x};');
  write('b.ts', 'import {x} from "self/feature"; export {x};');
  write('json.ts', 'import manifest from "./package.json"; export {manifest};');
  write('one.ts', 'export const x=1;');
  write('two.ts', 'export const x=2;');
  write(
    'node_modules/pkg/package.json',
    '{"name":"pkg","exports":"./index.d.ts"}',
  );
  write('node_modules/pkg/index.d.ts', 'export declare const x:number;');
  const input = project(
    file('tsconfig.json'),
    ['a.ts', 'b.ts', 'json.ts'].map((name) => file(name)),
  );
  input.options.resolveJsonModule = true;
  const manifest = (target: string) =>
    JSON.stringify({
      name: 'self',
      imports: { '#alias': target },
      exports: { './feature': './one.ts' },
    });
  write('package.json', manifest('./one.ts'));
  let result = analyze(input);
  for (const target of ['./two.ts', 'pkg', './missing.ts', './one.ts']) {
    write('package.json', manifest(target));
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  }
});

it('rejects context restoration when the completeness proof is absent', () => {
  const { file, write } = fixture();
  write('a.ts', 'import "pkg"; export {};');
  write('b.ts', 'import "./local"; export {};');
  write('local.ts', 'export {};');
  write('node_modules/pkg/package.json', '{"exports":"./one.d.ts"}');
  write('node_modules/pkg/one.d.ts', 'export {};');
  write('node_modules/pkg/two.d.ts', 'export {};');
  const input = project(file('tsconfig.json'), [file('a.ts'), file('b.ts')]);
  const first = analyze(input);
  Object.values(first.cache.contexts)[0]!.complete = false;
  write('node_modules/pkg/package.json', '{"exports":"./two.d.ts"}');
  const next = analyze(input, first.cache);
  expectCold(next, input);
  expect(next.cache.metrics.factHits).toBe(0);
});

it('compares augmentation membership and environment order before reusing facts', () => {
  const { file, write } = fixture();
  write('a.ts', 'import {x} from "./value"; export {x};');
  write('value.ts', 'export const x=1;');
  write(
    'one.d.ts',
    'export {}; declare global { interface Window {one:number;} }',
  );
  write('two.d.ts', 'export as namespace Shared; export const shared:number;');
  const references = (names: string[]) =>
    `${names
      .map((name) => `/// <reference path="./${name}" />`)
      .join('\n')}\nexport {};`;
  write('loader.ts', references(['one.d.ts', 'two.d.ts']));
  let input = project(file('tsconfig.json'), [
    file('a.ts'),
    file('loader.ts'),
    file('one.d.ts'),
    file('two.d.ts'),
  ]);
  let result = analyze(input);
  for (const names of [
    ['two.d.ts', 'one.d.ts'],
    ['two.d.ts'],
    ['one.d.ts', 'two.d.ts'],
  ]) {
    write('loader.ts', references(names));
    input = project(
      file('tsconfig.json'),
      ['a.ts', 'loader.ts', ...names].map((name) => file(name)),
    );
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.factHits).toBe(0);
    expect(result.members.filter((name) => name.endsWith('.d.ts'))).toEqual(
      names.map((name) => file(name)),
    );
  }
});

it('uses the same physical Native roots with or without the cache and honors staged roots', () => {
  const { file, write } = fixture();
  write('main.ts', 'import "./physical.js";');
  write('physical.ts', 'export {};');
  write('staged.ts', 'export {};');
  const source = file('main.ts');
  const input = withCoverage(
    project(file('tsconfig.json'), [
      source,
      file('physical.ts'),
      file('staged.ts'),
    ]),
  );
  const readFile = ts.sys.readFile;
  const reader = vi
    .spyOn(ts.sys, 'readFile')
    .mockImplementation((path) =>
      path === source ? 'import "./other-view.js";' : readFile(path),
    );
  const target = (
    project: TypeScriptSemanticProject,
    analysisCache?: NativeAnalysisCache,
  ) => {
    const context = createTypeScriptDependencyContext(project, {
      analysisCache,
    });
    try {
      expect(context.nativeEvidence?.failures).toEqual([]);
      const records = context.getImportRecords(source);
      expect(records).toHaveLength(1);
      return context.getDependencyFact(records[0]!).resolution.target
        ?.resolvedFileName;
    } finally {
      context.dispose();
    }
  };
  try {
    expect(target(input)).toBe(file('physical.ts'));
    const cache = new NativeAnalysisCache('fixture');
    expect(target(input, cache)).toBe(file('physical.ts'));
    expect(
      target({
        ...input,
        virtualFiles: new Map([[source, 'import "./staged.js";']]),
      }),
    ).toBe(file('staged.ts'));
  } finally {
    reader.mockRestore();
  }
});

it('replays a native source without opening untouched text and checks edits before publication', async () => {
  const { file, write } = fixture();
  write('a.ts', 'export const a = 1;');
  const source = file('a.ts');
  const input = project(file('tsconfig.json'), [source]);
  const bounded = withCoverage(input);
  const cold = analyze(input);
  const snapshot = parseAnalysisSnapshot(diskSnapshot(cold.cache), 'fixture')!;
  snapshot.header.baselineTime = statSync(source).mtimeMs;
  const read = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  const reads = () => read.mock.calls.filter(([p]) => p === source).length;
  try {
    const restore = async () => {
      const cache = new NativeAnalysisCache(
        'fixture',
        snapshot,
        'fixture-config',
      );
      expect(cache.restoreContext(bounded)).toBeDefined();
      await cache.epoch.assertStable();
      return cache;
    };
    const untouched = await restore();
    const untouchedReads = reads();
    if (configFileStamp(source) === undefined)
      expect(untouchedReads).toBeGreaterThan(0);
    else expect(untouchedReads).toBe(0);
    const record = untouched.epoch
      .snapshot()!
      .find(
        (item) =>
          item.path === source && item.descriptor.kind === 'typescript-content',
      )!;
    expect(
      untouched.epoch.validateSynchronous([
        { ...record, version: 'unrelated' },
      ]),
    ).toBe(false);
    expect(
      await untouched.epoch.validate([{ ...record, binding: 'unrelated' }]),
    ).toBe(false);
    expect(untouched.metrics.contentHashes).toBe(0);
    write('a.ts', 'export const a = 1;');
    const beforeTouch = reads();
    const touched = await restore();
    if (configFileStamp(source) === undefined)
      expect(reads() - beforeTouch).toBeGreaterThan(1);
    else expect(reads() - beforeTouch).toBe(1);
    expect(touched.metrics.contentHashes).toBe(1);
    write('a.ts', 'export const a = 2;');
    await expect(touched.epoch.assertStable()).rejects.toThrow(
      /changed|drift/u,
    );
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
});

it('uses one published cutoff for the same file in source and resolution roles', () => {
  const { file, write } = fixture();
  write('package.json', '{"type":"module"}');
  const path = file('package.json');
  const cold = new NativeAnalysisCache('fixture');
  const content = cold.inputs.observe(path, 'content');
  const affecting = cold.inputs.observe(path, 'affecting-mtime');
  const cutoff = statSync(path).mtimeMs;
  const published = { baselineTime: cutoff, generation: 'first' };
  const warm = new AnalysisInputs(
    cold.inputs.records,
    { ...cold.metrics },
    published,
  );
  expect(warm.valid(content)).toBe(true);
  expect(warm.valid(affecting)).toBe(true);
  expect(warm.metrics.contentHashes).toBe(cold.metrics.contentHashes);
  utimesSync(path, (cutoff + 2000) / 1000, (cutoff + 2000) / 1000);
  const touched = new AnalysisInputs(
    cold.inputs.records,
    { ...cold.metrics },
    published,
  );
  expect(touched.valid(content)).toBe(true);
  expect(touched.valid(affecting)).toBe(false);
  expect(touched.metrics.contentHashes).toBe(cold.metrics.contentHashes + 1);
  expect(touched.needsCheckpoint).toBe(true);
  expect(content.expectedVersion).toBe(
    createHash('sha256').update(fs.readFileSync(path)).digest('hex'),
  );
});

it.each(['content', 'bytes'] as const)(
  'reobserves changed %s when its timestamp moves backwards',
  (kind) => {
    const f = fixture();
    f.write('input.ts', 'export const value = 1;');
    const first = new NativeAnalysisCache('fixture');
    const before = first.inputs.observe(f.file('input.ts'), kind);
    const mtime = statSync(f.file('input.ts')).mtimeMs;
    f.write('input.ts', 'export const value = 2;');
    utimesSync(
      f.file('input.ts'),
      (mtime - 60_000) / 1000,
      (mtime - 60_000) / 1000,
    );
    const current = new AnalysisInputs(first.inputs.records, {
      ...first.metrics,
    });
    expect(current.observe(f.file('input.ts'), kind).expectedVersion).not.toBe(
      before.expectedVersion,
    );
    expect(current.metrics.reads).toBeGreaterThan(first.metrics.reads);
  },
);

it.each(['a.ts', 'virtual.json'])(
  'does not persist facts for virtual input %s',
  (virtual) => {
    const { file, write } = fixture();
    write('a.ts', 'import "./value"; export {};');
    write('value.ts', 'export {};');
    const input = {
      ...project(file('tsconfig.json'), [file('a.ts')]),
      virtualFiles: new Map([[file(virtual), 'import "./value"; export {};']]),
    };
    const result = analyze(input);
    expect(result.cache.metrics.fallbacks).toBeGreaterThan(0);
    expect(Object.keys(result.cache.importers)).toHaveLength(0);
    const next = analyze(input, result.cache);
    expectCold(next, input);
    expect(next.cache.metrics.factHits).toBe(0);
  },
);

it('keeps the last published generation when Native cannot observe a declared root', async () => {
  const f = fixture();
  f.write('tsconfig.json', '{"files":["input.ts"]}');
  f.write('input.ts', 'export const input = 1;');
  const input = withCoverage(
    project(f.file('tsconfig.json'), [f.file('input.ts')]),
  );
  const options = {
    namespace: createLiminaArtifactNamespace({
      rootDir: f.file(),
      generation: 0,
    }),
    configPath: f.file('limina.config.mts'),
    identity: 'fixture',
    configVersion: 'fixture-config',
  };
  const force = async () => {
    const store = new AnalysisCacheStore(options);
    store.read({ restore: false });
    const cache = new NativeAnalysisCache(
      'fixture',
      undefined,
      'fixture-config',
    );
    const context = cache.epoch.run(() =>
      createTypeScriptDependencyContext(input, { analysisCache: cache }),
    );
    const status = nativeCollectionStatus(context.nativeEvidence!);
    context.dispose();
    await store.publish(cache, () => cache.epoch.assertStable());
    return { status, index: readFileSync(store.path), path: store.path };
  };

  const completed = await force();
  expect(completed.status).toMatchObject({
    execution: 'completed',
    traversal: 'complete-within-boundary',
  });
  expect(
    Object.values(readStoredAnalysisSnapshot(completed.path).contexts),
  ).toHaveLength(1);
  rmSync(f.file('input.ts'));
  const failed = await force();
  expect(failed.status.traversal).toBe('incomplete');
  expect(failed.status.failureIds.length).toBeGreaterThan(0);
  expect(failed.index).toEqual(completed.index);

  f.write('input.ts', 'export const input = 2;');
  const repaired = await force();
  expect(repaired.status).toMatchObject({
    execution: 'completed',
    traversal: 'complete-within-boundary',
  });
  expect(repaired.index).not.toEqual(completed.index);
});

it('reacquires context when a previously missing package manifest appears or disappears', () => {
  const { file, write } = fixture();
  write('a.ts', 'import {x} from "pkg"; export {x};');
  write('b.ts', 'import "./local"; export {};');
  write('local.ts', 'export {};');
  write('node_modules/pkg/index.d.ts', 'export declare const x:number;');
  const input = project(file('tsconfig.json'), [file('a.ts'), file('b.ts')]);
  let result = analyze(input);
  for (const isPresent of [true, false, true]) {
    if (isPresent)
      write(
        'node_modules/pkg/package.json',
        '{"name":"pkg","exports":"./index.d.ts"}',
      );
    else rmSync(file('node_modules/pkg/package.json'));
    result = analyze(input, result.cache);
    expectCold(result, input);
    expect(result.cache.metrics.factHits).toBe(0);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  }
});

it('validates structural transitions even at a zero content timestamp', () => {
  const { file, write } = fixture();
  const cache = new NativeAnalysisCache('fixture', undefined, 'fixture-config');
  const missing = cache.inputs.observe(file('candidate'), 'content');
  mkdirSync(file('directory'));
  const directory = cache.inputs.observe(file('directory'), 'entries');
  write('candidate', 'export {};');
  utimesSync(file('candidate'), 0, 0);
  rmSync(file('directory'), { recursive: true });
  write('directory', 'replacement file');
  const next = new AnalysisInputs(
    cache.inputs.records,
    new NativeAnalysisCache('fixture', undefined, 'fixture-config').metrics,
  );
  expect(next.observe(file('candidate'), 'content').expectedVersion).not.toBe(
    missing.expectedVersion,
  );
  expect(next.observe(file('directory'), 'entries').expectedVersion).not.toBe(
    directory.expectedVersion,
  );
});

it('retains large complete dependency receipts through storage and validation', () => {
  const f = fixture();
  f.write('source.ts', 'export {};');
  const snapshot = analyze(
    project(f.file('tsconfig.json'), [f.file('source.ts')]),
  ).cache.snapshot();
  const importer = Object.values(snapshot.importers)[0]!;
  const receipt = importer.dependencies[0]!;
  importer.dependencies = Array.from({ length: 200_000 }, () => receipt);
  const index = f.file('large.liminainfo');
  writeStoredAnalysisSnapshot(index, snapshot);
  const restored = parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(index),
    'fixture',
  )!;
  expect(restored).toBeDefined();
  expect(
    Object.values(restored.importers)[0]!.dependencies.every(
      (value) =>
        value.inputId === receipt.inputId &&
        value.expectedVersion === receipt.expectedVersion,
    ),
  ).toBe(true);
  expect(
    Object.values(restored.importers)[0]!.dependencies.length,
  ).toBeGreaterThan(0);
});

it('preserves JSON semantics, clone isolation and distinct expected versions through scope storage', () => {
  const f = fixture();
  f.write('source.ts', "import { value } from './value.js'; export { value };");
  f.write('value.ts', 'export const value = 1;');
  const input = project(f.file('tsconfig.json'), [
    f.file('source.ts'),
    f.file('value.ts'),
  ]);
  const { cache } = analyze(input);
  const file = f.file('source.ts');
  // Large requests must retain the existing JSON treatment of undefined slots.
  cache.query({
    contextId: 'storage-fixture',
    file,
    identity: ['./value.js', 'long-request-boundary'.repeat(100), undefined],
    retain: true,
    host: ts.sys,
    resolve: (host) =>
      ts.resolveModuleName('./value.js', file, input.options, host),
  });
  const snapshot = cache.snapshot();
  const [storageId, storageQuery] = Object.entries(snapshot.queries).find(
    ([, query]) => query.contextId === 'storage-fixture',
  )!;
  const index = f.file('index.liminainfo');
  writeStoredAnalysisSnapshot(index, snapshot);
  const encoded = readStoredAnalysisSnapshot(index);
  const raw = JSON.stringify(snapshot);
  const expected = parseAnalysisSnapshot(JSON.parse(raw), 'fixture');
  expect(expected).toBeDefined();
  expect(parseAnalysisSnapshot(encoded, 'fixture')).toEqual(expected);
  const request = storageQuery.request as unknown[];
  const nested = { values: ['original', undefined] };
  request.push({
    data: {
      ordered: new Map([
        ['second', nested],
        ['first', nested],
      ]),
      members: new Set(['second', 'first']),
      absent: undefined,
    },
  });
  const cloned = cloneAnalysisSnapshot(snapshot);
  expect(cloned).toEqual(snapshot);
  const clonedRequest = cloned.queries[storageId]!.request as typeof request;
  const clonedValue = clonedRequest.at(-1) as {
    data: {
      ordered: Map<string, typeof nested>;
      members: Set<string>;
      absent?: undefined;
    };
  };
  expect(clonedValue.data.ordered.keys().toArray()).toEqual([
    'second',
    'first',
  ]);
  expect([...clonedValue.data.members]).toEqual(['second', 'first']);
  expect(Object.hasOwn(clonedValue.data, 'absent')).toBe(true);
  clonedValue.data.ordered.get('second')!.values[0] = 'changed-clone';
  expect(nested.values).toEqual(['original', undefined]);
  nested.values.push('changed-original');
  expect(clonedValue.data.ordered.get('first')!.values).toEqual([
    'original',
    undefined,
  ]);
  cloned.header.revision = 'changed-clone';
  cloned.configModules.otherUnknownReasons.push('changed-clone');
  expect(snapshot.header.revision).not.toBe('changed-clone');
  expect(snapshot.configModules.otherUnknownReasons).not.toContain(
    'changed-clone',
  );
  const clonedImporter = Object.values(cloned.importers)[0]!;
  clonedImporter.dependencies[0]!.expectedVersion = 'changed-clone';
  const importer = Object.values(snapshot.importers)[0]!;
  expect(importer.dependencies[0]!.expectedVersion).not.toBe('changed-clone');
  request.pop();
  let getterReads = 0;
  const accessor = Object.defineProperty({}, 'value', {
    enumerable: true,
    get() {
      getterReads++;
      return 'opaque';
    },
  });
  request.push({ data: accessor });
  expect(() => cloneAnalysisSnapshot(snapshot)).toThrow();
  expect(getterReads).toBe(0);
  request.pop();
  importer.dependencies.push({
    ...importer.dependencies[0]!,
    expectedVersion: 'different-version',
  });
  writeStoredAnalysisSnapshot(index, snapshot);
  const conflicting = readStoredAnalysisSnapshot(index);
  expect(parseAnalysisSnapshot(conflicting, 'fixture')).toBeUndefined();
});
