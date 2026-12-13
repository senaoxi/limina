import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisMetricMeasurement } from '../application/analysis/analysis-run';
import type { AnalysisProfile } from '../application/analysis/observability';
import { parseTypeScriptCommandLine } from '../checker/project-base';
import {
  captureInvocationData,
  invocationDataVersion,
} from '../config/invocation-data';
import { loadConfig } from '../config/loader';
import { getActiveCheckers } from '../config/runtime';
import { createAnalysisProviders } from '../core';
import { directoryFingerprint } from '../core/analysis-cache/directory-fingerprint';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { occurrenceKey } from '../core/analysis-cache/semantic-state';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import type { CheckerOwnershipPlan } from '../core/build-graph/checker-ownership-types';
import type { GeneratedTsconfigGraphManifest } from '../core/build-graph/manifest-types';
import type { GeneratedDependencyEdge } from '../core/build-graph/types';
import { projectNativeReferenceFacts } from '../core/project-dependencies/native-reference-facts';
import { createBoundedTypeScriptSemanticContext } from '../core/typescript-semantic';
import type { TypeScriptSemanticProject } from '../core/typescript-semantic/contracts';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import type { NativeCompilationObligation } from '../domain/analysis/native-obligation';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { LiminaPreflightManager } from '../preflight';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import {
  conditionalProviders,
  conditionalReferenceFiles,
  type ConditionalReferenceMode,
  expectConditionalReferenceEdges,
} from './helpers/conditional-reference-fixture';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { graphMeaning, nativeFactMeaning } from './helpers/native-meaning';
import {
  createFixturePathResolver,
  toPortableRelativePath,
} from './helpers/path';

interface RunCacheOptions {
  cache?: boolean | 'read-only';
  check?: boolean;
  deferPublish?: boolean;
  force?: boolean;
  materialize?: boolean;
  refresh?: boolean;
}

interface GraphRunResult {
  ambiguities: { sourceConfigPath: string; checkers: string[] }[];
  graph: {
    manifest: GeneratedTsconfigGraphManifest;
    ownershipPlan: CheckerOwnershipPlan;
    edges: GeneratedDependencyEdge[];
  };
  events: AnalysisMetricMeasurement[];
  isPassed: boolean;
}

interface ProfiledGraphRunResult extends GraphRunResult {
  profile: AnalysisProfile;
}

const moduleRequire = createRequire(import.meta.url);
const tsxImportUrl = () => pathToFileURL(moduleRequire.resolve('tsx')).href;
const moduleUrl = (relativePath: string) =>
  new URL(`../${relativePath}.ts`, import.meta.url).href;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const defaultFixtureFiles = {
  'package.json': JSON.stringify({
    name: 'fixture',
    private: true,
    type: 'commonjs',
    packageManager: 'npm@11.6.1',
  }),
  'package-lock.json': JSON.stringify({
    name: 'fixture',
    lockfileVersion: 3,
    packages: { '': {} },
  }),
  'limina.config.mjs':
    'export default {scope: {checkers:{tsc:{include:["tsconfig.json"]}}}};',
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      composite: true,
      declaration: true,
      noLib: true,
      types: [],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      outDir: 'dist',
    },
    include: ['src/**/*.ts'],
  }),
  'src/a.ts': "import type { V } from './value.js'; export type T = V;",
  'src/value.d.ts': 'export interface V { value: string }',
};

const declarationGovernanceCompilerOptions = {
  // These cases govern fixture declarations, independently of default libs.
  noLib: true,
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  types: [],
};

const declarationCandidateGenerationEvent = expect.objectContaining({
  name: 'declaration-candidate',
  kind: 'generation',
  count: 1,
});

function fixture(initialFiles: Record<string, string> = defaultFixtureFiles) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-full-cache-'));
  const root = realpathSync.native(temporary);
  roots.push(root);
  const file = createFixturePathResolver(root);
  const write = (name: string, content: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), content);
  };
  const writeFiles = (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) write(name, content);
  };
  const writeJson = (name: string, value: unknown) =>
    write(name, JSON.stringify(value));
  const readJson = <T = Record<string, unknown>>(name: string): T =>
    JSON.parse(readFileSync(file(name), 'utf8')) as T;
  const updateJson = <T = Record<string, unknown>>(
    name: string,
    mutate: (value: T) => T | void,
  ): T => {
    const current = readJson<T>(name);
    const updated = mutate(current) ?? current;
    writeJson(name, updated);
    return updated;
  };
  const writeSolution = (referencePaths: readonly string[]) =>
    writeJson('tsconfig.json', {
      files: [],
      references: referencePaths.map((referencePath) => ({
        path: referencePath,
      })),
    });

  writeFiles(initialFiles);

  const config = withFixtureGovernanceRoot({
    rootDir: root,
    configPath: file('limina.config.mjs'),
    scope: { checkers: { tsc: { include: ['tsconfig.json'] } } },
  });
  const store = (options?: {
    configPath?: string;
    identity?: string;
    configVersion?: string;
  }) =>
    new AnalysisCacheStore({
      namespace: createLiminaArtifactNamespace({
        rootDir: root,
        generation: 0,
      }),
      configPath: options?.configPath ?? config.configPath,
      identity: options?.identity ?? 'unused',
      ...(options?.configVersion !== undefined && {
        configVersion: options.configVersion,
      }),
    });
  const readSnapshot = () => readStoredAnalysisSnapshot(store().path);
  const captureStore = () => {
    const storePath = store().path;
    const before = {
      bytes: readFileSync(storePath),
      mtime: statSync(storePath).mtimeMs,
    };
    return () => {
      expect(readFileSync(storePath)).toEqual(before.bytes);
      expect(statSync(storePath).mtimeMs).toBe(before.mtime);
    };
  };
  const project = (name = 'tsconfig.json'): TypeScriptSemanticProject => {
    const { parsed } = parseTypeScriptCommandLine({
      parseOptions: {
        configPath: file(name),
        projectRootDir: path.dirname(file(name)),
      },
    });
    return {
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      admissionMode: 'coverage-bounded',
      configPath: file(name),
      fileNames: parsed.fileNames,
      options: parsed.options,
      projectReferences: parsed.projectReferences,
      workspaceSourceBoundary: createWorkspaceSourceBoundary(
        parsed.fileNames,
        undefined,
        readFixtureSourceCoverage([file(name)]),
      ),
    };
  };
  const execute = <T>(script: string): T => {
    write(
      'cache-runner.mjs',
      `
import {loadConfig} from ${JSON.stringify(moduleUrl('config/loader'))};
import {LiminaPreflightManager} from ${JSON.stringify(moduleUrl('preflight/manager'))};
import {createPreflightGenerationController} from ${JSON.stringify(moduleUrl('preflight/generation'))};
import {isRunGraphCheckImpl} from ${JSON.stringify(moduleUrl('graph-check/runner'))};
import {AnalysisObserver,runWithProfile} from ${JSON.stringify(moduleUrl('application/analysis/observability'))};
async function runCache(options={}) {
  const config=await loadConfig({configPath:${JSON.stringify(file('limina.config.mjs'))}});
  const events=[];
  const manager=new LiminaPreflightManager({config,analysisCache:options.cache==='read-only'?'read-only':options.cache!==false,forceAnalysisCache:options.force,metrics:{record:event=>events.push(event)}});
  try {
    if(options.materialize)await manager.ensureGeneratedArtifactsMaterialized();
    let graph=await manager.ensureGeneratedGraph();
    const isPassed=options.check ? await isRunGraphCheckImpl(config,{preflight:manager}) : true;
    if(!options.deferPublish)await manager.publishAnalysisCache();
    if(options.refresh) {
      createPreflightGenerationController(manager).startNextGeneration();
      graph=await manager.ensureGeneratedGraph();
      await manager.publishAnalysisCache();
    }
    const graphSnapshot=JSON.parse(JSON.stringify({
      manifest:graph.manifest,
      ownershipPlan:graph.ownershipPlan,
      edges:graph.dependencyEdges,
    }));
    return {graph:graphSnapshot,events,isPassed,ambiguities:manager.getFrameworkInferenceAmbiguities()};
  }finally{manager.dispose();}
}
async function profileGraph(options) {
  const observer=new AnalysisObserver('limina graph prepare',performance.now());
  observer.setRoot(${JSON.stringify(root)});
  const result=await runWithProfile(observer,()=>runCache(options));
  observer.stop(result.isPassed);
  return {...result,profile:observer.snapshot()};
}
${script}`,
    );
    const output = execFileSync(
      process.execPath,
      ['--import', tsxImportUrl(), file('cache-runner.mjs')],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    const lastLine = output.trim().split('\n').at(-1)!;
    return JSON.parse(lastLine);
  };
  const runCache = (options: RunCacheOptions = {}) =>
    execute<GraphRunResult>(
      `console.log(JSON.stringify(await runCache(${JSON.stringify(options)})));`,
    );
  const profileGraph = (options: RunCacheOptions = {}) =>
    execute<ProfiledGraphRunResult>(
      `console.log(JSON.stringify(await profileGraph(${JSON.stringify(options)})));`,
    );
  return {
    root,
    file,
    write,
    writeFiles,
    writeJson,
    readJson,
    updateJson,
    writeSolution,
    config,
    store,
    readSnapshot,
    captureStore,
    project,
    execute,
    runCache,
    profileGraph,
  };
}

type FullCacheFixture = ReturnType<typeof fixture>;

function fixtureCache(
  previous?: ConstructorParameters<typeof NativeAnalysisCache>[1],
): NativeAnalysisCache {
  return new NativeAnalysisCache('fixture', previous, 'fixture-config');
}

function readFixtureSnapshot(storePath: string) {
  return parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(storePath),
    'fixture',
  );
}

function cacheCount(result: GraphRunResult, kind: string): number {
  return result.events.find((event) => event.kind === kind)?.count ?? 0;
}

function expectRestoredFacts(result: GraphRunResult): void {
  expect(cacheCount(result, 'restoredContexts')).toBeGreaterThan(0);
  expect(cacheCount(result, 'graphBuilds')).toBeGreaterThan(0);
}

function expectZeroSemanticProgramsEvent(result: GraphRunResult): void {
  expect(result.events).toContainEqual(
    expect.objectContaining({ kind: 'semanticPrograms', count: 0 }),
  );
}

function expectNoSemanticProgramsBuilt(result: GraphRunResult): void {
  expect(
    result.events.some(
      (event) => event.kind === 'semanticPrograms' && (event.count ?? 0) > 0,
    ),
  ).toBe(false);
}

function expectWarmRestored(
  workspace: FullCacheFixture,
  referenceGraph: GraphRunResult['graph'],
  options?: RunCacheOptions,
): GraphRunResult {
  const warm = workspace.runCache(options);
  expect(warm.graph).toEqual(referenceGraph);
  expectRestoredFacts(warm);
  return warm;
}

function analyze(
  project: TypeScriptSemanticProject,
  previous?: NativeAnalysisCache,
) {
  const encoded =
    previous === undefined ? undefined : JSON.stringify(previous.snapshot());
  const snapshot =
    encoded === undefined
      ? undefined
      : parseAnalysisSnapshot(JSON.parse(encoded), 'fixture');
  if (previous !== undefined) expect(snapshot).toBeDefined();
  return analyzeWithCache(project, fixtureCache(snapshot));
}

function analyzeWithCache(
  project: TypeScriptSemanticProject,
  cache: NativeAnalysisCache,
) {
  const restored = cache.restoreContext(project);
  const context =
    restored ??
    createBoundedTypeScriptSemanticContext(project, { analysisCache: cache });
  const facts = project.fileNames.flatMap((file) =>
    context
      .getImportRecords(file)
      .map((record) => context.getDependencyFact(record)),
  );
  if ('dispose' in context && typeof context.dispose === 'function')
    context.dispose();
  return { cache, facts, restored: restored !== undefined };
}

