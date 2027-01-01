import { configFileStamp } from '#utils/config-file-stamp';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { createHash } from 'node:crypto';
import fs, {
  type BigIntStats,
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
import { bindObservedConfig } from '../config/input-observation';
import { ConfigLoadEvidence } from '../config/load-evidence';
import {
  AnalysisInputDriftError,
  type AnalysisSnapshot,
} from '../core/analysis-cache/contracts';
import { AnalysisInputs } from '../core/analysis-cache/inputs';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { cloneAnalysisSnapshot } from '../core/analysis-cache/snapshot-receipts';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import { createImportAnalysisContext } from '../core/import-analysis/runner';
import { createProjectDependencyCaches } from '../core/project-dependencies/cache';
import { collectProjectDependencies } from '../core/project-dependencies/provider';
import { createTypeScriptDependencyContext } from '../core/typescript-semantic';
import type { TypeScriptSemanticProject } from '../core/typescript-semantic/contracts';
import type { NativeDependencyFact } from '../core/typescript-semantic/dependency-fact';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { nativeCollectionStatus } from '../domain/analysis/native-collection';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { AnalysisCacheController } from '../preflight/analysis-cache';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { collectSourceConfigCoverage } from './helpers/native-coverage';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function createFixture(initialFiles: Record<string, string> = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-analysis-cache-'));
  const rootDirectory = realpathSync.native(temporary);
  fixtures.push(rootDirectory);
  const file = createFixturePathResolver(rootDirectory);
  let revision = Date.now();
  const write = (name: string, text: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), text);
    revision += 1000;
    utimesSync(file(name), revision / 1000, revision / 1000);
  };
  write('tsconfig.json', '{}');
  for (const [name, text] of Object.entries(initialFiles)) write(name, text);
  const project = (
    names: string[],
    overrides: Partial<TypeScriptSemanticProject> = {},
  ): TypeScriptSemanticProject => {
    const fileNames = names.map((name) => file(name));
    return {
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      configPath: file('tsconfig.json'),
      fileNames,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(fileNames),
      ...overrides,
      options: {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        noLib: true,
        ...overrides.options,
      },
    };
  };
  return { file, write, project };
}

function diskSnapshot(cache: NativeAnalysisCache): unknown {
  const encoded = JSON.stringify(cache.snapshot());
  return JSON.parse(encoded);
}

function roundTripSnapshot(cache: NativeAnalysisCache): AnalysisSnapshot {
  const snapshot = parseAnalysisSnapshot(diskSnapshot(cache), 'fixture');
  expect(snapshot).toBeDefined();
  return snapshot!;
}

function createFixtureCache(
  previous?: AnalysisSnapshot,
  previousOrigin?: 'prior-disk',
) {
  return new NativeAnalysisCache(
    'fixture',
    previous,
    previousOrigin
      ? { configVersion: 'fixture-config', previousOrigin }
      : 'fixture-config',
  );
}

function profileRun(run: () => void) {
  const observer = new AnalysisObserver('limina check', performance.now());
  runWithProfile(observer, run);
  observer.stop(true);
  return observer.snapshot();
}