describe('complete native restoration and R02 scope evidence', () => {
  it.each(['unchanged', 'new source root'] as const)(
    'restores the needed context after a producer handoff (%s)',
    async (change) => {
      const workspace = fixture();
      workspace.write(
        'tsconfig.consumer.json',
        '{"files":["src/value.d.ts"],"compilerOptions":{"noLib":true,"types":[]}}',
      );
      const consumerOnly = workspace.project('tsconfig.consumer.json');
      const seed = analyze(workspace.project()).cache;
      analyzeWithCache(consumerOnly, seed);
      const storeOptions = {
        identity: 'fixture',
        configVersion: 'fixture-config',
      };
      const writer = workspace.store(storeOptions);
      await writer.publish(seed);
      const prior = readFixtureSnapshot(writer.path);
      expect(prior).toBeDefined();
      if (change === 'new source root')
        workspace.write('src/added.ts', "export type { V } from './value.js';");
      const project = workspace.project();
      const producer = fixtureCache(prior);
      expect(analyzeWithCache(project, producer).restored).toBe(
        change === 'unchanged',
      );
      const candidate = workspace
        .store(storeOptions)
        .refresh(producer, 'producer-handoff');
      const consumer = fixtureCache(candidate);
      if (change === 'unchanged') {
        expect(
          consumer
            .restoreContext(consumerOnly)
            ?.hasSourceFile(workspace.file('src/value.d.ts')),
        ).toBe(true);
      } else {
        const source = workspace.file('src/added.ts');
        const restored = consumer.restoreContext(project);
        expect(restored?.hasSourceFile(source)).toBe(true);
        const [request] = restored!.getImportRecords(source);
        expect(
          restored!.resolveImportRecord(request!).target?.resolvedFileName,
        ).toBe(workspace.file('src/value.d.ts'));
      }
    },
  );

  it('selects current config-only ownership without creating a selection Program', async () => {
    const workspace = fixture();
    workspace.write('limina.config.mjs', 'export default {};');
    const config = await loadConfig({
      configPath: workspace.file('limina.config.mjs'),
    });
    const store = workspace.store({
      configPath: config.configPath,
      identity: 'fixture',
      configVersion: 'fixture-config',
    });
    const coldCache = fixtureCache(store.read());
    const cold = createAnalysisProviders(config, undefined, undefined, {
      analysisCache: coldCache,
    });
    try {
      await cold.buildGraph.getGraph();
      await store.publish(coldCache);
    } finally {
      cold.dispose();
    }
    const snapshot = readFixtureSnapshot(store.path);
    expect(snapshot).toBeDefined();
    const cache = fixtureCache(snapshot);
    const events: AnalysisMetricMeasurement[] = [];
    const warm = createAnalysisProviders(
      config,
      undefined,
      {
        record: (event) => {
          events.push(event);
        },
      },
      { analysisCache: cache },
    );
    try {
      expect(await warm.buildGraph.hasSvelteCheckProjects()).toBe(false);
      expect(cache.metrics.ownershipResolutions).toBe(1);
      expect(cache.metrics.restoredContexts).toBeGreaterThan(0);
      expect(cache.metrics.semanticPrograms).toBe(0);
      const boundedCreates = events
        .filter((event) => event.name === 'bounded-program-create')
        .reduce((count, event) => count + (event.count ?? 0), 0);
      expect(boundedCreates).toBe(0);
    } finally {
      warm.dispose();
    }
  });

  it('preserves native customConditions through restoration and invalidates changed conditions', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        exports: {
          '.': {
            browser: './src/browser.d.ts',
            default: './src/default.d.ts',
          },
        },
      }),
      'src/a.ts': "import { value } from 'fixture'; export { value };",
      'src/browser.d.ts': 'export declare const value: "browser";',
      'src/default.d.ts': 'export declare const value: "default";',
    });
    const setConditions = (conditions: string[]) =>
      workspace.updateJson<{ compilerOptions: Record<string, unknown> }>(
        'tsconfig.json',
        (current) => {
          current.compilerOptions.customConditions = conditions;
        },
      );
    setConditions(['browser']);
    const first = analyze(workspace.project());
    expect(first.facts[0]?.resolution.target?.resolvedFileName).toBe(
      workspace.file('src/browser.d.ts'),
    );
    const warm = analyze(workspace.project(), first.cache);
    expect(warm.restored).toBe(true);
    expect(warm.cache.metrics.semanticPrograms).toBe(0);
    expect(warm.facts).toEqual(first.facts);

    setConditions(['server']);
    const changed = analyze(workspace.project(), warm.cache);
    expect(changed.restored).toBe(false);
    expect(changed.cache.metrics.semanticPrograms).toBeGreaterThan(0);
    expect(changed.facts[0]?.resolution.target?.resolvedFileName).toBe(
      workspace.file('src/default.d.ts'),
    );
    const restored = analyze(workspace.project(), changed.cache);
    expect(restored.restored).toBe(true);
    expect(restored.cache.metrics.semanticPrograms).toBe(0);
    expect(restored.facts).toEqual(changed.facts);
  });

  it.each([ts.ModuleKind.NodeNext, ts.ModuleKind.Node16])(
    'restores normal mode %s before Program and invalidates a nearer scope even with an identical target',
    (module) => {
      const workspace = fixture();
      const baseProject = workspace.project();
      const project = {
        ...baseProject,
        options: {
          ...baseProject.options,
          module,
          moduleResolution:
            module === ts.ModuleKind.Node16
              ? ts.ModuleResolutionKind.Node16
              : ts.ModuleResolutionKind.NodeNext,
        },
      };
      const first = analyze(project);
      const clean = analyze(project, first.cache);
      expect(clean.restored).toBe(true);
      expect(clean.cache.metrics.semanticPrograms).toBe(0);
      expect(clean.facts).toEqual(first.facts);
      workspace.write('src/package.json', '{"type":"module"}');
      const dirty = analyze(project, clean.cache);
      expect(dirty.restored).toBe(false);
      expect(dirty.facts[0]?.resolution.target).toEqual(
        first.facts[0]?.resolution.target,
      );
      expect(dirty.facts[0]?.resolution.resolutionMode).not.toBe(
        first.facts[0]?.resolution.resolutionMode,
      );
      expect(dirty.facts.map(nativeFactMeaning)).toEqual(
        analyze(project).facts.map(nativeFactMeaning),
      );
      rmSync(workspace.file('src/package.json'));
      const afterRemove = analyze(project, dirty.cache);
      expect(afterRemove.facts.map(nativeFactMeaning)).toEqual(
        first.facts.map(nativeFactMeaning),
      );
    },
  );

  it('invalidates scope rebinding with identical content and timestamps', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'one.json': '{"type":"module"}',
      'two.json': '{"type":"module"}',
    });
    const same = Math.floor(
      statSync(workspace.file('one.json')).mtimeMs / 1000,
    );
    utimesSync(workspace.file('one.json'), same, same);
    utimesSync(workspace.file('two.json'), same, same);
    symlinkSync(workspace.file('one.json'), workspace.file('src/package.json'));
    const first = analyze(workspace.project());
    expect(analyze(workspace.project(), first.cache).restored).toBe(true);
    rmSync(workspace.file('src/package.json'));
    symlinkSync(workspace.file('two.json'), workspace.file('src/package.json'));
    const next = analyze(workspace.project(), first.cache);
    expect(next.restored).toBe(false);
    expect(next.cache.metrics.semanticPrograms).toBe(1);
    expect(next.facts[0]?.nativeEvidence?.origin.context.id).not.toBe(
      first.facts[0]?.nativeEvidence?.origin.context.id,
    );
  });
});

describe('physical type environments', () => {
  it.each([false, true])(
    'restores a shared pnpm member without scanning installed roots (explicit roots: %s)',
    (explicitRoots) => {
      const workspace = fixture();
      const pnpmVersion = '12.10.1';
      rmSync(workspace.file('package-lock.json'));
      workspace.writeFiles({
        'package.json': JSON.stringify({
          private: true,
          packageManager: `pnpm@${pnpmVersion}`,
        }),
        'pnpm-workspace.yaml': 'packages: [packages/*]\n',
        'pnpm-lock.yaml': 'opaque lock identity',
        'node_modules/.modules.yaml': `packageManager: pnpm@${pnpmVersion}\nvirtualStoreDir: .pnpm\n`,
        'node_modules/.pnpm/types/node_modules/@types/pkg/index.d.ts':
          'declare const installed: string;',
        'packages/member/package.json': '{"name":"member","private":true}',
        'packages/member/src/a.ts':
          "import type { V } from '../../../src/value.js'; export type T = V;",
        'packages/member/tsconfig.json': JSON.stringify({
          compilerOptions: {
            noLib: true,
            types: ['pkg'],
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            ...(explicitRoots && {
              typeRoots: ['./node_modules/@types', '../../node_modules'],
            }),
          },
          include: ['src/**/*.ts'],
        }),
      });
      mkdirSync(workspace.file('packages/member/node_modules/@types'), {
        recursive: true,
      });
      symlinkSync(
        workspace.file('node_modules/.pnpm/types/node_modules/@types/pkg'),
        workspace.file('packages/member/node_modules/@types/pkg'),
        'junction',
      );
      const memberProject = () =>
        workspace.project('packages/member/tsconfig.json');
      const first = analyze(memberProject());
      const warm = analyze(memberProject(), first.cache);
      expect(warm.restored).toBe(true);
      expect(warm.cache.metrics.semanticPrograms).toBe(0);
      expect(warm.cache.metrics.localRootScans ?? 0).toBe(0);
      expect(warm.facts).toEqual(first.facts);
      workspace.write(
        'node_modules/.pnpm/types/node_modules/@types/pkg/package.json',
        '{"name":"@types/pkg","version":"2.0.0"}',
      );
      const changed = analyze(memberProject(), warm.cache);
      expect(changed.restored).toBe(false);
      expect(analyze(memberProject(), changed.cache).restored).toBe(true);
    },
  );

  it('checks explicit directives without scanning unused type roots when automatic types are disabled', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...declarationGovernanceCompilerOptions,
          typeRoots: ['./first', './second'],
        },
        files: ['src/a.ts'],
      }),
      'src/a.ts': '/// <reference types="probe" />\nexport type T = Probe;',
      'second/probe/index.d.ts': 'type Probe = string;',
    });
    const selected = (cache: NativeAnalysisCache) =>
      Object.values(cache.contexts).flatMap(
        (context) =>
          context.native?.snapshot.resolutions.map(
            (row) => row.target?.lexicalPath,
          ) ?? [],
      );
    const seed = analyze(workspace.project());
    expect(selected(seed.cache)).toContain(
      workspace.file('second/probe/index.d.ts'),
    );
    workspace.write('second/unrelated/index.d.ts', 'type Unrelated = true;');
    const warm = analyze(workspace.project(), seed.cache);
    expect(warm.restored).toBe(true);
    expect(warm.cache.metrics.localRootScans ?? 0).toBe(0);
    workspace.write('first/probe/index.d.ts', 'type Probe = number;');
    const changed = analyze(workspace.project(), warm.cache);
    expect(changed.restored).toBe(false);
    expect(selected(changed.cache)).toContain(
      workspace.file('first/probe/index.d.ts'),
    );
  });

  it('observes inherited paths, backdated additions, renames, touches and missing versus empty', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'base/tsconfig.json':
        '{"compilerOptions":{"typeRoots":["../types","../missing"]}}',
      'tsconfig.json':
        '{"extends":"./base/tsconfig.json","compilerOptions":{"noLib":true,"module":"NodeNext","moduleResolution":"NodeNext"},"include":["src/**/*.ts"]}',
      'types/pkg/index.d.ts': 'declare module "global-test" {}',
    });
    const first = analyze(workspace.project());
    expect(
      Object.values(first.cache.contexts)[0]?.environment.effectiveTypeRoots,
    ).toEqual([workspace.file('types'), workspace.file('missing')]);
    expect(analyze(workspace.project(), first.cache).restored).toBe(true);
    workspace.write('types/unconsumed.txt', 'unconsumed');
    utimesSync(workspace.file('types/unconsumed.txt'), 1, 1);
    const added = analyze(workspace.project(), first.cache);
    expect(added.restored).toBe(false);
    renameSync(
      workspace.file('types/unconsumed.txt'),
      workspace.file('types/renamed.txt'),
    );
    const renamed = analyze(workspace.project(), added.cache);
    expect(renamed.restored).toBe(false);
    utimesSync(workspace.file('types/renamed.txt'), 2, 2);
    const touched = analyze(workspace.project(), renamed.cache);
    expect(touched.restored).toBe(false);
    mkdirSync(workspace.file('missing'));
    expect(analyze(workspace.project(), touched.cache).restored).toBe(false);
  });

  it('scans structure and rejects failures while preserving the declared metadata blindspot', () => {
    const workspace = fixture();
    workspace.write('types/pkg/a.d.ts', 'old');
    const file = workspace.file('types/pkg/a.d.ts');
    const before = Math.floor(statSync(file).mtimeMs / 1000);
    utimesSync(file, before, before);
    const hash = directoryFingerprint(workspace.file('types'));
    writeFileSync(file, 'new');
    utimesSync(file, before, before);
    expect(directoryFingerprint(workspace.file('types'))).toBe(hash);
    renameSync(file, workspace.file('types/pkg/b.d.ts'));
    expect(directoryFingerprint(workspace.file('types'))).not.toBe(hash);
    symlinkSync(workspace.file('types'), workspace.file('types/pkg/cycle'));
    expect(() => directoryFingerprint(workspace.file('types'))).toThrow(
      'Cyclic',
    );
  });
});

describe('R03 evaluation, own data and namespace validity', () => {
  it('reuses graph facts after reevaluating scheduling concurrency in the same configuration module', () => {
    const workspace = fixture();
    workspace.write(
      'limina.config.mjs',
      `export default {
      scope:{checkers:{tsc:{include:['tsconfig.json']}}},
      concurrency:{checkerTypecheck:Number(process.env.LIMINA_TEST_CONCURRENCY ?? 1)}
    };`,
    );
    const [first, changed] = workspace.execute<GraphRunResult[]>(`
      process.env.LIMINA_TEST_CONCURRENCY='1'; const first=await runCache();
      process.env.LIMINA_TEST_CONCURRENCY='2'; const changed=await runCache();
      console.log(JSON.stringify([first,changed]));`);
    expect(changed.graph).toEqual(first.graph);
    expectRestoredFacts(changed);
    expectZeroSemanticProgramsEvent(changed);
  });

  it('rebuilds the entire analysis model on policy changes and restores equal configuration without publishing', async () => {
    const workspace = fixture();
    workspace.updateJson('tsconfig.json', (current) => {
      current.liminaOptions = { graphRules: ['runtime'] };
    });
    workspace.writeFiles({
      'src/a.ts': "import fs from 'node:fs'; export const result = fs;",
      'limina.config.mjs': `export default {scope: {checkers:{tsc:{include:['tsconfig.json']}}},
graph:{rules:{runtime:process.env.LIMINA_CONFIG_DENIED === 'yes' ? {deny:{deps:[{name:'node:*',reason:'runtime policy'}]}} : {}}}};`,
    });
    const [first, changed, uncached, clean] = workspace.execute<
      GraphRunResult[]
    >(`
      const evaluate=async(deny,cache)=>{process.env.LIMINA_CONFIG_DENIED=deny?'yes':'no';return runCache({check:true,cache});};
      console.log(JSON.stringify([await evaluate(false,true),await evaluate(true,true),await evaluate(true,false),await evaluate(true,true)]));`);
    expect(first.isPassed).toBe(true);
    expect(changed.isPassed).toBe(false);
    expect(changed.isPassed).toBe(uncached.isPassed);
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'factHits', count: 0 }),
    );
    expect(cacheCount(changed, 'restoredContexts')).toBe(0);
    expect(clean.isPassed).toBe(false);
    expectZeroSemanticProgramsEvent(clean);
    expectRestoredFacts(clean);
    expect(clean.events).toContainEqual(
      expect.objectContaining({ kind: 'unchanged', count: 1 }),
    );
  });

  it.each([
    { loader: 'native', extension: 'mjs' },
    { loader: 'tsx', extension: 'mjs' },
    { loader: 'native', extension: 'cjs' },
    { loader: 'tsx', extension: 'cjs' },
  ] as const)(
    'evaluates load-time data and transitive modules with $loader/$extension in independent processes',
    async ({ loader, extension }) => {
      const workspace = fixture();
      const isCommonJs = extension === 'cjs';
      workspace.writeFiles({
        [`policy.${extension}`]: isCommonJs
          ? 'exports.policy = process.env.LIMINA_CACHE_TEST_POLICY;'
          : 'export const policy = process.env.LIMINA_CACHE_TEST_POLICY;',
        [`limina.config.${extension}`]: isCommonJs
          ? 'const { policy } = require("./policy.cjs"); module.exports = { pipelines: { [policy]: [] } };'
          : 'import { policy } from "./policy.mjs"; export default {pipelines: { [policy]: [] }};',
        'runner.mjs': `import {loadConfig} from ${JSON.stringify(moduleUrl('config/loader'))};
const options = ${JSON.stringify({ configPath: workspace.file(`limina.config.${extension}`), configLoader: loader })};
const config=await loadConfig(options);
console.log(JSON.stringify([config.pipelines,Object.isFrozen(config.pipelines)]));`,
      });
      const evaluate = (policy: string) => {
        const output = execFileSync(
          process.execPath,
          ['--import', tsxImportUrl(), workspace.file('runner.mjs')],
          {
            encoding: 'utf8',
            env: { ...process.env, LIMINA_CACHE_TEST_POLICY: policy },
          },
        );
        return JSON.parse(output.trim());
      };
      expect(evaluate('first')).toEqual([{ first: [] }, true]);
      expect(evaluate('second')).toEqual([{ second: [] }, true]);
      rmSync(workspace.file(`policy.${extension}`));
      workspace.write(
        `limina.config.${extension}`,
        isCommonJs ? 'module.exports = {};' : 'export default {};',
      );
      expect(evaluate('third')).toEqual([null, true]);
    },
  );

  it('owns nested pure data and cannot make callbacks equal by dropping functions', () => {
    const original = { rules: ['old'], callback: () => 'one' };
    const captured = captureInvocationData(original);
    original.rules.push('new');
    expect(captured.rules).toEqual(['old']);
    expect(invocationDataVersion(captured.rules)).toBeDefined();
    expect(invocationDataVersion(captured)).toBeUndefined();
    expect(captured.callback()).toBe('one');
    expect(invocationDataVersion({ value: null })).not.toBe(
      invocationDataVersion({}),
    );
    const arrayWithCallback = Object.assign(['first'], {
      callback: original.callback,
    });
    const ownArray = captureInvocationData(arrayWithCallback);
    expect(ownArray.callback()).toBe('one');
    expect(invocationDataVersion(ownArray)).toBeUndefined();
    expect(
      invocationDataVersion(Object.assign(['first'], { policy: 'deny' })),
    ).toBeUndefined();
    expect(invocationDataVersion(['first', 'second'])).not.toBe(
      invocationDataVersion(['second', 'first']),
    );
  });

  it('versions pure-data enumeration changes that change active checkers', () => {
    const configs = [false, true].map((enumerable) =>
      captureInvocationData({
        scope: {
          checkers: Object.defineProperty({}, 'tsc', {
            enumerable,
            value: { include: ['special/**/tsconfig.json'] },
          }),
        },
      }),
    );
    expect(
      configs.map((config) =>
        getActiveCheckers(config).map((checker) => checker.name),
      ),
    ).toEqual([[], ['tsc']]);
    const versions = configs.map(invocationDataVersion);
    expect(versions.every((version) => version !== undefined)).toBe(true);
    expect(versions[0]).not.toBe(versions[1]);
    expect(invocationDataVersion(captureInvocationData(configs[1]))).toBe(
      versions[1],
    );
  });

  it('retains executable proxy and array behavior without granting a pure-data version', () => {
    let current = 'first';
    const proxy = new Proxy(
      { value: 'first' },
      {
        get(target, key) {
          return key === 'value' ? current : Reflect.get(target, key);
        },
      },
    );
    class RuntimeEntries extends Array<string> {
      override [Symbol.iterator](): ArrayIterator<string> {
        return [current][Symbol.iterator]();
      }
    }
    const entries = new RuntimeEntries('first');
    const captured = captureInvocationData({ proxy, entries });
    current = 'second';
    expect(captured.proxy.value).toBe('second');
    expect([...captured.entries]).toEqual(['second']);
    expect(invocationDataVersion(captured.proxy)).toBeUndefined();
    expect(invocationDataVersion(captured.entries)).toBeUndefined();
    expect(invocationDataVersion(captured)).toBeUndefined();
  });

  it.each([false, true])(
    'keeps a legal continuing callback cold without overwriting a prior pure-data model (force: %s)',
    async (forceAnalysisCache) => {
      const workspace = fixture();
      const seed = new LiminaPreflightManager({
        config: workspace.config,
        analysisCache: true,
      });
      await seed.ensureGeneratedGraph();
      await seed.publishAnalysisCache();
      seed.dispose();
      const expectStoreUnchanged = workspace.captureStore();
      let environment = 'node';
      const config = {
        ...workspace.config,
        package: {
          entries: [
            {
              name: 'fixture',
              outDir: 'dist',
              boundary: { environment: () => environment },
            },
          ],
        },
      };
      for (const value of ['node', 'browser']) {
        environment = value;
        const events: { kind?: string; count?: number }[] = [];
        const manager = new LiminaPreflightManager({
          config,
          analysisCache: true,
          forceAnalysisCache,
          metrics: {
            record: (event) => {
              events.push(event);
            },
          },
        });
        try {
          await manager.ensureGeneratedGraph();
          await manager.publishAnalysisCache();
          expect(config.package.entries[0]?.boundary.environment()).toBe(value);
          expect(
            events.find((event) => event.kind === 'semanticPrograms')?.count,
          ).toBeGreaterThan(0);
          expect(
            events.find((event) => event.kind === 'graphBuilds')?.count,
          ).toBeGreaterThan(0);
          expect(events).toContainEqual(
            expect.objectContaining({ kind: 'factHits', count: 0 }),
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: 'fallback-configuration-version-unknown',
              count: 1,
            }),
          );
          expectStoreUnchanged();
        } finally {
          manager.dispose();
        }
      }
    },
  );
});

function moduleProjectionResolverCalls(profile: AnalysisProfile): number {
  return profile.metrics
    .filter(
      ({ key }) => key === 'cache.generated-module-projection.resolve.calls',
    )
    .reduce((sum, { value }) => sum + value, 0);
}

const moduleProjectionDiskHit = expect.objectContaining({
  layer: 'generated-module-projection',
  stage: 'adoption',
  outcome: 'adopted',
  origin: 'prior-disk',
});

it('restores generated module resolutions from disk until a resolver input changes', () => {
  const manifest = 'node_modules/dep/package.json';
  const workspace = fixture({
    ...defaultFixtureFiles,
    'src/a.ts': "export { value } from 'dep';",
    [manifest]: '{"name":"dep","types":"index.d.ts","version":"1.0.0"}',
    'node_modules/dep/index.d.ts': 'export declare const value: 1;',
  });
  const cold = workspace.profileGraph({ materialize: true });
  expect(moduleProjectionResolverCalls(cold.profile)).toBeGreaterThan(0);
  expect(cold.profile.decisions).not.toContainEqual(moduleProjectionDiskHit);
  const warm = workspace.profileGraph({ materialize: true });
  expect(warm.graph.manifest).toEqual(cold.graph.manifest);
  expect(moduleProjectionResolverCalls(warm.profile)).toBe(0);
  expect(warm.profile.decisions).toContainEqual(moduleProjectionDiskHit);

  const stamp = statSync(workspace.file(manifest));
  workspace.write(
    manifest,
    '{"name":"dep","types":"index.d.ts","version":"1.0.1"}',
  );
  utimesSync(workspace.file(manifest), stamp.atime, stamp.mtime);

  const changed = workspace.profileGraph({ materialize: true });
  expect(changed.graph.manifest).toEqual(cold.graph.manifest);
  expect(moduleProjectionResolverCalls(changed.profile)).toBeGreaterThan(0);
  expect(changed.profile.decisions).not.toContainEqual(moduleProjectionDiskHit);
  expect(changed.profile.decisions).toContainEqual(
    expect.objectContaining({
      layer: 'generated-module-projection',
      stage: 'admission',
      outcome: 'rejected',
      causes: [{ code: 'module-projection-input-changed' }],
    }),
  );
}, 60_000);

it('restores source and both generated outputs after a managed artifact build', () => {
  const compilerOptions = {
    target: 'ES2020',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    lib: ['es5'],
    types: [],
    strict: true,
  };
  const projectConfig = (sourceFile: string, outputDirectory: string) =>
    JSON.stringify({
      compilerOptions,
      files: [sourceFile],
      liminaOptions: {
        outputs: { target: 'ES2020', rootDir: 'src', outDir: outputDirectory },
      },
    });
  const workspace = fixture({
    'package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      packageManager: 'pnpm@12.10.1',
    }),
    'pnpm-workspace.yaml': 'packages: ["."]',
    'limina.config.mjs': defaultFixtureFiles['limina.config.mjs'],
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.app.json' },
        { path: './tsconfig.provider.json' },
      ],
    }),
    'tsconfig.app.json': projectConfig('src/app.ts', 'out/app'),
    'tsconfig.provider.json': projectConfig('src/model.d.ts', 'out/provider'),
    'src/app.ts':
      'import type { Managed } from "./model.js";\nimport type { Outside } from "outside-model";\nexport type Answer = [Managed, Outside];\n',
    'src/model.d.ts': 'export type Managed = 1;\n',
    'node_modules/outside-model/package.json':
      '{"name":"outside-model","type":"module","types":"./index.d.ts"}',
    'node_modules/outside-model/index.d.ts': 'export type Outside = 1;\n',
  });
  symlinkSync(
    path.dirname(moduleRequire.resolve('typescript/package.json')),
    workspace.file('node_modules/typescript'),
    'junction',
  );
  const cold = workspace.profileGraph({ materialize: true });
  expect(moduleProjectionResolverCalls(cold.profile)).toBeGreaterThan(0);

  execFileSync(
    process.execPath,
    [
      '--import',
      tsxImportUrl(),
      fileURLToPath(new URL('../cli.ts', import.meta.url)),
      'build',
      'tsconfig.app.json',
    ],
    { cwd: workspace.root, encoding: 'utf8' },
  );
  const declaration = workspace.file('out/app/app.d.ts');
  const emitted = readFileSync(declaration, 'utf8');
  expect(emitted).toContain('export type Answer = [Managed, Outside];');
  expect(readFileSync(workspace.file('out/provider/model.d.ts'), 'utf8')).toBe(
    'export type Managed = 1;\n',
  );

  const { profile } = workspace.profileGraph({ materialize: true });
  const contextRoles = new Map(
    profile.contexts.map(({ id, role }) => [id, role]),
  );
  const work = new Map(profile.work.map((row) => [row.id, row]));
  const roleOf = (scope: (typeof profile.work)[number]['scope']) =>
    scope[0] === 'context' ? contextRoles.get(scope[1]) : undefined;
  const programs = profile.work.filter(
    ({ end }) => end === 'computed' || end === 'performed',
  );
  const nativePrograms = (role: string) =>
    programs.filter(
      ({ op, scope }) =>
        op === 'native-program-create' && roleOf(scope) === role,
    ).length;
  expect([
    nativePrograms('locked'),
    nativePrograms('declaration-candidate'),
    nativePrograms('output-projection'),
    programs.filter(({ op }) => op === 'library-selection-program-create')
      .length,
  ]).toEqual([0, 0, 0, 0]);
  const restoredRoles = profile.decisions.flatMap((decision) => {
    if (decision.layer !== 'native-context' || decision.origin !== 'prior-disk')
      return [];
    const scope = work.get(decision.work)?.scope;
    return scope === undefined ? [] : [[roleOf(scope), decision.subject]];
  });
  expect(restoredRoles).toEqual(
    expect.arrayContaining([
      ['locked', 'tsconfig.app.json'],
      ['locked', 'tsconfig.provider.json'],
      ['output-projection', 'tsconfig.app.json'],
      ['output-projection', 'tsconfig.provider.json'],
    ]),
  );
  expect(profile.decisions).toContainEqual(moduleProjectionDiskHit);
  expect(moduleProjectionResolverCalls(profile)).toBe(0);
  expect(readFileSync(declaration, 'utf8')).toBe(emitted);
}, 60_000);