function analyze(
  input: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const snapshot = previous ? roundTripSnapshot(previous) : undefined;
  const cache = createFixtureCache(snapshot);
  const bounded = withCoverage(input);
  const context =
    cache.restoreContext(bounded) ??
    createTypeScriptDependencyContext(bounded, { analysisCache: cache });
  const facts = input.fileNames.flatMap((fileName) =>
    context
      .getImportRecords(fileName)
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

function expectCold(
  result: ReturnType<typeof analyze>,
  input: TypeScriptSemanticProject,
) {
  const cold = analyze(input);
  const summarize = (entries: ReturnType<typeof analyze>['facts']) =>
    entries.map(({ record, fact }) => ({ record, fact: factMeaning(fact) }));
  expect(summarize(result.facts)).toEqual(summarize(cold.facts));
  expect(result.members).toEqual(cold.members);
}

function analyzeMatchingCold(
  input: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const result = analyze(input, previous);
  expectCold(result, input);
  return result;
}

describe('persistent native analysis facts', () => {
  it('counts resolver calls and both query reuse origins after omitting query detail', () => {
    const { file, project } = createFixture({
      'source.ts': 'import "./value.js";',
      'value.ts': 'export {};',
    });
    const input = project(['source.ts']);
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
    const seed = createFixtureCache();
    const repeats = 750;
    const { coverage, decisions, metrics } = profileRun(() => {
      const cold = seed.query(query);
      expect(cold.resolvedModule?.resolvedFileName).toBe(file('value.ts'));
      for (let index = 0; index < repeats; index++) seed.query(query);
      const restored = createFixtureCache(
        roundTripSnapshot(seed),
        'prior-disk',
      );
      expect(restored.query(query)).toEqual(cold);
      expect(restored.query(query)).toEqual(cold);
    });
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
    const { project } = createFixture({ 'a.ts': 'export const a = 1;' });
    const input = project(['a.ts']);
    const snapshot = roundTripSnapshot(analyze(input).cache);
    const fromSnapshot = () => createFixtureCache(snapshot, 'prior-disk');
    const cache = fromSnapshot();
    const bounded = withCoverage(input);
    const nativeDecisions = (run: () => void) =>
      profileRun(run).decisions.filter(
        ({ layer }) => layer === 'native-context',
      );

    const native = nativeDecisions(() => {
      const restored = cache.restoreContext(bounded);
      expect(restored).toBeDefined();
      expect(cache.restoreContext(bounded)).toBe(restored);
    });
    const disk = native.find(
      (fact) => fact.outcome === 'adopted' && fact.origin === 'prior-disk',
    );
    expect(disk).toBeDefined();
    expect(native.findLast(({ stage }) => stage === 'lookup')?.basis).toEqual([
      disk!.id,
    ]);

    const next = nativeDecisions(() => {
      expect(fromSnapshot().restoreContext(bounded)).toBeDefined();
      expect(cache.restoreContext(bounded)).toBeDefined();
    });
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
    const { file, write } = createFixture({
      'a.ts': "import './theme.css'; export {};",
    });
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
    let cache = createFixtureCache();
    let result = collect(cache);
    expect(result.observations[0]?.evidence.runtime?.runtime.kind).toBe(
      'missing',
    );
    for (const isPresent of [true, false]) {
      if (isPresent) write('theme.css', '.theme {}');
      else rmSync(file('theme.css'));
      cache = createFixtureCache(roundTripSnapshot(cache));
      result = collect(cache);
      const cold = collect(createFixtureCache());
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
    const { file, project } = createFixture({
      'one/a.ts': "import { x } from './value'; export { x };",
      'one/value.ts': 'export const x = 1;',
      'two/a.ts': "import { x } from './value'; export { x };",
      'two/value.ts': 'export const x = 1;',
    });
    const input = project(['one/a.ts', 'two/a.ts']);
    const first = analyze(input);
    expect(
      first.facts.map(({ fact }) => fact.resolution.target?.resolvedFileName),
    ).toEqual([file('one/value.ts'), file('two/value.ts')]);
    for (const analysisBinding of [
      { phase: 'pending', checker: 'tsc' },
      { phase: 'locked', checker: 'tsgo' },
    ] as const) {
      const next = analyze({ ...input, analysisBinding }, first.cache);
      expect(next.cache.metrics.factHits).toBe(0);
    }
  });

  it('confirms touch with a hash without propagating a content change', () => {
    const text = "import { x } from './value'; export { x };";
    const { write, project } = createFixture({
      'a.ts': text,
      'value.ts': 'export const x = 1;',
    });
    const input = project(['a.ts']);
    const first = analyze(input);
    write('a.ts', text);
    const next = analyzeMatchingCold(input, first.cache);
    expect(next.cache.metrics.hashes).toBeGreaterThan(0);
    expect(next.cache.metrics.factQueries).toBe(0);
    expect(next.cache.invalidation.resolutionDirty.size).toBe(0);
    expect(next.cache.invalidation.semanticDirty.size).toBe(0);
    expect(next.cache.invalidation.syntaxDirty.size).toBe(0);
  });

  it('blocks native reuse when query coverage is unknown', () => {
    const { project } = createFixture({
      'a.ts': "import './missing'; export {};",
    });
    const input = project(['a.ts']);
    const first = analyze(input);
    for (const importer of Object.values(first.cache.importers))
      importer.coverage = 'unknown';
    const next = analyzeMatchingCold(input, first.cache);
    expect(next.cache.metrics.semanticPrograms).toBe(1);
  });

  it('rejects a late observed version after a consumer used the old input', () => {
    const { file, write } = createFixture({ 'a.ts': 'export {};' });
    const cache = createFixtureCache();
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
    const { write, project } = createFixture({
      'a.ts': "import { x } from './value'; export const a = x;",
      'b.ts': "import { x } from './value'; export const b = x;",
      'value.ts': 'export const x = 1;',
    });
    const input = project(['a.ts', 'b.ts', 'value.ts']);
    let result = analyze(input);
    result = analyze(input, result.cache);
    expect(result.cache.metrics.factQueries).toBe(0);
    expect(result.cache.metrics.resolverCalls).toBe(0);
    for (const value of [2, 1, 3]) {
      write(
        'b.ts',
        `import { x } from './value'; export const b = x + ${value};`,
      );
      result = analyzeMatchingCold(input, result.cache);
      expect(result.cache.metrics.restoredContexts ?? 0).toBe(0);
      expect(result.cache.metrics.semanticPrograms).toBe(1);
    }
  });

  it('detects old-mtime failed candidates and replaces their observations across deletion', () => {
    const { file, write, project } = createFixture({
      'a.ts': "import { x } from './foo'; export { x };",
      'foo/index.ts': 'export const x = 1;',
    });
    const input = project(['a.ts', 'foo/index.ts']);
    let result = analyze(input);
    write('foo.ts', 'export const x = 2;');
    utimesSync(file('foo.ts'), 1, 1);
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
    expect(result.cache.metrics.restoredContexts ?? 0).toBe(0);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('foo.ts'),
    );
    rmSync(file('foo.ts'));
    result = analyzeMatchingCold(input, result.cache);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('foo/index.ts'),
    );
  });

  it('withdraws and restores incoming requests without loading a foreign ambient declaration', () => {
    const reference = '/// <reference path="./ambient.d.ts" />\nexport {};';
    const { file, write, project } = createFixture({
      'a.ts': reference,
      'b.ts': "import { x } from 'ambient-only'; export { x };",
      'ambient.d.ts':
        "declare module 'ambient-only' { export const x: number; }",
    });
    const input = project(['a.ts', 'b.ts']);
    const assertAmbient = (
      current: ReturnType<typeof analyze>,
      hasRequest: boolean,
    ) => {
      expect(current.members).not.toContain(file('ambient.d.ts'));
      if (hasRequest)
        expect(
          current.evidence.requests.some(
            (request) => request.specifier === './ambient.d.ts',
          ),
        ).toBe(true);
      const importerFact = current.facts.find(
        ({ record }) => record.filePath === file('b.ts'),
      )!;
      expect(importerFact.fact.resolution.target).toBeNull();
    };
    let result = analyze(input);
    assertAmbient(result, true);
    for (const [text, hasRequest] of [
      ['export {};', false],
      [reference, true],
    ] as const) {
      write('a.ts', text);
      result = analyzeMatchingCold(input, result.cache);
      assertAmbient(result, hasRequest);
    }
  });
});

describe('manifest and Program environment transitions', () => {
  it('reacquires exports consumers, including an earlier blocked request', () => {
    const manifest = (exports: unknown) =>
      JSON.stringify({ name: 'pkg', exports });
    const { write, project } = createFixture({
      'a.ts': "import {x} from 'pkg/feature'; export {x};",
      'b.ts': "import {y} from './local'; export {y};",
      'local.ts': 'export const y = 1;',
      'node_modules/pkg/value.d.ts': 'export declare const x: number;',
      'node_modules/pkg/package.json': manifest({ './other': './value.d.ts' }),
    });
    const input = project(['a.ts', 'b.ts']);
    let result = analyze(input);
    for (const exports of [
      { './feature': './value.d.ts' },
      { './feature': null },
      { './feature': './value.d.ts' },
    ]) {
      write('node_modules/pkg/package.json', manifest(exports));
      result = analyzeMatchingCold(input, result.cache);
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
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.factHits).toBe(0);
  });

  it('distinguishes absent, null and condition order while ignoring formatting', () => {
    const { file, write, project } = createFixture({
      'a.ts': "import {x} from 'pkg'; export {x};",
      'node_modules/pkg/one.d.ts': 'export declare const x: number;',
      'node_modules/pkg/two.d.ts': 'export declare const x: string;',
      'node_modules/pkg/package.json':
        '{"exports":{"import":"./one.d.ts","default":"./two.d.ts"}}',
    });
    const input = project(['a.ts']);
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
    result = analyzeMatchingCold(input, result.cache);
    expect(result.facts[0]!.fact.resolution.target?.resolvedFileName).toBe(
      file('node_modules/pkg/two.d.ts'),
    );
    for (const manifest of [
      '{}',
      '{"exports":null}',
      '{"exports":"./one.d.ts"}',
    ]) {
      write('node_modules/pkg/package.json', manifest);
      result = analyzeMatchingCold(input, result.cache);
      expect(result.cache.metrics.factHits).toBe(0);
    }
  });

  it('retains alternative incoming paths without entering a foreign declaration cycle', () => {
    const reference = '/// <reference path="./env.d.ts" />\nexport {};';
    const { file, write, project } = createFixture({
      'a.ts': reference,
      'b.ts': reference,
      'use.ts': "import {x} from 'environment'; export {x};",
      'env.d.ts':
        '/// <reference path="./cycle.d.ts" />\ndeclare module "environment" { export const x: number; }',
      'cycle.d.ts': '/// <reference path="./env.d.ts" />\n',
    });
    const input = project(['a.ts', 'b.ts', 'use.ts']);
    let result = analyze(input);
    for (const [source, text, present] of [
      ['a.ts', 'export {};', true],
      ['b.ts', 'export {};', false],
      ['a.ts', reference, true],
    ] as const) {
      write(source, text);
      result = analyzeMatchingCold(input, result.cache);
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
    const { write, project } = createFixture({
      'a.ts': "import {x} from './value'; export {x};",
      'value.ts': 'export const x = 1;',
    });
    const first = analyze(project(['a.ts', 'value.ts']));
    write('new.ts', 'export const unrelated = 1;');
    const next = analyzeMatchingCold(
      project(['a.ts', 'value.ts', 'new.ts']),
      first.cache,
    );
    expect(next.cache.metrics.factQueries).toBe(0);
  });
});

it.each(['types', 'jsx', 'import-mode', 'reference-types'] as const)(
  'reuses and invalidates native %s observations',
  (channel) => {
    const source = channel === 'jsx' ? 'a.tsx' : 'a.ts';
    const contents = {
      types: 'import {x} from "configured-env"; export {x};',
      jsx: 'export const element = <div/>;',
      'import-mode':
        'import type {x} from "./dep" with { "resolution-mode":"import" }; export type X = typeof x;',
      'reference-types':
        '/// <reference types="environment" />\nimport {x} from "configured-env"; export {x};',
    };
    const { write, project } = createFixture({
      'package.json':
        '{"name":"native-cache-fixture","private":true,"packageManager":"npm@11.6.1","devDependencies":{"@types/environment":"1.0.0"}}',
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { devDependencies: { '@types/environment': '1.0.0' } },
          'node_modules/@types/environment': { version: '1.0.0' },
        },
      }),
      'node_modules/@types/environment/package.json':
        '{"name":"@types/environment","version":"1.0.0","types":"index.d.ts"}',
      'node_modules/@types/environment/index.d.ts':
        'declare module "configured-env" {export const x:number;}',
      'runtime/jsx-runtime.ts':
        'export namespace JSX {export interface IntrinsicElements {div:{}}}',
      'dep.ts': 'export const x = 1;',
      [source]: contents[channel],
    });
    const input = project([source], {
      options: {
        types: channel === 'types' ? ['environment'] : [],
        jsx: ts.JsxEmit.ReactJSX,
        jsxImportSource: './runtime',
      },
    });
    let result = analyze(input);
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.factQueries).toBe(0);
    expect(result.cache.metrics.restoredContexts).toBe(1);
    expect(result.cache.metrics.semanticPrograms).toBe(0);
    write(source, `${contents[channel]}\nexport const changed = 1;`);
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  },
);