it('restores valid analysis facts in standalone limina build without seeding or mutating the persistent snapshot', () => {
  const workspace = fixture({
    ...defaultFixtureFiles,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        target: 'ES2020',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['es5'],
        types: [],
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
      liminaOptions: {
        outputs: { target: 'ES2020', outDir: 'dist', rootDir: 'src' },
      },
    }),
  });
  mkdirSync(workspace.file('node_modules'), { recursive: true });
  symlinkSync(
    path.dirname(moduleRequire.resolve('typescript/package.json')),
    workspace.file('node_modules/typescript'),
    'junction',
  );
  const runStandaloneCli = (command: string, cliArguments: readonly string[]) =>
    workspace.execute<{ exitCode: number; profile: AnalysisProfile }>(`
import {executeCli} from ${JSON.stringify(moduleUrl('cli'))};
process.chdir(${JSON.stringify(workspace.root)});
const observer = new AnalysisObserver(${JSON.stringify(command)}, performance.now());
observer.setRoot(${JSON.stringify(workspace.root)});
await runWithProfile(observer, () => executeCli(['node', 'limina', ...${JSON.stringify(cliArguments)}]));
const exitCode = Number(process.exitCode ?? 0);
process.exitCode = 0;
observer.stop(exitCode === 0);
console.log(JSON.stringify({ exitCode, profile: observer.snapshot() }));
`);

  const coldBuild = runStandaloneCli('limina build', [
    'build',
    'tsconfig.json',
  ]);
  expect(coldBuild.exitCode).toBe(0);
  expect(coldBuild.profile.invocation.cachePolicy).toBe('read-only');
  expect(existsSync(workspace.file('dist/a.js'))).toBe(true);
  expect(existsSync(workspace.store().path)).toBe(false);

  const prepared = runStandaloneCli('limina graph prepare', [
    'graph',
    'prepare',
  ]);
  expect(prepared.exitCode).toBe(0);
  const assertStoreUnchanged = workspace.captureStore();
  rmSync(workspace.file('dist'), { recursive: true, force: true });

  const warmBuild = runStandaloneCli('limina build', [
    'build',
    'tsconfig.json',
  ]);
  expect(warmBuild.exitCode).toBe(0);
  expect(warmBuild.profile.invocation.cachePolicy).toBe('read-only');
  expect(existsSync(workspace.file('dist/a.js'))).toBe(true);
  expect(
    warmBuild.profile.work.filter(
      ({ end, op }) =>
        op === 'native-program-create' &&
        (end === 'computed' || end === 'performed'),
    ),
  ).toEqual([]);
  expect(warmBuild.profile.decisions).toContainEqual(
    expect.objectContaining({
      layer: 'native-context',
      origin: 'prior-disk',
    }),
  );
  assertStoreUnchanged();
}, 60_000);

describe('persistent Native conditional self-references', () => {
  const consumerAdoption = expect.objectContaining({
    layer: 'native-context',
    stage: 'adoption',
    outcome: 'adopted',
    origin: 'prior-disk',
    subject: 'app/tsconfig.json',
  });

  function expectMaterializedReferences(
    workspace: FullCacheFixture,
    modes: readonly ConditionalReferenceMode[],
  ): void {
    const manifest = workspace.readJson<GeneratedTsconfigGraphManifest>(
      '.limina/manifest.json',
    );
    const mapping = manifest.checkers.tsc!.sourceToDts;
    const references = (source: string) => {
      const config = workspace.file(mapping[source]!);
      const parsed = ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(
              ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
            );
          },
        },
      )!;
      expect(parsed.errors).toEqual([]);
      return (parsed.projectReferences ?? [])
        .map(({ path: referencePath }) => normalizeAbsolutePath(referencePath))
        .sort(compareCodeUnits);
    };
    expect(references('app/tsconfig.json')).toEqual(
      modes
        .map((mode) =>
          workspace.file(mapping[conditionalProviders[mode].config]!),
        )
        .sort(compareCodeUnits),
    );
    for (const { config } of Object.values(conditionalProviders)) {
      expect(references(config)).toEqual([]);
    }
  }

  it('restores both conditional self-reference occurrences to erased generated configs', () => {
    const modes = ['require', 'import'] as const;
    const workspace = fixture(conditionalReferenceFiles(modes));
    const cold = workspace.profileGraph({ materialize: true });
    expectConditionalReferenceEdges(cold.graph.edges, workspace.file, modes);
    expectMaterializedReferences(workspace, modes);

    expect(statSync(workspace.store().path).isFile()).toBe(true);
    rmSync(workspace.file('.limina/tsconfig'), { recursive: true });
    rmSync(workspace.file('.limina/manifest.json'));

    const warm = workspace.profileGraph({ materialize: true });
    expect(warm.profile.decisions).toContainEqual(consumerAdoption);
    expectZeroSemanticProgramsEvent(warm);
    expectConditionalReferenceEdges(warm.graph.edges, workspace.file, modes);
    expectMaterializedReferences(workspace, modes);
  }, 60_000);

  it('rebuilds a consumer when its conditional self-reference switches resolution mode', () => {
    const workspace = fixture(conditionalReferenceFiles(['require']));
    const cold = workspace.profileGraph({ materialize: true });
    expectConditionalReferenceEdges(cold.graph.edges, workspace.file, [
      'require',
    ]);
    expectMaterializedReferences(workspace, ['require']);

    workspace.write(
      'app/index.ts',
      conditionalReferenceFiles(['import'])['app/index.ts']!,
    );
    const changed = workspace.profileGraph({ materialize: true });
    expect(changed.profile.decisions).not.toContainEqual(consumerAdoption);
    expect(changed.events).toContainEqual(
      expect.objectContaining({
        name: 'analysis-cache',
        kind: 'context-rebuilt',
        provider: 'typescript',
        context: workspace.file('app/tsconfig.json'),
      }),
    );
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expectConditionalReferenceEdges(changed.graph.edges, workspace.file, [
      'import',
    ]);
    expectMaterializedReferences(workspace, ['import']);
  }, 60_000);
});

it('stops at a linked declaration outside the regions and expands its in-region replacement', () => {
  const workspace = fixture();
  const dependency = fixture();
  const declarations = {
    'vendor/index.d.ts': "export type { V } from './detail.js';",
    'vendor/detail.d.ts': 'export type V = number;',
  };
  dependency.writeFiles(declarations);
  workspace.writeFiles({
    ...declarations,
    'src/a.ts': "export type { V } from 'vendor';",
  });
  mkdirSync(workspace.file('node_modules'), { recursive: true });
  const link = workspace.file('node_modules/vendor');
  symlinkSync(dependency.file('vendor'), link, 'junction');
  const targets = () =>
    Object.values(workspace.readSnapshot().contexts)
      .flatMap((context) => context.native?.snapshot.resolutions ?? [])
      .map((resolution) => resolution.target?.lexicalPath);
  const cold = workspace.runCache();
  expect(targets()).toContain(dependency.file('vendor/index.d.ts'));
  const snapshots = Object.values(workspace.readSnapshot().contexts).flatMap(
    (context) => context.native?.snapshot ?? [],
  );
  const external = snapshots
    .flatMap((snapshot) => snapshot.resolutions)
    .find(
      (resolution) =>
        resolution.target?.lexicalPath === dependency.file('vendor/index.d.ts'),
    );
  expect(external?.compilerLoad).toBe('attempted');
  expect(snapshots.flatMap((snapshot) => snapshot.completeness)).toContainEqual(
    expect.objectContaining({
      entryId: external?.requestId,
      state: 'proven-stop',
      stopReason: 'outside-declaration-region',
    }),
  );
  expect(targets()).not.toContain(dependency.file('vendor/detail.d.ts'));
  dependency.write('vendor/detail.d.ts', 'export type V = string;');
  expectWarmRestored(workspace, cold.graph);
  rmSync(link);
  symlinkSync(workspace.file('vendor'), link, 'junction');
  workspace.runCache();
  expect(targets()).toContain(workspace.file('vendor/detail.d.ts'));
});

function nestedPackageFixture() {
  const workspace = fixture();
  rmSync(workspace.file('package-lock.json'));
  workspace.writeFiles({
    'limina.config.mjs':
      'export default {scope:{regions:{extendNestedPackageScopes:true},checkers:{tsc:{include:["**/tsconfig.json"]}}}};',
    'src/inner/index.ts': 'export const inner = 1;',
  });
  const seed = workspace.runCache();
  const options = { module: 'NodeNext', noLib: true, types: [] };
  function addNestedProject() {
    workspace.write('src/inner/package.json', '{}');
    workspace.writeJson('tsconfig.json', {
      compilerOptions: options,
      files: ['src/a.ts', 'src/value.d.ts'],
    });
    workspace.writeJson('src/inner/tsconfig.json', {
      compilerOptions: options,
      files: ['index.ts'],
    });
    return workspace.profileGraph();
  }
  return { workspace, seed, addNestedProject, options };
}

function expectPackageScopeInvalidations(profile: AnalysisProfile): void {
  const invalidations = profile.decisions
    .filter(
      (decision) =>
        decision.layer === 'package-scope' &&
        decision.stage === 'admission' &&
        decision.outcome === 'rejected',
    )
    .map(({ subject, causes }) => [subject, causes?.[0].code]);
  expect(invalidations).toEqual(
    expect.arrayContaining([
      ['tsconfig.json', 'package-scope-containing-boundary-changed'],
      ['src/inner/tsconfig.json', 'package-scope-binding-changed'],
    ]),
  );
}

it('rejects restored source roots that cross a new package boundary', () => {
  const { workspace } = nestedPackageFixture();
  expectRestoredFacts(workspace.runCache());
  const expectUnchangedStore = workspace.captureStore();
  workspace.write('src/inner/package.json', '{}');
  expect(() => workspace.runCache()).toThrow(
    /crosses its nearest package.json scope/u,
  );
  expectUnchangedStore();
}, 60_000);

it('revalidates the containing scope when a manifest shadows a source subtree', () => {
  const { workspace, addNestedProject } = nestedPackageFixture();
  const warm = addNestedProject();
  expectPackageScopeInvalidations(warm.profile);
  const cold = workspace.runCache({ cache: false });
  expect(graphMeaning(warm.graph)).toEqual(graphMeaning(cold.graph));
  const bindings = workspace.readSnapshot().header.packageScopes;
  expect(bindings.configs[workspace.file('src/inner/tsconfig.json')]).toEqual({
    role: 'source',
    scope: workspace.file('src/inner/package.json'),
  });
  const innerProject = warm.profile.projects.find(
    (project) => project.path === 'src/inner/tsconfig.json',
  );
  expect(innerProject).toBeDefined();
  for (const event of [
    'configs-scanned',
    'configs-bound',
    'configs-invalidated',
  ])
    expect(warm.profile.metrics).toContainEqual({
      key: `cache.package-scope.${event}`,
      scope: ['project', innerProject?.id],
      value: 1,
      kind: 'counter',
      unit: 'items',
    });
}, 60_000);

it('revalidates the containing scope when a manifest releases a source subtree', () => {
  const { workspace, seed, addNestedProject, options } = nestedPackageFixture();
  addNestedProject();
  rmSync(workspace.file('src/inner/package.json'));
  rmSync(workspace.file('src/inner/tsconfig.json'));
  workspace.writeJson('tsconfig.json', {
    compilerOptions: options,
    include: ['src/**/*'],
  });
  const reflow = workspace.profileGraph();
  expectPackageScopeInvalidations(reflow.profile);
  expect(reflow.profile.projects.map(({ path: p }) => p)).not.toContain(
    'src/inner/tsconfig.json',
  );
  expect(reflow.graph.edges).toEqual(seed.graph.edges);
  const clean = workspace.runCache({ cache: false });
  expect(graphMeaning(reflow.graph)).toEqual(graphMeaning(clean.graph));
  expect(
    workspace.readSnapshot().header.packageScopes.manifests[
      workspace.file('src/inner/package.json')
    ],
  ).toBeUndefined();
}, 60_000);

function solutionRetirementFixture() {
  const workspace = fixture();
  const leaf = 'retired/tsconfig.leaf.json';
  const active = 'active/tsconfig.leaf.json';
  const compilerOptions = { noLib: true, types: [], module: 'NodeNext' };
  const setActive = (base?: string) =>
    workspace.writeJson(active, {
      ...(base !== undefined && { extends: `../${base}` }),
      compilerOptions,
      files: ['entry.ts', 'value.ts'],
    });
  const setLeaf = (isStrict: boolean) =>
    workspace.writeJson(leaf, {
      compilerOptions: { ...compilerOptions, strict: isStrict },
      files: ['value.ts'],
    });
  setLeaf(false);
  workspace.writeFiles({
    'retired/value.ts': 'export const retired = 1;',
    'active/value.ts': 'export const active = 1;',
    'active/entry.ts': 'export { active } from "./value.js";',
  });
  return {
    ...workspace,
    active,
    leaf,
    setActive,
    setLeaf,
    store: workspace.store(),
  };
}