it('restores duplicate occurrences and removes a deleted occurrence', () => {
  const { write, project } = createFixture({
    'a.ts': 'import "./value"; import "./value"; export {};',
    'value.ts': 'export {};',
  });
  const input = project(['a.ts']);
  const first = analyze(input);
  expect(first.facts).toHaveLength(2);
  const queryCount = Object.keys(first.cache.queries).length;
  const next = analyzeMatchingCold(input, first.cache);
  expect(next.cache.metrics.restoredContexts).toBe(1);
  expect(next.evidence).toEqual(first.evidence);
  expect(Object.keys(next.cache.queries)).toHaveLength(queryCount);
  write('a.ts', 'import "./value"; export {};');
  const removed = analyzeMatchingCold(input, next.cache);
  expect(removed.facts).toHaveLength(1);
});

it('invalidates redirected declaration providers through removal and restoration', () => {
  const { file, write, project } = createFixture({
    'a.ts': 'import {x} from "./dep/src/value"; export {x};',
    'dep/src/value.ts': 'export const x=1;',
    'dep/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        rootDir: 'src',
        outDir: 'lib',
      },
      files: ['src/value.ts'],
    }),
    'dep/lib/value.d.ts': 'export declare const x:number;',
  });
  const input = project(['a.ts'], {
    projectReferences: [{ path: file('dep/tsconfig.json') }],
  });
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
    result = analyzeMatchingCold(input, result.cache);
    expect(result.facts[0]!.fact.redirect?.availability).toBe(
      isPresent ? 'present' : 'missing',
    );
    expect(result.facts[0]!.fact.referenceRequirement).toBeNull();
  }
});