describe('retirement of graph config inputs', () => {
  it.each(['solution leaf', 'extends ancestor'] as const)(
    'reuses analysis facts when an unconsumed %s changes',
    (kind) => {
      const workspace = solutionRetirementFixture();
      const ancestor = '00-config/base.json';
      const retiredPath = kind === 'solution leaf' ? workspace.leaf : ancestor;
      const setAncestor = (isStrict: boolean) =>
        workspace.writeJson(ancestor, {
          compilerOptions: { strict: isStrict },
        });
      setAncestor(false);
      workspace.setActive(kind === 'extends ancestor' ? ancestor : undefined);
      workspace.writeSolution(
        kind === 'solution leaf'
          ? [workspace.active, workspace.leaf]
          : [workspace.active],
      );
      workspace.runCache();
      const cold = readStoredAnalysisSnapshot(workspace.store.path);
      const receipt = JSON.stringify([
        'physical',
        'config-mtime',
        workspace.file(retiredPath),
      ]);
      expect(cold.inputs[receipt]).toBeDefined();

      if (kind === 'solution leaf') workspace.writeSolution([workspace.active]);
      else workspace.setActive();
      const current = workspace.runCache();
      const index = readFileSync(workspace.store.path);
      const stored = readStoredAnalysisSnapshot(workspace.store.path);

      if (kind === 'solution leaf') workspace.setLeaf(true);
      else setAncestor(true);
      const restored = workspace.runCache();
      expectRestoredFacts(restored);
      expect(cacheCount(restored, 'semanticPrograms')).toBe(0);
      expect(cacheCount(restored, 'resolverCalls')).toBe(0);
      expect(
        restored.events.find(
          ({ kind: eventKind }) => eventKind === 'resolvedConfigParses',
        )?.count,
      ).toBeLessThanOrEqual(2);
      expect(graphMeaning(restored.graph)).toEqual(graphMeaning(current.graph));
      expect(readFileSync(workspace.store.path)).toEqual(index);
      expect(stored.inputs[receipt]).toBeUndefined();
    },
    60_000,
  );

  it('keeps a retired leaf live through extends and resolves its ownership when it re-enters the solution', () => {
    const workspace = solutionRetirementFixture();
    workspace.setActive(workspace.leaf);
    workspace.writeSolution([workspace.active, workspace.leaf]);
    const cold = workspace.runCache();
    expect(cacheCount(cold, 'resolverCalls')).toBeGreaterThan(0);

    workspace.writeSolution([workspace.active]);
    const retired = workspace.runCache();
    expect(cacheCount(retired, 'resolverCalls')).toBe(0);

    workspace.setLeaf(true);
    const changed = workspace.runCache();
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'graphBuilds', count: 1 }),
    );
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'ownershipResolutions', count: 1 }),
    );

    workspace.writeSolution([workspace.active, workspace.leaf]);
    const reentered = workspace.runCache();
    expect(cacheCount(reentered, 'ownershipResolutions')).toBe(2);
    expect(reentered.graph.manifest).toEqual(cold.graph.manifest);
  }, 60_000);
});

function frameworkBindingFixture(checker: 'astro' | 'svelte-check') {
  const workspace = fixture();
  const packages: [string, string][] =
    checker === 'astro'
      ? [
          ['astro', 'astro'],
          ['@astrojs/check', '@astrojs/check'],
        ]
      : [
          ['svelte', 'svelte-v4-min'],
          ['svelte-check', 'svelte-check-v4-min'],
          ['svelte2tsx', 'svelte2tsx'],
        ];
  const dependencies: [string, string][] = [
    ['typescript', 'typescript'],
    ...packages,
  ];
  for (const [name, installed] of dependencies) {
    const installedPackage = new URL(
      `../../node_modules/${installed}`,
      import.meta.url,
    );
    const target = workspace.file('node_modules', name);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(
      realpathSync.native(fileURLToPath(installedPackage)),
      target,
      'junction',
    );
  }
  if (checker === 'astro') {
    const versions = Object.fromEntries(
      dependencies.map(([name]) => {
        const manifest = workspace.readJson<{ version: string }>(
          `node_modules/${name}/package.json`,
        );
        return [name, manifest.version] as const;
      }),
    );
    workspace.writeJson('package.json', {
      name: 'fixture',
      private: true,
      type: 'commonjs',
      packageManager: 'npm@11.6.1',
      devDependencies: versions,
    });
  }
  const compilerOptions = {
    composite: true,
    declaration: true,
    noLib: true,
    types: [],
    module: 'ESNext',
    moduleResolution: 'Bundler',
  };
  const imports =
    'import { value } from "../../provider/src/value.js"; import { local } from "./local.js";';
  workspace.writeSolution(['./provider', './consumer']);
  workspace.writeFiles({
    'limina.config.mjs': `export default {scope:{source:{include:["provider/src/**/*","consumer/src/**/*"]},checkers:{tsc:{include:["provider/tsconfig.json"]},"${checker}":{include:["consumer/tsconfig.json"]}}}};`,
    'provider/tsconfig.json': JSON.stringify({
      compilerOptions,
      files: ['src/value.ts'],
    }),
    'consumer/tsconfig.json': JSON.stringify({
      compilerOptions,
      include: ['src/**/*'],
    }),
    'provider/src/value.ts': 'export const value = 1;',
    'consumer/src/local.ts': 'export const local = 1;',
    ...(checker === 'astro'
      ? {
          'consumer/src/App.astro': `---\n${imports}\n---\n<p>{value + local}</p>`,
        }
      : {
          'consumer/src/App.svelte': `<script lang="ts">${imports}</script><p>{value + local}</p>`,
        }),
  });
  return workspace;
}

describe('framework graph binding', () => {
  it('recomputes live source authority before restoring facts across a TypeScript to Svelte change', () => {
    const workspace = frameworkBindingFixture('svelte-check');
    workspace.write(
      'limina.config.mjs',
      'export default {scope:{source:{include:["provider/src/**/*","consumer/src/**/*"]}}};',
    );
    const setInclude = (include: string[]) =>
      workspace.updateJson('consumer/tsconfig.json', (current) => {
        current.include = include;
      });
    const authority = () =>
      workspace.readSnapshot().sourceConfigs[
        workspace.file('consumer/tsconfig.json')
      ]?.authority;
    const authorityDecisions = (result: ProfiledGraphRunResult) =>
      result.profile.decisions.filter(
        ({ layer }) => layer === 'source-config-authority',
      );
    const authorityChangedRejection = expect.objectContaining({
      stage: 'admission',
      outcome: 'rejected',
      causes: [{ code: 'semantic-authority-changed' }],
    });

    setInclude(['src/**/*.ts']);
    const cold = workspace.profileGraph();
    expect(authority()).toMatchObject({
      family: 'typescript',
      provider: 'native-typescript',
    });
    expect(cacheCount(cold, 'semanticPrograms')).toBeGreaterThan(0);
    setInclude(['src/**/*.ts', 'src/**/*.svelte']);
    const changed = workspace.profileGraph();
    expect(authority()).toMatchObject({ family: 'svelte', provider: 'svelte' });
    expect(authorityDecisions(changed)).toContainEqual(
      authorityChangedRejection,
    );
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    const warm = workspace.profileGraph();
    expect(authority()).toMatchObject({ family: 'svelte', provider: 'svelte' });
    expect(authorityDecisions(warm)).not.toContainEqual(
      authorityChangedRejection,
    );
    expectRestoredFacts(warm);
  }, 60_000);

  it('recomputes framework scheduling when the materialized manifest is corrupted', () => {
    const workspace = frameworkBindingFixture('svelte-check');
    const initial = workspace.runCache({ materialize: true });
    const manifest = workspace.file('.limina', 'manifest.json');
    const initialManifest = readFileSync(manifest);
    expect(initial.graph.edges).toContainEqual(
      expect.objectContaining({
        kind: 'framework-schedule',
        fromConfigPath: workspace.file('consumer/tsconfig.json'),
        toConfigPath: workspace.file('provider/tsconfig.json'),
        importedSpecifier: '../../provider/src/value.js',
      }),
    );
    const edited = structuredClone(initial.graph.manifest);
    const schedule = edited.dependencyEdges.find(
      (edge) => edge.kind === 'framework-schedule',
    );
    expect(schedule).toBeDefined();
    schedule!.importedSpecifier = './incorrect-dependency.js';
    writeFileSync(manifest, JSON.stringify(edited));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = workspace.runCache({ materialize: true });
      expectRestoredFacts(result);
      expect(graphMeaning(result.graph)).toEqual(graphMeaning(initial.graph));
      expect(readFileSync(manifest)).toEqual(initialManifest);
    }
  }, 60_000);

  it('exports from a fresh process after Astro graph checking observes another compiler boundary', () => {
    const workspace = frameworkBindingFixture('astro');
    const prepared = workspace.runCache({ materialize: true, check: true });
    expect(prepared.isPassed).toBe(true);
    const storePath = workspace.store().path;
    const original = readFileSync(storePath);
    const exportGraph = (analysisCache: boolean | 'read-only') =>
      workspace.execute(`
const config=await loadConfig({configPath:${JSON.stringify(workspace.config.configPath)}});
const {runGraphExportImpl}=await import(${JSON.stringify(moduleUrl('graph-check/runner'))});
const preflight=new LiminaPreflightManager({config,analysisCache:${JSON.stringify(analysisCache)}});
try { console.log(JSON.stringify(await runGraphExportImpl(config, { preflight, view: 'all' }))); }
finally { preflight.dispose(); }
`);
    expect(exportGraph('read-only')).toEqual(exportGraph(false));
    expect(readFileSync(storePath)).toEqual(original);
  }, 120_000);
});