it('tracks imports aliases, self-name exports and direct JSON consumers separately', () => {
  const manifest = (target: string) =>
    JSON.stringify({
      name: 'self',
      imports: { '#alias': target },
      exports: { './feature': './one.ts' },
    });
  const { write, project } = createFixture({
    'a.ts': 'import {x} from "#alias"; export {x};',
    'b.ts': 'import {x} from "self/feature"; export {x};',
    'json.ts': 'import manifest from "./package.json"; export {manifest};',
    'one.ts': 'export const x=1;',
    'two.ts': 'export const x=2;',
    'node_modules/pkg/package.json': '{"name":"pkg","exports":"./index.d.ts"}',
    'node_modules/pkg/index.d.ts': 'export declare const x:number;',
    'package.json': manifest('./one.ts'),
  });
  const input = project(['a.ts', 'b.ts', 'json.ts'], {
    options: { resolveJsonModule: true },
  });
  let result = analyze(input);
  for (const target of ['./two.ts', 'pkg', './missing.ts', './one.ts']) {
    write('package.json', manifest(target));
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  }
});

it('rejects context restoration when the completeness proof is absent', () => {
  const { write, project } = createFixture({
    'a.ts': 'import "pkg"; export {};',
    'b.ts': 'import "./local"; export {};',
    'local.ts': 'export {};',
    'node_modules/pkg/package.json': '{"exports":"./one.d.ts"}',
    'node_modules/pkg/one.d.ts': 'export {};',
    'node_modules/pkg/two.d.ts': 'export {};',
  });
  const input = project(['a.ts', 'b.ts']);
  const first = analyze(input);
  Object.values(first.cache.contexts)[0]!.complete = false;
  write('node_modules/pkg/package.json', '{"exports":"./two.d.ts"}');
  const next = analyzeMatchingCold(input, first.cache);
  expect(next.cache.metrics.factHits).toBe(0);
});