describe('persistent analysis facts and publication', () => {
  it('binds the live producer receipt separately from ordinary analysis facts', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'src/a.ts': 'export const value = 1;',
      'src/globals.d.ts': [
        'Array<T>',
        'Boolean',
        'CallableFunction',
        'Function',
        'IArguments',
        'NewableFunction',
        'Number',
        'Object',
        'RegExp',
        'String',
      ]
        .map((name) => `interface ${name} {}`)
        .join('\n'),
    });
    const result = workspace.execute<{
      declared: number;
      ordinaryContexts: number;
      boundReceipt: boolean;
    }>(`
const { ensureBuilt } = await import(${JSON.stringify(moduleUrl('typecheck/checker/build-runner'))});
const { createDefaultRunner } = await import(${JSON.stringify(moduleUrl('typecheck/targets'))});
const config = await loadConfig({ configPath: ${JSON.stringify(workspace.config.configPath)} });
const builder = new LiminaPreflightManager({ config });
const seed = new LiminaPreflightManager({ config, analysisCache: true });
try {
  const {receipt} = await ensureBuilt({config, preflight:builder, cwd:${JSON.stringify(workspace.root)}, runner:createDefaultRunner({stdio:'ignore'})});
  await builder.prepareConsumerPhase(receipt);
  await seed.ensureGeneratedArtifactsMaterialized();
  await seed.publishAnalysisCache();
  const events=[];
  const ordinary = new LiminaPreflightManager({config, analysisCache:true, metrics:{record:event=>events.push(event)}});
  const consumer = new LiminaPreflightManager({config, analysisCache:true});
  try {
    await consumer.prepareConsumerPhase(receipt);
    await ordinary.ensureGeneratedGraph();
    await ordinary.publishAnalysisCache();
    const {graph} = await consumer.ensureGeneratedArtifactsMaterialized();
    console.log(JSON.stringify({
      declared: receipt.declarations.length,
      ordinaryContexts: events.find(event=>event.kind==='restoredContexts')?.count,
      boundReceipt: graph.producerBuildReceipt === receipt,
    }));
  }finally{ordinary.dispose();consumer.dispose();}
}finally{seed.dispose();builder.dispose();}
`);
    expect(result).toEqual({
      declared: 1,
      ordinaryContexts: expect.any(Number),
      boundReceipt: true,
    });
    expect(result.ordinaryContexts).toBeGreaterThan(0);
  });

  it.each([
    'changed options',
    'rebound extends',
    'new installation directory',
  ] as const)(
    'reuses the snapshot and rebuilds the affected authorities after %s',
    (change) => {
      const workspace = fixture();
      const preset = 'node_modules/fixture-preset/tsconfig.json';
      const base = '{"compilerOptions":{"strict":false}}';
      workspace.updateJson<{ include: string[] }>('tsconfig.json', (root) => {
        root.include.push('src/**/*.astro', 'src/**/*.svelte');
      });
      workspace.writeFiles({
        'limina.config.mjs': 'export default {};',
        'src/a.ts': 'export const independent = 1;',
        [preset]: base,
        'provider/tsconfig.json': JSON.stringify({
          extends: 'fixture-preset/tsconfig.json',
          compilerOptions: { noLib: true, types: [], module: 'NodeNext' },
          include: ['*.ts'],
        }),
        'provider/value.ts': 'export const provider = 1;',
        'provider/index.ts': "export {provider} from './value.js';",
      });
      if (change === 'rebound extends') {
        // Keep the installation fixed while TypeScript selects a nearer preset.
        const installed = workspace.file(
          'node_modules/fixture-host/node_modules',
        );
        mkdirSync(installed, { recursive: true });
        symlinkSync(
          installed,
          workspace.file('provider/node_modules'),
          'junction',
        );
      }
      const cold = workspace.runCache();
      expect(cold.events).toContainEqual(
        expect.objectContaining({ kind: 'ownershipResolutions', count: 2 }),
      );
      if (change === 'changed options') {
        workspace.write(preset, '{"compilerOptions":{"strict":true}}');
      } else {
        const ancestorTime = statSync(workspace.file(preset)).mtime;
        const localPreset = `provider/${preset}`;
        workspace.write(localPreset, base);
        utimesSync(workspace.file(localPreset), ancestorTime, ancestorTime);
      }
      const changed = workspace.runCache();
      expect(cacheCount(changed, 'ownershipResolutions')).toBe(2);
      expect(cacheCount(changed, 'read-block')).toBeGreaterThan(0);
      expect(cacheCount(changed, 'resolverCalls')).toBeGreaterThan(0);
      const clean = workspace.runCache({ cache: false });
      expect(changed.ambiguities).toEqual([
        {
          sourceConfigPath: workspace.file('tsconfig.json'),
          checkers: ['astro', 'svelte-check'],
        },
      ]);
      expect(changed.ambiguities).toEqual(clean.ambiguities);
      expect(graphMeaning(changed.graph)).toEqual(graphMeaning(clean.graph));
    },
  );

  it.each([
    'missing-source',
    'missing-empty-source',
    'missing-occurrences',
    'orphan-fact',
    'duplicate-occurrence',
    'shifted-range',
    'wrong-kind',
    'missing-source-and-member',
    'missing-loaded-source',
    'missing-inventory',
    'foreign-proof-request',
    'foreign-proof-context',
    'orphan-obligation-request',
    'missing-obligations',
    'foreign-obligation-target',
  ] as const)(
    'recollects %s from the real store and publishes a complete JSDoc graph for the next process',
    (corruption) => {
      const workspace = fixture();
      workspace.writeFiles({
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            composite: true,
            declaration: true,
            noLib: true,
            types: [],
            module: 'NodeNext',
            outDir: 'dist',
          },
          files: ['src/a.js', 'src/value.d.ts', 'src/empty.ts'],
        }),
        'src/a.js': '/** @type {import("./value.js").V} */\nexport let value;',
        'src/empty.ts': 'export const independent = 1;',
      });
      const cold = workspace.runCache({ check: true });
      expectWarmRestored(workspace, cold.graph, { check: true });
      const storePath = workspace.store().path;
      const snapshot = readStoredAnalysisSnapshot(storePath);
      expect(cold.graph.ownershipPlan.dependencyFacts).toHaveLength(1);
      expect(cold.graph.ownershipPlan.dependencyFacts[0]?.importRecord).toEqual(
        expect.objectContaining({ specifier: './value.js' }),
      );
      const compilerEvidence = () =>
        Object.values(snapshot.contexts).map((context) => ({
          inventory: context.native?.inventory,
          requests: context.native?.snapshot.requests,
          resolutions: context.native?.snapshot.resolutions,
          coverage: context.native?.snapshot.coverageIndexes,
        }));
      const retainedEvidence = structuredClone(compilerEvidence());
      const corruptProofs = (value: unknown): void => {
        if (typeof value !== 'object' || value === null) return;
        const entry = value as Record<string, unknown>;
        if (corruption === 'missing-obligations') {
          if (Array.isArray(entry.obligations)) entry.obligations = [];
          if ('obligation' in entry) entry.obligation = null;
          if ('referenceRequirement' in entry)
            entry.referenceRequirement = null;
        }
        if ('existence' in entry && 'requestIds' in entry) {
          const obligation = entry as unknown as NativeCompilationObligation;
          if (obligation.existence.state !== 'unknown') {
            switch (corruption) {
              case 'foreign-proof-request': {
                Object.assign(obligation.existence.proof, {
                  evidenceId: 'unbound-request',
                });
                break;
              }
              case 'foreign-proof-context': {
                Object.assign(obligation.existence.proof, {
                  contextId: 'unbound-context',
                });
                break;
              }
              case 'orphan-obligation-request': {
                Object.assign(obligation, { requestIds: ['unbound-request'] });
                break;
              }
              case 'foreign-obligation-target': {
                const targetConfigId = workspace.file('foreign/tsconfig.json');
                Object.assign(obligation, { targetConfigId });
                if ('mapping' in obligation.structure)
                  Object.assign(obligation.structure.mapping, {
                    targetConfigId,
                  });
                break;
              }
            }
          }
        }
        for (const child of Object.values(entry)) corruptProofs(child);
      };
      if (corruption.includes('obligation') || corruption.includes('proof')) {
        // Corrupt every retained copy consistently, then publish through the
        // real checksummed envelope. Copy equality cannot validate provenance.
        corruptProofs(snapshot.contexts);
        corruptProofs(snapshot.importers);
      }
      const corruptContext = (
        contextId: string,
        context: (typeof snapshot.contexts)[string],
      ): void => {
        const id = context.sources[workspace.file('src/a.js')];
        if (id == null) return;
        const importer = snapshot.importers[id];
        expect(importer.occurrences).toHaveLength(1);
        switch (corruption) {
          case 'missing-source': {
            delete context.sources[workspace.file('src/a.js')];
            return;
          }
          case 'missing-empty-source': {
            delete context.sources[workspace.file('src/empty.ts')];
            return;
          }
          case 'missing-occurrences': {
            importer.occurrences = [];
            importer.facts = {};
            return;
          }
          case 'orphan-fact': {
            importer.facts.orphan = structuredClone(
              Object.values(importer.facts)[0]!,
            );
            return;
          }
          case 'shifted-range':
          case 'wrong-kind': {
            const occurrence = importer.occurrences[0]!;
            const key = occurrenceKey(occurrence);
            const fact = importer.facts[key];
            delete importer.facts[key];
            if (corruption === 'shifted-range') {
              occurrence.locator.sourceStart += 100_000;
              occurrence.locator.sourceEnd += 100_000;
            } else occurrence.kind = 'export';
            importer.facts[occurrenceKey(occurrence)] = fact;
            return;
          }
          case 'missing-source-and-member':
          case 'missing-loaded-source': {
            const target = workspace.file('src/value.d.ts');
            expect(context.sources[target]).toBeTruthy();
            expect(context.native!.snapshot.resolutions).toContainEqual(
              expect.objectContaining({
                compilerLoad: 'loaded',
                target: expect.objectContaining({ lexicalPath: target }),
              }),
            );
            delete context.sources[target];
            snapshot.projects[contextId].members = snapshot.projects[
              contextId
            ].members.filter((member) => member !== target);
            if (corruption === 'missing-loaded-source') {
              context.native!.inventory = {
                ...context.native!.inventory,
                members: context.native!.inventory.members.filter(
                  (member) => member !== target,
                ),
              };
            }
            return;
          }
          case 'missing-inventory': {
            Reflect.deleteProperty(context.native!, 'inventory');
            return;
          }
          case 'foreign-proof-request':
          case 'foreign-proof-context':
          case 'orphan-obligation-request':
          case 'missing-obligations':
          case 'foreign-obligation-target': {
            return;
          }
          default: {
            importer.occurrences.push(
              structuredClone(importer.occurrences[0]!),
            );
          }
        }
      };
      for (const [contextId, context] of Object.entries(snapshot.contexts))
        corruptContext(contextId, context);
      if (
        corruption === 'missing-obligations' ||
        corruption === 'foreign-obligation-target'
      )
        expect(compilerEvidence()).toEqual(retainedEvidence);
      writeStoredAnalysisSnapshot(storePath, snapshot);
      const rebuilt = workspace.runCache({ check: true });
      expect(rebuilt.events).toContainEqual(
        expect.objectContaining({
          kind: 'semanticPrograms',
          count: expect.any(Number),
        }),
      );
      const rebuiltPrograms = rebuilt.events
        .filter((event) => event.kind === 'semanticPrograms')
        .reduce((sum, event) => sum + (event.count ?? 0), 0);
      expect(rebuiltPrograms).toBeGreaterThan(0);
      expect(
        rebuilt.events.some(
          (event) => event.kind === 'restoredContexts' && event.count! > 0,
        ),
      ).toBe(false);
      expect(graphMeaning(rebuilt.graph)).toEqual(graphMeaning(cold.graph));
      const repaired = readStoredAnalysisSnapshot(storePath);
      expect(rebuilt.graph.ownershipPlan.dependencyFacts).toHaveLength(1);
      expect(rebuilt.isPassed).toBe(true);
      expect(repaired.header.revision).not.toBe(snapshot.header.revision);
      const recovered = expectWarmRestored(workspace, rebuilt.graph, {
        check: true,
      });
      expectNoSemanticProgramsBuilt(recovered);
      expect(readStoredAnalysisSnapshot(storePath)).toEqual(repaired);
    },
    // Cold, warm, repaired and restored states each run in a fresh process.
    60_000,
  );

  it.each(['missing', 'extra', 'redirected'] as const)(
    'reconstructs %s generated declaration references from current policy',
    (corruption) => {
      const workspace = fixture();
      workspace.updateJson('tsconfig.json', (root) => {
        root.liminaOptions = {
          implicitRefs: [
            { path: './provider/tsconfig.json', reason: 'runtime input' },
          ],
        };
      });
      workspace.writeFiles({
        'provider/tsconfig.json': JSON.stringify({
          compilerOptions: { noLib: true, types: [], module: 'NodeNext' },
          files: ['index.ts'],
        }),
        'provider/index.ts': 'export const provider = 1;',
        'limina.config.mjs':
          'export default {scope:{checkers:{tsc:{include:["tsconfig.json", "provider/tsconfig.json"]}}}};',
      });

      const cold = workspace.runCache({ materialize: true });
      const dts = cold.graph.manifest.checkers.tsc!.sourceToDts;
      const declaration = workspace.file(dts['tsconfig.json']!);
      const bytes = readFileSync(declaration, 'utf8');
      const config = JSON.parse(bytes);
      const providerRelative = toPortableRelativePath(
        path.dirname(declaration),
        workspace.file(dts['provider/tsconfig.json']!),
      );
      expect(config.references).toEqual([{ path: `./${providerRelative}` }]);
      const foreign = { path: './foreign.dts.json' };
      if (corruption === 'extra') config.references.push(foreign);
      else config.references = corruption === 'missing' ? [] : [foreign];
      writeFileSync(declaration, JSON.stringify(config));

      const repaired = workspace.runCache({ materialize: true });
      expectRestoredFacts(repaired);
      expect(cacheCount(repaired, 'semanticPrograms')).toBe(0);
      expect(graphMeaning(repaired.graph)).toEqual(graphMeaning(cold.graph));
      expect(readFileSync(declaration, 'utf8')).toBe(bytes);
    },
  );

  function oracleSupportFixture() {
    const workspace = fixture();
    workspace.writeFiles({
      'limina.config.mjs':
        'export default {scope:{checkers:{tsc:{include:["tsconfig.json","b/tsconfig.json"]}}}};',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          allowJs: true,
          checkJs: true,
          maxNodeModuleJsDepth: 2,
        },
        files: ['src/a.ts', 'src/value.d.ts'],
      }),
      'b/tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
        },
        files: ['index.ts'],
      }),
      'b/index.ts': 'export interface Value {n:number}',
    });
    const addOracleSupport = () =>
      workspace.writeFiles({
        'src/value.d.ts': 'import "compat";export interface V {}',
        'node_modules/compat/package.json': JSON.stringify({
          name: 'compat',
          version: '1.0.0',
          main: 'index.js',
        }),
        'node_modules/compat/index.js':
          'function use(require){return require("./nested");}export {};',
        'node_modules/compat/nested.d.ts':
          'import type {Value} from "../../b/index";export declare const value:Value;',
      });
    return { ...workspace, addOracleSupport };
  }

  it('physically stops a non-root implementation while the full Oracle loads its support', () => {
    const workspace = oracleSupportFixture();
    workspace.runCache();
    expectRestoredFacts(workspace.runCache());
    workspace.addOracleSupport();
    const compatibility = workspace.runCache();
    expect(compatibility.graph.edges).toEqual([]);
    const original = workspace.project();
    const compilerProgram = ts.createProgram({
      rootNames: [...original.fileNames],
      options: original.options,
    });
    expect(
      compilerProgram.getSourceFile(
        workspace.file('node_modules/compat/nested.d.ts'),
      ),
    ).toBeDefined();
    expect(cacheCount(compatibility, 'semanticPrograms')).toBeGreaterThan(0);
  });

  it('restores the non-root boundary and recognizes a later direct reference', () => {
    const workspace = oracleSupportFixture();
    workspace.addOracleSupport();
    const compatibility = workspace.runCache();
    expect(compatibility.graph.edges).toEqual([]);
    const restored = expectWarmRestored(workspace, compatibility.graph);
    expectZeroSemanticProgramsEvent(restored);
    workspace.write(
      'src/value.d.ts',
      'import type {Value} from "../b/index";export interface V extends Value {}',
    );
    const recovered = workspace.runCache();
    expect(recovered.graph.edges.map((edge) => edge.toConfigPath)).toEqual([
      workspace.file('b/tsconfig.json'),
    ]);
    expect(cacheCount(recovered, 'semanticPrograms')).toBeGreaterThan(0);
  });

  it('rejects invalid configuration before adopting or replacing a warm snapshot', () => {
    const workspace = fixture();
    workspace.runCache();
    const warm = workspace.runCache();
    expectRestoredFacts(warm);
    const expectStoreUnchanged = workspace.captureStore();
    const validConfig = readFileSync(
      workspace.file('limina.config.mjs'),
      'utf8',
    );
    workspace.write(
      'limina.config.mjs',
      'export default {scope:{checkers:{tsc:{include:["tsconfig.json"]}}},experimental:true};',
    );
    const rejected = workspace.execute<{ error?: string }>(
      'try { console.log(JSON.stringify(await runCache())); } catch (error) { console.log(JSON.stringify({error: String(error)})); }',
    );
    expect(rejected.error).toContain('unknown Limina config field');
    expectStoreUnchanged();

    workspace.write('limina.config.mjs', validConfig);
    const recovered = expectWarmRestored(workspace, warm.graph);
    expectZeroSemanticProgramsEvent(recovered);
    expectStoreUnchanged();
  });

  it('restores read-only models but cannot publish newly analyzed source inputs', () => {
    const workspace = fixture();
    workspace.runCache();
    const expectStoreUnchanged = workspace.captureStore();
    expectRestoredFacts(workspace.runCache({ cache: 'read-only' }));
    workspace.write('src/a.ts', 'export const changed = true;');
    const changed = workspace.runCache({ cache: 'read-only' });
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expect(changed.events.some((event) => event.kind === 'write')).toBe(false);
    expectStoreUnchanged();
  });

  it.each(
    ([true, 'read-only'] as const).flatMap((mode) =>
      [true, false].map((enumerable) => ({ mode, enumerable })),
    ),
  )(
    'honors cache: false (enumerable: $enumerable) over caller $mode and force without reading or changing a snapshot',
    ({ mode, enumerable }) => {
      const workspace = fixture();
      const seed = workspace.runCache();
      expectRestoredFacts(workspace.runCache());
      const expectStoreUnchanged = workspace.captureStore();
      workspace.write(
        'limina.config.mjs',
        `export default Object.defineProperty({scope: {checkers:{tsc:{include:["tsconfig.json"]}}}}, 'cache', {value:false,enumerable:${enumerable}});`,
      );
      for (const isForced of [false, true]) {
        const result = workspace.runCache({ cache: mode, force: isForced });
        expect(graphMeaning(result.graph)).toEqual(graphMeaning(seed.graph));
        expect(
          result.events.some((event) => event.name === 'analysis-cache'),
        ).toBe(false);
        expect(result.events).toContainEqual(
          expect.objectContaining({ name: 'bounded-program-create' }),
        );
        expectStoreUnchanged();
      }
    },
  );

  it('projects a restored request-bearing root and its cyclic support declarations once', async () => {
    const workspace = fixture();
    workspace.writeFiles({
      'src/empty.ts': 'export {};',
      'src/a.ts': "export type { V } from '../support/first.js';",
      'support/first.d.ts': "export type { V } from './second.js';",
      'support/second.d.ts': "import './first.js'; export type V = number;",
    });
    const project = workspace.project();
    const store = workspace.store({
      identity: 'fixture',
      configVersion: 'fixture-config',
    });
    const cache = fixtureCache();
    const live = createBoundedTypeScriptSemanticContext(project, {
      analysisCache: cache,
    });
    const projection = {
      fileNames: project.fileNames,
      compilerOptions: project.options,
      extensions: [],
    };
    const source = workspace.file('src/a.ts');
    const liveFacts = projectNativeReferenceFacts(live, projection)!;
    const liveRequest = live.getNativeFileRequests!(source)[0]!;
    liveRequest.record.specifier = './changed.js';
    liveRequest.record.locator.occurrence = -1;
    expect(liveFacts.dependencies[0]?.importRecord).toMatchObject({
      specifier: '../support/first.js',
      locator: { occurrence: 0 },
    });
    expect(live.getNativeFileRequests!(source)[0]?.record).toEqual(
      liveFacts.dependencies[0]?.importRecord,
    );
    live.dispose();
    await store.publish(cache);
    const persisted = readFixtureSnapshot(store.path);
    const restored = fixtureCache(persisted).restoreContext(project)!;
    const importers = vi.spyOn(restored, 'getNativeFileRequests');
    const legacyRecords = vi.spyOn(restored, 'getImportRecords');
    const legacyFacts = vi.spyOn(restored, 'getDependencyFact');
    const facts = projectNativeReferenceFacts(restored, projection)!;
    expect(facts).toEqual(liveFacts);
    expect(facts.dependencies.map((row) => row.importRecord.specifier)).toEqual(
      ['../support/first.js', './second.js', './first.js'],
    );
    expect(importers.mock.calls.map(([calledFile]) => calledFile)).toEqual([
      workspace.file('src/a.ts'),
      workspace.file('support/first.d.ts'),
      workspace.file('support/second.d.ts'),
    ]);
    expect(legacyRecords).not.toHaveBeenCalled();
    expect(legacyFacts).not.toHaveBeenCalled();
    expect(
      facts.ownershipInputs.map((row) => row.importRecord.filePath),
    ).toEqual([workspace.file('src/a.ts')]);
    expect(facts.referenceInputs).toEqual([]);

    const replayed = restored.getNativeFileRequests!(source)[0]!;
    replayed.record.locator.occurrence = -1;
    expect(restored.getNativeFileRequests!(source)[0]?.record).toEqual(
      facts.dependencies[0]?.importRecord,
    );
  });

  it('recomputes graph and materializes deleted artifacts from a clean facts snapshot', () => {
    const workspace = fixture();
    workspace.updateJson<{ compilerOptions: Record<string, unknown> }>(
      'tsconfig.json',
      (current) => {
        current.compilerOptions.types = ['./env'];
        current.compilerOptions.typeRoots = ['./types'];
      },
    );
    workspace.writeFiles({
      'env.d.ts': 'export interface Competing {}',
      'types/env/index.d.ts': 'export interface Selected {}',
    });
    const first = workspace.profileGraph({ materialize: true });
    for (const kind of [
      'semanticPrograms',
      'resolverCalls',
      'syntaxFactBuilds',
    ])
      expect(cacheCount(first, kind)).toBeGreaterThan(0);
    const manifest = workspace.file('.limina/manifest.json');
    const expectedManifest = readFileSync(manifest);
    const dts = workspace.file(
      first.graph.manifest.checkers.tsc!.sourceToDts['tsconfig.json']!,
    );
    const expectedDeclarations = readFileSync(dts);
    const expectStoreUnchanged = workspace.captureStore();
    const encoded = workspace.readSnapshot();
    const persisted = parseAnalysisSnapshot(encoded, encoded.header.identity);
    expect(persisted).toBeDefined();
    expect(Object.values(persisted!.contexts)).toEqual(
      expect.arrayContaining([expect.objectContaining({ complete: true })]),
    );
    rmSync(workspace.file('.limina/tsconfig'), { recursive: true });
    rmSync(manifest);
    const next = workspace.profileGraph({ materialize: true });
    expect(graphMeaning(next.graph)).toEqual(graphMeaning(first.graph));
    expect(readFileSync(manifest)).toEqual(expectedManifest);
    expect(readFileSync(dts)).toEqual(expectedDeclarations);
    expect(cacheCount(next, 'nativeReferenceFactProjections')).toBeGreaterThan(
      0,
    );
    expect(cacheCount(next, 'graphAdapterCollections')).toBe(0);
    const sourceProject = next.profile.projects.find(
      ({ path: projectPath }) => projectPath === 'tsconfig.json',
    );
    expect(sourceProject).toBeDefined();
    const firstSourceProject = first.profile.projects.find(
      ({ path: projectPath }) => projectPath === 'tsconfig.json',
    );
    expect(first.profile.work).toContainEqual(
      expect.objectContaining({
        op: 'source-config.live-parse',
        scope: ['project', firstSourceProject?.id],
        end: 'performed',
      }),
    );
    const sourceRead = next.profile.work.find(
      ({ op, scope }) =>
        op === 'source-config.authorized-read' &&
        scope[1] === sourceProject?.id,
    );
    expect(sourceRead).toBeDefined();
    expect(next.profile.decisions).toContainEqual(
      expect.objectContaining({
        work: sourceRead?.id,
        layer: 'resolved-config-projection',
        stage: 'adoption',
        outcome: 'adopted',
        origin: 'prior-disk',
        subject: 'tsconfig.json',
      }),
    );
    expect(next.profile.work).not.toContainEqual(
      expect.objectContaining({ op: 'source-config.live-parse' }),
    );
    const referenceMetrics = next.profile.metrics.filter(
      ({ key, unit }) =>
        unit === 'calls' && key.startsWith('graph.reference-facts.'),
    );
    const callMetric = (key: string, value: number) => ({
      key,
      scope: ['project', sourceProject?.id],
      value,
      kind: 'counter',
      unit: 'calls',
    });
    expect(referenceMetrics).toEqual([
      callMetric('graph.reference-facts.native.projection-attempts', 1),
      callMetric('graph.reference-facts.native.projections', 1),
      callMetric('graph.reference-facts.native.memo-hits', 2),
    ]);
    expect(next.profile.metrics).toContainEqual({
      key: 'graph.reference-facts.native.projection-elapsed-sum',
      scope: ['project', sourceProject?.id],
      value: expect.any(Number),
      kind: 'counter',
      unit: 'us',
    });
    expect(cacheCount(next, 'graphBuilds')).toBe(1);
    expect(cacheCount(next, 'ownershipResolutions')).toBe(1);
    expect(cacheCount(next, 'resolvedConfigProjectionHits')).toBeGreaterThan(0);
    expect(cacheCount(next, 'resolverCalls')).toBe(0);
    expect(cacheCount(next, 'syntaxFactBuilds')).toBe(0);
    expectRestoredFacts(next);
    expectZeroSemanticProgramsEvent(next);
    expectStoreUnchanged();
  });

  it('cold-starts forced analysis, publishes its result and restores it on the next normal run', () => {
    const workspace = fixture();
    const storePath = workspace.store().path;
    const seed = workspace.runCache();
    const before = readFileSync(storePath);
    const forced = workspace.runCache({ force: true });
    expect(graphMeaning(forced.graph)).toEqual(graphMeaning(seed.graph));
    expect(cacheCount(forced, 'restoredContexts')).toBe(0);
    expect(cacheCount(forced, 'semanticPrograms')).toBeGreaterThan(0);
    expect(forced.events).toContainEqual(
      expect.objectContaining({ kind: 'write' }),
    );
    const refreshed = readFileSync(storePath);
    expect(refreshed).not.toEqual(before);
    const restored = expectWarmRestored(workspace, forced.graph);
    expectZeroSemanticProgramsEvent(restored);
    expect(readFileSync(storePath)).toEqual(refreshed);
  });

  it('reuses updated analysis facts across a provider refresh before publication', () => {
    const workspace = fixture();
    workspace.runCache();
    workspace.write('src/a.ts', 'export const changed = 1;');
    const result = workspace.runCache({ refresh: true, deferPublish: true });
    expectRestoredFacts(result);
    expect(cacheCount(result, 'graphBuilds')).toBe(2);
    expect(result.graph.ownershipPlan.dependencyFacts).toEqual([]);
  });

  it('reuses validated analysis from the forced invocation after a provider refresh', () => {
    const workspace = fixture();
    const result = workspace.runCache({ force: true, refresh: true });
    const programs = result.events
      .filter((event) => event.kind === 'semanticPrograms')
      .map((event) => event.count);
    expect(programs[0]).toBeGreaterThan(0);
    expect(programs[1]).toBe(programs[0]);
    expectRestoredFacts(result);
  });
});

it('keeps the replacement live context usable when an older equal-context instance is disposed', () => {
  const workspace = fixture();
  const cache = fixtureCache();
  const old = createBoundedTypeScriptSemanticContext(workspace.project(), {
    analysisCache: cache,
  });
  const current = createBoundedTypeScriptSemanticContext(workspace.project(), {
    analysisCache: cache,
  });
  old.dispose();
  const records = current.getImportRecords(workspace.file('src/a.ts'));
  expect(records.length).toBeGreaterThan(0);
  const facts = records.map((record) => current.getDependencyFact(record));
  current.dispose();
  const restoredFact = cache
    .restoreContext(workspace.project())
    ?.getDependencyFact(records[0]!);
  expect(restoredFact).toEqual(facts[0]);
});

it.each(['relative', 'package-import'])(
  'publishes the first materialized candidate and restores %s through a provider refresh without rewriting it',
  async (route) => {
    const workspace = fixture();
    if (route === 'package-import') {
      workspace.updateJson('package.json', (manifest) => {
        manifest.imports = { '#value': './src/value.d.ts' };
      });
      workspace.write(
        'src/a.ts',
        "import type { V } from '#value'; export type T = V;",
      );
    }
    workspace.runCache({ materialize: true });
    const expectStoreUnchanged = workspace.captureStore();
    workspace.runCache({ materialize: true });
    expectStoreUnchanged();
  },
);