it('compares augmentation membership and environment order before reusing facts', () => {
  const references = (names: string[]) =>
    `${names
      .map((name) => `/// <reference path="./${name}" />`)
      .join('\n')}\nexport {};`;
  const { file, write, project } = createFixture({
    'a.ts': 'import {x} from "./value"; export {x};',
    'value.ts': 'export const x=1;',
    'one.d.ts': 'export {}; declare global { interface Window {one:number;} }',
    'two.d.ts': 'export as namespace Shared; export const shared:number;',
    'loader.ts': references(['one.d.ts', 'two.d.ts']),
  });
  let result = analyze(project(['a.ts', 'loader.ts', 'one.d.ts', 'two.d.ts']));
  for (const names of [
    ['two.d.ts', 'one.d.ts'],
    ['two.d.ts'],
    ['one.d.ts', 'two.d.ts'],
  ]) {
    write('loader.ts', references(names));
    result = analyzeMatchingCold(
      project(['a.ts', 'loader.ts', ...names]),
      result.cache,
    );
    expect(result.cache.metrics.factHits).toBe(0);
    expect(result.members.filter((name) => name.endsWith('.d.ts'))).toEqual(
      names.map((name) => file(name)),
    );
  }
});

it('uses the same physical Native roots with or without the cache and honors staged roots', () => {
  const { file, project } = createFixture({
    'main.ts': 'import "./physical.js";',
    'physical.ts': 'export {};',
    'staged.ts': 'export {};',
  });
  const source = file('main.ts');
  const input = withCoverage(project(['main.ts', 'physical.ts', 'staged.ts']));
  const readFile = ts.sys.readFile;
  const reader = vi
    .spyOn(ts.sys, 'readFile')
    .mockImplementation((filePath) =>
      filePath === source ? 'import "./other-view.js";' : readFile(filePath),
    );
  const target = (
    currentProject: TypeScriptSemanticProject,
    analysisCache?: NativeAnalysisCache,
  ) => {
    const context = createTypeScriptDependencyContext(currentProject, {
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
    expect(target(input, new NativeAnalysisCache('fixture'))).toBe(
      file('physical.ts'),
    );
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

it('reuses only qualified resident bytes and still detects a backdated edit', async () => {
  const text = 'export const a = 1;';
  const { file, project } = createFixture({
    'package.json': '{"name":"resident","private":true}',
    'limina.config.mjs': 'export default {};',
    'a.ts': text,
    'b.ts': 'export const b = 1;',
  });
  const configPath = file('limina.config.mjs');
  const evidence = new ConfigLoadEvidence('native');
  evidence.capture(configPath);
  evidence.loaded(configPath, {
    format: 'module',
    source: readFileSync(configPath),
  });
  const config = bindObservedConfig(
    withFixtureGovernanceRoot({ configPath, rootDir: file() }),
    evidence.inputs,
    evidence,
  );
  const namespace = createLiminaArtifactNamespace({
    rootDir: file(),
    generation: 0,
  });
  const controller = () =>
    new AnalysisCacheController(config, namespace, { publication: 'batch' });
  const resident = new ResidentAnalysis(() => {});
  const a = file('a.ts');
  const b = file('b.ts');
  const time = Math.floor(Date.now() / 1000) - 60;
  for (const path of [a, b]) utimesSync(path, time, time);
  const bounded = withCoverage(project(['a.ts', 'b.ts']));
  await resident.runBatch(async () => {
    const writer = controller();
    await writer.analyze({
      analyze: async () => {
        const context = createTypeScriptDependencyContext(bounded, {
          analysisCache: writer.cache,
        });
        context.getImportRecords(a);
        context.getImportRecords(b);
        context.dispose();
        writer.cache.inputs.observe(b, 'bytes');
      },
      refresh: () => writer.refresh(),
    });
    await writer.rememberBatch();
    return () => {};
  });
  const read = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    const open = () => resident.run(() => controller().cache);
    const stable = open();
    expect(stable.previousOrigin).toBe('invocation-memory');
    expect(stable.previous).toBeDefined();
    expect(stable.previous?.header.baselineTime).toBeUndefined();
    const version = stable.inputs.observe(a, 'content');
    stable.inputs.observe(b, 'bytes');
    for (const path of [a, b]) {
      const reads = read.mock.calls.filter(([p]) => p === path);
      if (configFileStamp(path)) expect(reads).toHaveLength(0);
      else expect(reads.length).toBeGreaterThan(0);
    }
    const changed = 'export const a = 2;';
    writeFileSync(a, changed);
    utimesSync(a, time, time);
    try {
      expect(() => stable.inputs.assertStable()).toThrow(
        AnalysisInputDriftError,
      );
    } catch (error) {
      // Sample diagnostics only after the original rejection assertion fails.
      process.stderr.write(
        `${JSON.stringify({
          diagnostic: 'resident-byte-validation',
          platform: process.platform,
          sourceStamp: stable.inputs.sourceStamp(a) ?? null,
          afterFailureStamp: configFileStamp(a) ?? null,
          expectedVersion: version.expectedVersion,
          changedVersion: createHash('sha256').update(changed).digest('hex'),
        })}\n`,
      );
      throw error;
    }
    const after = open();
    const current = after.inputs.observe(a, 'content');
    expect(current.expectedVersion).not.toBe(version.expectedVersion);
    expect(current.expectedVersion).toBe(
      createHash('sha256').update(changed).digest('hex'),
    );
    after.inputs.assertStable();
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each(['content', 'bytes'] as const)(
  'revalidates unstamped %s inputs after a backdated edit',
  (kind) => {
    const original = 'export const value = 1;';
    const changed = 'export const value = 2;';
    const { file } = createFixture({ 'a.ts': original });
    const source = file('a.ts');
    const time = Math.floor(Date.now() / 1000) - 60;
    utimesSync(source, time, time);
    const coarse = (read: typeof fs.statSync): typeof fs.statSync =>
      ((...arguments_: Parameters<typeof fs.statSync>) => {
        const result = read(...arguments_);
        if (
          result !== undefined &&
          arguments_[1]?.bigint &&
          toPortablePath(String(arguments_[0])) === source
        ) {
          // Keep the real file identity and mtime. Only represent a change
          // time whose precision cannot qualify reuse of physical bytes.
          const stat = result as BigIntStats;
          stat.ctimeNs -= stat.ctimeNs % 1_000_000n;
          stat.ctimeMs = stat.ctimeNs / 1_000_000n;
          stat.ctime = new Date(Number(stat.ctimeMs));
        }
        return result;
      }) as typeof fs.statSync;
    const readStat = fs.statSync;
    const readLstat = fs.lstatSync;
    const stats = vi.spyOn(fs, 'statSync').mockImplementation(coarse(readStat));
    const lstats = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation(coarse(readLstat));
    const reads = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      expect(configFileStamp(source)).toBeUndefined();
      const metrics = new NativeAnalysisCache('fixture').metrics;
      const seed = new AnalysisInputs({}, metrics);
      seed.observe(source, kind);
      const open = () =>
        new AnalysisInputs(
          seed.records,
          metrics,
          undefined,
          undefined,
          Date.now(),
        );
      const stable = open();
      const observed = stable.observe(source, kind);
      expect(stable.sourceStamp(source, kind)).toBeUndefined();
      const readCount = () =>
        reads.mock.calls.filter(
          ([name]) => toPortablePath(String(name)) === source,
        ).length;
      const before = readCount();
      expect(() => stable.assertStable()).not.toThrow();
      const validationReads = readCount() - before;
      writeFileSync(source, changed);
      utimesSync(source, time, time);
      expect(() => stable.assertStable()).toThrow(AnalysisInputDriftError);
      const after = open();
      const current = after.observe(source, kind);
      expect(current.expectedVersion).not.toBe(observed.expectedVersion);
      expect(current.expectedVersion).toBe(
        createHash('sha256').update(changed).digest('hex'),
      );
      after.assertStable();
      expect(validationReads).toBe(1);
    } finally {
      reads.mockRestore();
      lstats.mockRestore();
      stats.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it('replays a native source without opening untouched text and checks edits before publication', async () => {
  const { file, write, project } = createFixture({
    'a.ts': 'export const a = 1;',
  });
  const source = file('a.ts');
  const input = project(['a.ts']);
  const bounded = withCoverage(input);
  const snapshot = roundTripSnapshot(analyze(input).cache);
  snapshot.header.baselineTime = statSync(source).mtimeMs;
  const read = vi.spyOn(fs, 'readFileSync');
  syncBuiltinESMExports();
  const reads = () => read.mock.calls.filter(([p]) => p === source).length;
  try {
    const restore = async () => {
      const cache = createFixtureCache(snapshot);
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
    expect(untouched.metrics.contentHashes).toBe(
      configFileStamp(source) === undefined ? 1 : 0,
    );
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
  const { file } = createFixture({ 'package.json': '{"type":"module"}' });
  const manifestPath = file('package.json');
  const cold = new NativeAnalysisCache('fixture');
  const content = cold.inputs.observe(manifestPath, 'content');
  const affecting = cold.inputs.observe(manifestPath, 'affecting-mtime');
  const cutoff = statSync(manifestPath).mtimeMs;
  const published = { baselineTime: cutoff, generation: 'first' };
  const openInputs = () =>
    new AnalysisInputs(cold.inputs.records, { ...cold.metrics }, published);
  const warm = openInputs();
  expect(warm.valid(content)).toBe(true);
  expect(warm.valid(affecting)).toBe(true);
  expect(warm.metrics.contentHashes).toBe(
    cold.metrics.contentHashes +
      (configFileStamp(manifestPath) === undefined ? 1 : 0),
  );
  utimesSync(manifestPath, (cutoff + 2000) / 1000, (cutoff + 2000) / 1000);
  const touched = openInputs();
  expect(touched.valid(content)).toBe(true);
  expect(touched.valid(affecting)).toBe(false);
  expect(touched.metrics.contentHashes).toBe(cold.metrics.contentHashes + 1);
  expect(touched.needsCheckpoint).toBe(true);
  const expectedDigest = createHash('sha256')
    .update(fs.readFileSync(manifestPath))
    .digest('hex');
  expect(content.expectedVersion).toBe(expectedDigest);
});

it.each(['content', 'bytes'] as const)(
  'reobserves changed %s when its timestamp moves backwards',
  (kind) => {
    const { file, write } = createFixture({
      'input.ts': 'export const value = 1;',
    });
    const first = new NativeAnalysisCache('fixture');
    const before = first.inputs.observe(file('input.ts'), kind);
    const mtime = statSync(file('input.ts')).mtimeMs;
    write('input.ts', 'export const value = 2;');
    utimesSync(
      file('input.ts'),
      (mtime - 60_000) / 1000,
      (mtime - 60_000) / 1000,
    );
    for (const baseline of [
      undefined,
      { baselineTime: mtime + 1, generation: 'published' },
    ]) {
      const current = new AnalysisInputs(
        first.inputs.records,
        { ...first.metrics },
        baseline,
      );
      expect(current.observe(file('input.ts'), kind).expectedVersion).not.toBe(
        before.expectedVersion,
      );
      expect(current.metrics.reads).toBeGreaterThan(first.metrics.reads);
    }
  },
);

it.each(['a.ts', 'virtual.json'])(
  'does not persist facts for virtual input %s',
  (virtual) => {
    const { file, project } = createFixture({
      'a.ts': 'import "./value"; export {};',
      'value.ts': 'export {};',
    });
    const input = project(['a.ts'], {
      virtualFiles: new Map([[file(virtual), 'import "./value"; export {};']]),
    });
    const result = analyze(input);
    expect(result.cache.metrics.fallbacks).toBeGreaterThan(0);
    expect(Object.keys(result.cache.importers)).toHaveLength(0);
    const next = analyzeMatchingCold(input, result.cache);
    expect(next.cache.metrics.factHits).toBe(0);
  },
);

it('keeps the last published generation when Native cannot observe a declared root', async () => {
  const { file, write, project } = createFixture({
    'tsconfig.json': '{"files":["input.ts"]}',
    'input.ts': 'export const input = 1;',
  });
  const input = withCoverage(project(['input.ts']));
  const options = {
    namespace: createLiminaArtifactNamespace({
      rootDir: file(),
      generation: 0,
    }),
    configPath: file('limina.config.mts'),
    identity: 'fixture',
    configVersion: 'fixture-config',
  };
  const force = async () => {
    const store = new AnalysisCacheStore(options);
    store.read({ restore: false });
    const cache = createFixtureCache();
    const context = cache.epoch.run(() =>
      createTypeScriptDependencyContext(input, { analysisCache: cache }),
    );
    const status = nativeCollectionStatus(context.nativeEvidence!);
    context.dispose();
    await store.publish(cache, () => cache.epoch.assertStable());
    return { status, index: readFileSync(store.path), path: store.path };
  };

  const completeStatus = {
    execution: 'completed',
    traversal: 'complete-within-boundary',
  };
  const completed = await force();
  expect(completed.status).toMatchObject(completeStatus);
  expect(
    Object.values(readStoredAnalysisSnapshot(completed.path).contexts),
  ).toHaveLength(1);
  rmSync(file('input.ts'));
  const failed = await force();
  expect(failed.status.traversal).toBe('incomplete');
  expect(failed.status.failureIds.length).toBeGreaterThan(0);
  expect(failed.index).toEqual(completed.index);

  write('input.ts', 'export const input = 2;');
  const repaired = await force();
  expect(repaired.status).toMatchObject(completeStatus);
  expect(repaired.index).not.toEqual(completed.index);
});

it('reacquires context when a previously missing package manifest appears or disappears', () => {
  const { file, write, project } = createFixture({
    'a.ts': 'import {x} from "pkg"; export {x};',
    'b.ts': 'import "./local"; export {};',
    'local.ts': 'export {};',
    'node_modules/pkg/index.d.ts': 'export declare const x:number;',
  });
  const input = project(['a.ts', 'b.ts']);
  let result = analyze(input);
  for (const isPresent of [true, false, true]) {
    if (isPresent)
      write(
        'node_modules/pkg/package.json',
        '{"name":"pkg","exports":"./index.d.ts"}',
      );
    else rmSync(file('node_modules/pkg/package.json'));
    result = analyzeMatchingCold(input, result.cache);
    expect(result.cache.metrics.factHits).toBe(0);
    expect(result.cache.metrics.semanticPrograms).toBe(1);
  }
});

it('validates structural transitions even at a zero content timestamp', () => {
  const { file, write } = createFixture();
  const cache = createFixtureCache();
  const missing = cache.inputs.observe(file('candidate'), 'content');
  mkdirSync(file('directory'));
  const directory = cache.inputs.observe(file('directory'), 'entries');
  write('candidate', 'export {};');
  utimesSync(file('candidate'), 0, 0);
  rmSync(file('directory'), { recursive: true });
  write('directory', 'replacement file');
  const next = new AnalysisInputs(
    cache.inputs.records,
    createFixtureCache().metrics,
  );
  expect(next.observe(file('candidate'), 'content').expectedVersion).not.toBe(
    missing.expectedVersion,
  );
  expect(next.observe(file('directory'), 'entries').expectedVersion).not.toBe(
    directory.expectedVersion,
  );
});

it('retains large complete dependency receipts through storage and validation', () => {
  const { file, project } = createFixture({ 'source.ts': 'export {};' });
  const snapshot = analyze(project(['source.ts'])).cache.snapshot();
  const importer = Object.values(snapshot.importers)[0]!;
  const receipt = importer.dependencies[0]!;
  importer.dependencies = Array.from({ length: 200_000 }, () => receipt);
  const index = file('large.liminainfo');
  writeStoredAnalysisSnapshot(index, snapshot);
  const restored = parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(index),
    'fixture',
  )!;
  expect(restored).toBeDefined();
  const restoredDependencies = Object.values(restored.importers)[0]!
    .dependencies;
  expect(
    restoredDependencies.every(
      (value) =>
        value.inputId === receipt.inputId &&
        value.expectedVersion === receipt.expectedVersion,
    ),
  ).toBe(true);
  expect(restoredDependencies.length).toBeGreaterThan(0);
});

it('preserves JSON semantics, clone isolation and distinct expected versions through scope storage', () => {
  const { file, project } = createFixture({
    'source.ts': "import { value } from './value.js'; export { value };",
    'value.ts': 'export const value = 1;',
  });
  const input = project(['source.ts', 'value.ts']);
  const { cache } = analyze(input);
  const sourceFile = file('source.ts');
  // Large requests must retain the existing JSON treatment of undefined slots.
  cache.query({
    contextId: 'storage-fixture',
    file: sourceFile,
    identity: ['./value.js', 'long-request-boundary'.repeat(100), undefined],
    retain: true,
    host: ts.sys,
    resolve: (host) =>
      ts.resolveModuleName('./value.js', sourceFile, input.options, host),
  });
  const snapshot = cache.snapshot();
  const [storageId, storageQuery] = Object.entries(snapshot.queries).find(
    ([, query]) => query.contextId === 'storage-fixture',
  )!;
  const index = file('index.liminainfo');
  writeStoredAnalysisSnapshot(index, snapshot);
  const raw = JSON.stringify(snapshot);
  const expected = parseAnalysisSnapshot(JSON.parse(raw), 'fixture');
  expect(expected).toBeDefined();
  expect(
    parseAnalysisSnapshot(readStoredAnalysisSnapshot(index), 'fixture'),
  ).toEqual(expected);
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
  const clonedValue = (cloned.queries[storageId]!.request as unknown[]).at(
    -1,
  ) as {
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
  expect(
    parseAnalysisSnapshot(readStoredAnalysisSnapshot(index), 'fixture'),
  ).toBeUndefined();
});