function createDeclarationPairFixture(
  options: {
    extraReferences?: string[];
    aCompilerOptions?: Record<string, unknown>;
  } = {},
) {
  const workspace = fixture();
  const a = {
    compilerOptions: {
      ...declarationGovernanceCompilerOptions,
      ...options.aCompilerOptions,
    },
    files: ['src/a.ts'],
  };
  const b = {
    compilerOptions: declarationGovernanceCompilerOptions,
    files: ['src/value.d.ts'],
  };
  workspace.writeSolution([
    './tsconfig.a.json',
    './tsconfig.b.json',
    ...(options.extraReferences ?? []),
  ]);
  workspace.writeJson('tsconfig.a.json', a);
  workspace.writeJson('tsconfig.b.json', b);
  return { workspace, a, b };
}

// These cases start up to five Node runners plus candidate Checker processes.
// Give slow Windows starts a case budget independent of the global default.
it.each(['Coverage', 'explicit choice'] as const)(
  'revokes a cached declaration context when %s changes',
  (change) => {
    const { workspace, a, b } = createDeclarationPairFixture({
      ...(change === 'explicit choice' && {
        extraReferences: ['./tsconfig.b2.json'],
      }),
    });
    const writeChoice = (config: string) =>
      workspace.writeJson('tsconfig.a.json', {
        ...a,
        liminaOptions: {
          declarationContexts: [{ file: './src/value.d.ts', config }],
        },
      });
    if (change === 'explicit choice') {
      workspace.writeJson('tsconfig.b2.json', b);
      writeChoice('./tsconfig.b.json');
    }
    const first = workspace.runCache();
    expectWarmRestored(workspace, first.graph);
    if (change === 'Coverage') {
      workspace.writeJson('tsconfig.b2.json', b);
      workspace.writeSolution([
        './tsconfig.a.json',
        './tsconfig.b.json',
        './tsconfig.b2.json',
      ]);
      const stopped = workspace.execute<{ error: string }>(
        'try { await runCache(); console.log(JSON.stringify({error:"not refused"})); } catch(error) { console.log(JSON.stringify({error:error.message})); }',
      );
      expect(stopped.error).toContain('Choose a declaration context');
      return;
    }
    writeChoice('./tsconfig.b2.json');
    const selected = workspace.runCache();
    expect(
      selected.graph.edges.map((edge) => [
        edge.fromConfigPath,
        edge.toConfigPath,
      ]),
    ).toEqual([
      [workspace.file('tsconfig.a.json'), workspace.file('tsconfig.b2.json')],
      [workspace.file('tsconfig.b.json'), workspace.file('tsconfig.b2.json')],
    ]);
    expectWarmRestored(workspace, selected.graph);
  },
  60_000,
);

it('revalidates declaration candidates and revokes the last independent types reference', () => {
  const { workspace, a } = createDeclarationPairFixture({
    aCompilerOptions: {
      noResolve: true,
      noUncheckedSideEffectImports: false,
      types: ['./src/value'],
    },
  });
  workspace.write('src/a.ts', 'import "./value.js"; export const value = 1;');
  const first = workspace.runCache();
  expect(first.graph.edges.map((edge) => edge.toConfigPath)).toEqual([
    workspace.file('tsconfig.b.json'),
  ]);
  expect(first.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(first.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  const warm = expectWarmRestored(workspace, first.graph);
  expect(warm.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(warm.events).not.toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create' }),
  );
  expect(cacheCount(warm, 'semanticPrograms')).toBe(0);
  workspace.write('src/a.ts', 'export const value = 1;');
  expect(workspace.runCache().graph.edges).toEqual(first.graph.edges);
  a.compilerOptions.types = [];
  workspace.writeJson('tsconfig.a.json', a);
  const removed = workspace.runCache();
  expect(removed.graph.edges).toEqual([]);
  expectWarmRestored(workspace, removed.graph);
}, 60_000);

it('persists ambient declaration-candidate observations across runs and invalidates on ambient edits', () => {
  const { workspace } = createDeclarationPairFixture();
  workspace.write(
    'src/value.d.ts',
    'declare module "virtual:ambient-test" { export const flag: boolean; }\nexport const value: number;\n',
  );
  const first = workspace.runCache();
  expect(first.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(first.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  const warm = expectWarmRestored(workspace, first.graph);
  expect(warm.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(warm.events).not.toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create' }),
  );
  expect(cacheCount(warm, 'semanticPrograms')).toBe(0);

  workspace.write(
    'src/value.d.ts',
    'declare module "virtual:ambient-test" { export const flag: string; }\nexport const value: number;\n',
  );
  const edited = workspace.runCache();
  expect(edited.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(edited.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  expectWarmRestored(workspace, edited.graph);
}, 60_000);

it.each(['skipLibCheck', 'noCheck'] as const)(
  'rebuilds and restores an external declaration owner after enabling %s',
  (option) => {
    const { workspace, b } = createDeclarationPairFixture();
    const first = workspace.runCache();
    expectRestoredFacts(workspace.runCache());
    workspace.writeJson('tsconfig.b.json', {
      ...b,
      compilerOptions: {
        ...declarationGovernanceCompilerOptions,
        [option]: true,
      },
    });
    const updated = workspace.runCache();
    expect(cacheCount(updated, 'semanticPrograms')).toBeGreaterThan(0);
    expect(updated.events).toContainEqual(declarationCandidateGenerationEvent);
    expect(updated.graph.edges).toEqual(first.graph.edges);
    const restored = expectWarmRestored(workspace, updated.graph);
    expect(restored.events).toContainEqual(declarationCandidateGenerationEvent);
  },
  60_000,
);

it.each(['analysis-v29', 'canonical-membership', 'host-policy'] as const)(
  'cold-rebuilds declaration evidence after %s and restores the new publication',
  (corruption) => {
    const workspace = fixture();
    const cold = workspace.runCache();
    const storePath = workspace.store().path;
    const snapshot = readStoredAnalysisSnapshot(storePath);
    let changed = 0;
    const corrupt = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      const entry = value as Record<string, unknown>;
      if (corruption === 'canonical-membership' && entry.match === 'lexical') {
        entry.match = 'canonical';
        changed++;
      }
      if (
        corruption === 'host-policy' &&
        typeof entry.hostContract === 'string'
      ) {
        entry.hostContract = 'foreign-case-policy';
        changed++;
      }
      for (const child of Object.values(entry)) corrupt(child);
    };
    if (corruption === 'analysis-v29') {
      snapshot.header.implementation = 'checker-declaration-supplements-v29';
      changed++;
    } else corrupt(snapshot.contexts);
    expect(changed).toBeGreaterThan(0);
    writeStoredAnalysisSnapshot(storePath, snapshot);
    const rebuilt = workspace.runCache();
    expect(graphMeaning(rebuilt.graph)).toEqual(graphMeaning(cold.graph));
    expect(
      rebuilt.events.some(
        (event) => event.kind === 'semanticPrograms' && event.count! > 0,
      ),
    ).toBe(true);
    const warm = workspace.runCache();
    expectRestoredFacts(warm);
    expectNoSemanticProgramsBuilt(warm);
  },
  60_000,
);

it('recomputes logical declaration membership after alias retargeting across fresh processes', () => {
  const workspace = fixture();
  workspace.writeFiles({
    'limina.config.mjs':
      'export default {scope:{checkers:{tsc:{include:["tsconfig.json","b/tsconfig.json"]}}}};',
    'b/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        ...declarationGovernanceCompilerOptions,
      },
      files: ['../alias/value.d.ts'],
    }),
    'other/value.d.ts': 'export interface V { value: number }',
  });
  symlinkSync(workspace.file('src'), workspace.file('alias'), 'junction');
  const cold = workspace.runCache();
  expectRestoredFacts(workspace.runCache());
  rmSync(workspace.file('alias'), { recursive: true });
  symlinkSync(workspace.file('other'), workspace.file('alias'), 'junction');
  const changed = workspace.runCache();
  expect(
    changed.events.some(
      (event) => event.kind === 'semanticPrograms' && event.count! > 0,
    ),
  ).toBe(true);
  expect(changed.graph.edges).toEqual(cold.graph.edges);
  const decisions = (result: GraphRunResult) =>
    result.graph.ownershipPlan.declarationContexts!.map((decision) => ({
      file: decision.file.lexicalPath,
      selection: decision.selection,
      members: decision.coverage.members.map((member) => member.configId),
    }));
  expect(decisions(changed)).toEqual(decisions(cold));
  expectRestoredFacts(workspace.runCache());
}, 60_000);

it.skipIf(ts.sys.useCaseSensitiveFileNames)(
  'caches and restores a consumer project with a case-variant root import across fresh processes',
  () => {
    const workspace = fixture();
    workspace.writeFiles({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          forceConsistentCasingInFileNames: false,
          ...declarationGovernanceCompilerOptions,
          outDir: 'dist',
        },
        files: ['src/index.ts', 'src/Foo.ts'],
      }),
      'src/Foo.ts': 'export const value = 1;',
      'src/index.ts':
        'import { value } from "./foo.js"; export const result = value;',
    });
    const cold = workspace.runCache();
    expect(cold.graph.edges).toEqual([]);
    const warm = expectWarmRestored(workspace, cold.graph);
    expect(cacheCount(warm, 'semanticPrograms')).toBe(0);
  },
  60_000,
);

it('reassesses a missing Native import without creating a Program after warm adoption', () => {
  const workspace = fixture();
  workspace.write(
    'limina.config.mjs',
    'export default {scope:{checkers:{auto:{}}}};',
  );
  rmSync(workspace.file('src/value.d.ts'));
  workspace.write(
    'src/a.ts',
    "export const value = 1; export type { Missing } from './missing.js';",
  );
  const oxc = pathToFileURL(moduleRequire.resolve('oxc-resolver')).href;
  const script = `
import { ResolverFactory } from ${JSON.stringify(oxc)};
const original = ResolverFactory.prototype.resolveFileSync;
let freshLookups = 0;
ResolverFactory.prototype.resolveFileSync = function (...args) {
  if (args[1] === './missing.js') freshLookups++;
  return original.apply(this, args);
};
const { profile, ...result } = await profileGraph();
const programs = profile.work.filter(row =>
  row.op === 'native-program-create' && ['performed', 'computed'].includes(row.end),
).length;
console.log(JSON.stringify({ ...result, programs, freshLookups }));`;
  const run = () =>
    workspace.execute<
      GraphRunResult & { programs: number; freshLookups: number }
    >(script);
  const cold = run();
  expect(cold.programs).toBeGreaterThan(0);
  expect(cold.freshLookups).toBeGreaterThan(0);
  const warm = run();
  expectRestoredFacts(warm);
  expect(warm.programs).toBe(0);
  expect(warm.freshLookups).toBeGreaterThan(0);
  expect(graphMeaning(warm.graph)).toEqual(graphMeaning(cold.graph));
}, 60_000);

it('restores unaffected sibling projects and runs incremental observation when a peer adds or deletes a governed file', () => {
  const workspace = fixture({
    'package-lock.json': defaultFixtureFiles['package-lock.json'],
  });
  workspace.writeFiles({
    'limina.config.mjs':
      "export default {scope:{source:{include:['packages/*/src/**/*.ts']},checkers:{tsc:{include:['packages/*/tsconfig.json']}}}};",
    'package.json': JSON.stringify({
      name: 'workspace',
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/a/src/keep.ts': 'export const keep = 1;',
    'packages/a/src/unused.ts': 'export const unused = 1;',
    'packages/b/src/b.ts': 'export const b = 1;',
  });
  for (const name of ['a', 'b']) {
    workspace.writeJson(`packages/${name}/package.json`, {
      name: `@test/${name}`,
      private: true,
    });
    workspace.writeJson(`packages/${name}/tsconfig.json`, {
      compilerOptions: {
        composite: true,
        declaration: true,
        ...declarationGovernanceCompilerOptions,
        outDir: 'dist',
      },
      include: ['src'],
    });
  }

  const seed = workspace.runCache();
  expect(cacheCount(seed, 'semanticPrograms')).toBe(2);
  const expectIncrementalStep = (expectedRestoredImporters: number) => {
    const result = workspace.runCache();
    expect(graphMeaning(result.graph)).toEqual(
      graphMeaning(workspace.runCache({ cache: false }).graph),
    );
    expect(cacheCount(result, 'semanticPrograms')).toBe(1);
    expect(cacheCount(result, 'restoredContexts')).toBe(1);
    expect(cacheCount(result, 'partialContexts')).toBe(1);
    expect(cacheCount(result, 'restoredImporters')).toBe(
      expectedRestoredImporters,
    );
  };

  // Add a governed file in packages/a without touching any tsconfig.json.
  workspace.write('packages/a/src/added.ts', 'export const added = 1;');
  expectIncrementalStep(2);

  // Delete an unreferenced governed file in packages/a without touching any tsconfig.json.
  rmSync(workspace.file('packages/a/src/unused.ts'));
  expectIncrementalStep(1);

  // Next unchanged run restores both packages with 0 Programs.
  const settled = workspace.runCache();
  expectRestoredFacts(settled);
  expect(cacheCount(settled, 'semanticPrograms')).toBe(0);
}, 60_000);
