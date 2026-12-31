import type { ResolvedLiminaConfig } from '#config/runner';
import { workflowMode } from '#utils/workflow-mode';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'pathe';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CoreSubscriptionViolationError,
  createAnalysisProviders,
  PackageArtifactProvider,
  planCapabilitySubscriptions,
  planRuleSubscriptions,
} from '../core';
import { ANALYSIS_SCHEMA } from '../core/analysis-cache/contracts';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import {
  invocationSnapshot,
  snapshotPublication,
} from '../core/analysis-cache/snapshot-records';
import { parseStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  encodeAnalysisBlocks,
  readAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';
import { nativeConfigContextKey } from '../core/project-dependencies/provider';
import { getExplicitResolutionMode } from '../core/project-dependencies/resolution-mode';
import {
  collectProjectDependencies,
  collectRuntimeProjectDependencies,
  createProjectDependencyCaches,
} from '../core/project-dependencies/runner';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic';
import { extractFileDependencyFacts } from '../core/typescript-semantic/file-dependency-facts';
import { nativeContextInputs } from '../core/typescript-semantic/native-context-inputs';
import { isLiveNativeInventory } from '../core/typescript-semantic/native-context-inventory';
import { NativeObservationAdapter } from '../core/typescript-semantic/native-observation-adapter';
import { parseTypeScriptProjectConfig } from '../core/typescript-semantic/project-references';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { planPipelineSubscriptions } from '../pipeline/steps';
import { LiminaPreflightManager } from '../preflight';
import { AnalysisCacheBlocks } from '../preflight/analysis-cache-blocks';
import { withTemporaryKnipConfig } from '../source-check/knip/temporary';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import { collectSourceConfigCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';
import { linkSemanticWorkspacePackages } from './helpers/semantic-repair';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const observed = observeNativeIssuance();

type AnalysisProviders = ReturnType<typeof createAnalysisProviders>;
type AnalysisProvidersOptions = Parameters<typeof createAnalysisProviders>[3];
type DependencyGraph = Awaited<
  ReturnType<AnalysisProviders['buildGraph']['getGraph']>
>;
type ProjectDependencyContext = Parameters<typeof nativeConfigContextKey>[0];

const lockedTypeScriptAuthority = {
  family: 'typescript' as const,
  kind: 'locked' as const,
  source: 'baseline' as const,
};

function expectArchivedProjection(actual: unknown, issued: unknown): void {
  expect(issued).toBeDefined();
  expect(actual).toEqual(issued);
  expect(Object.isFrozen(actual)).toBe(true);
  if (workflowMode() === 'active') expect(actual).not.toBe(issued);
  else expect(actual).toBe(issued);
}

function createTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

function createWorkspaceFixture(
  files: Record<string, string>,
  overrides: Partial<ResolvedLiminaConfig> = {},
) {
  const rawRoot = mkdtempSync(path.join(tmpdir(), 'limina-060-facts-'));
  const rootDirectory = realpathSync.native(rawRoot);
  const resolvePath = createFixturePathResolver(rootDirectory);
  const defaults: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    ...files,
  };
  for (const [relativePath, content] of Object.entries(defaults)) {
    const absolutePath = path.join(rootDirectory, relativePath);
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content);
  }
  const config = withFixtureGovernanceRoot({
    configPath: resolvePath('limina.config.mts'),
    rootDir: resolvePath(),
    regions: {
      checkers: {
        tsc: { include: ['tsconfig.json', '**/tsconfig.json'] },
      },
    },
    ...overrides,
  });
  const cleanup = () => rmSync(rootDirectory, { force: true, recursive: true });
  cleanups.push(cleanup);
  return { config, path: resolvePath, rootDir: rootDirectory, cleanup };
}

function createManagedPreflight(
  options: ConstructorParameters<typeof LiminaPreflightManager>[0],
): LiminaPreflightManager {
  const preflight = new LiminaPreflightManager(options);
  cleanups.push(() => preflight.dispose());
  return preflight;
}

async function withProviders<T>(
  config: ResolvedLiminaConfig,
  options: AnalysisProvidersOptions,
  run: (providers: AnalysisProviders) => Promise<T> | T,
): Promise<T> {
  const providers = createAnalysisProviders(
    config,
    undefined,
    undefined,
    options,
  );
  try {
    return await run(providers);
  } finally {
    providers.dispose();
  }
}

function packageJson(
  name: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ name, ...extra });
}

function createTsconfig(
  include: readonly string[],
  compilerOptions: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'bundler',
      noEmit: true,
      skipLibCheck: true,
      target: 'ES2022',
      ...compilerOptions,
    },
    include,
  });
}

const outputProjectionTsconfig = JSON.stringify({
  compilerOptions: {
    module: 'ESNext',
    moduleResolution: 'Bundler',
    noLib: true,
    types: [],
  },
  include: ['src/*.ts'],
  liminaOptions: { outputs: { rootDir: './src' } },
});

function singlePackageFiles(): Record<string, string> {
  return {
    'packages/a/package.json': packageJson('@example/a'),
    'packages/a/src/index.ts': 'export const a = 1;\n',
    'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
  };
}

function findGovernedUnit(graph: DependencyGraph, configPath: string) {
  return graph.governedSources
    .values()
    .flatMap((units) => units.values())
    .find((unit) => unit.configPath === configPath);
}

function findNativeSnapshot(
  analysis: NonNullable<DependencyGraph['dependencyAnalysis']>,
  isMatchingSnapshot: (
    snapshot: ReturnType<typeof observed>['snapshot'],
  ) => boolean,
) {
  return analysis
    .nativeEvidence!.map(observed)
    .find(({ snapshot }) => isMatchingSnapshot(snapshot))!.snapshot;
}

async function createLinkedWorkspace(
  files: Record<string, string>,
  packageBExports: unknown = { '.': './src/index.ts' },
) {
  const fixture = createWorkspaceFixture({
    'packages/a/package.json': packageJson('@example/a', {
      type: 'module',
      dependencies: { '@example/b': 'workspace:*' },
    }),
    'packages/b/package.json': packageJson('@example/b', {
      type: 'module',
      exports: packageBExports,
    }),
    ...files,
  });
  await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);
  return fixture;
}

function createDependencyContext(options: {
  configPath: string;
  packageRootDir: string;
  fileNames: string[];
  compilerOptions?: ts.CompilerOptions;
  extensions?: string[];
  generation?: number;
  packageRootByFileName?: Map<string, string>;
  semanticAuthority?: ProjectDependencyContext['semanticAuthority'];
  workspaceSourceBoundary?: ProjectDependencyContext['workspaceSourceBoundary'];
}): ProjectDependencyContext {
  return {
    compilerOptions: options.compilerOptions ?? {},
    configPath: options.configPath,
    extensions: options.extensions ?? ['.ts'],
    fileNames: options.fileNames,
    generation: options.generation ?? 0,
    packageRootByFileName:
      options.packageRootByFileName ?? new Map<string, string>(),
    packageRootDir: options.packageRootDir,
    references: [],
    resolverConfigPath: options.configPath,
    semanticAuthority: options.semanticAuthority ?? lockedTypeScriptAuthority,
    workspaceSourceBoundary:
      options.workspaceSourceBoundary ?? createWorkspaceSourceBoundary([]),
  };
}

function parseFutureSnapshot(
  cache: NativeAnalysisCache,
  identity: string,
  configVersion: string,
) {
  const rawSnapshot = cache.snapshot();
  rawSnapshot.header.baselineTime = Date.now() + 10_000;
  return parseStoredAnalysisSnapshot(rawSnapshot, identity, configVersion);
}

describe('0.6.0 Core fact production, subscriptions, and cache contracts', () => {
  it('plans built-in capability subscriptions in acyclic topological order and skips semantic cache for package/release pipelines', () => {
    const packagePlan = planCapabilitySubscriptions([
      'package:check',
      'release:check',
    ]);
    expect(packagePlan.requiresSemanticFacts).toBe(false);
    expect(packagePlan.products).toEqual(['workspace']);

    const fullPlan = planCapabilitySubscriptions([
      'graph:check',
      'source:check',
      'proof:check',
    ]);
    expect(fullPlan.requiresSemanticFacts).toBe(true);
    const stages = fullPlan.producers.map((producer) => producer.stage);
    expect(stages.indexOf('stage-a')).toBeLessThan(stages.indexOf('stage-b1'));
    expect(stages.indexOf('stage-b1')).toBeLessThan(stages.indexOf('stage-b2'));

    const fixture = createWorkspaceFixture(singlePackageFiles(), {
      pipelines: {
        pkg: ['package:check'],
        release: ['release:check'],
        graph: ['graph:check'],
      },
    });
    const requiresSemanticFacts = (name?: string) =>
      planPipelineSubscriptions(fixture.config, name).requiresSemanticFacts;
    expect(requiresSemanticFacts('pkg')).toBe(false);
    expect(requiresSemanticFacts('release')).toBe(false);
    expect(requiresSemanticFacts('graph')).toBe(true);
    expect(requiresSemanticFacts('missing')).toBe(false);
    expect(requiresSemanticFacts()).toBe(true);
  });

  it('assigns distinct instance-scoped snapshotTokens to separate preflight managers on the same root', () => {
    const fixture = createWorkspaceFixture(singlePackageFiles());
    const first = createManagedPreflight({ config: fixture.config });
    const second = createManagedPreflight({ config: fixture.config });
    expect(first.run.snapshotToken).not.toBe(second.run.snapshotToken);
  });

  it('enumerates Proof expected source files without triggering generated graph preparation', async () => {
    const fixture = createWorkspaceFixture(singlePackageFiles());
    const preflight = createManagedPreflight({
      config: fixture.config,
      generatedGraphProvider: async () => {
        throw new Error(
          'Generated graph must not be requested for physical source enumeration.',
        );
      },
    });
    const files = await preflight.ensureExpectedSourceFiles();
    expect([...files]).toContain(fixture.path('packages/a/src/index.ts'));
  });

  it('reuses locked Native facts for ordinary imports while retaining Runtime-only resolution for require.resolve', async () => {
    const fixture = await createLinkedWorkspace({
      'packages/a/src/index.ts': [
        "export { value } from '@example/b';",
        "export const resolved = require.resolve('@example/b');",
        '',
      ].join('\n'),
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
      'packages/b/src/index.ts': 'export const value = 42;\n',
      'packages/b/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    await withProviders(fixture.config, undefined, async (providers) => {
      const graph = await providers.buildGraph.getGraph();
      const unitA = findGovernedUnit(
        graph,
        fixture.path('packages/a/tsconfig.json'),
      );
      expect(unitA).toBeDefined();

      const parsedProject = await providers.tsconfig.getProject(
        unitA!.configPath,
        unitA!.context,
      );
      const caches = providers.projectDependencies;
      const context = createDependencyContext({
        compilerOptions: parsedProject.options,
        configPath: unitA!.configPath,
        extensions: [...unitA!.context.extensions],
        fileNames: [...unitA!.ownedFileNames],
        generation: providers.artifactNamespace.generation,
        packageRootByFileName: new Map(
          unitA!.ownedFileNames.map((file) => [
            file,
            fixture.path('packages/a'),
          ]),
        ),
        packageRootDir: fixture.path('packages/a'),
        semanticAuthority: parsedProject.semanticAuthority!,
        workspaceSourceBoundary: createWorkspaceSourceBoundary(
          unitA!.ownedFileNames,
        ),
      });

      const beforeReuses = caches.factCounters?.nativeResolutionReuses ?? 0;
      const firstRuntime = collectRuntimeProjectDependencies({
        caches,
        context,
        importAnalysis: providers.imports.context,
      });
      const secondRuntime = collectRuntimeProjectDependencies({
        caches,
        context,
        importAnalysis: providers.imports.context,
      });

      expect(firstRuntime.dependencies).toHaveLength(2);
      expect(secondRuntime.dependencies).toHaveLength(2);
      expect(
        (caches.factCounters?.nativeResolutionReuses ?? 0) - beforeReuses,
      ).toBeGreaterThanOrEqual(2);
      expect(caches.runtimeSourceResolvers?.size).toBe(1);
      expect(providers.facts.hasWorkspaceSourceBoundary()).toBe(true);

      const isolatedCaches = createProjectDependencyCaches();
      const cold = collectProjectDependencies({
        caches: isolatedCaches,
        context,
        importAnalysis: providers.imports.context,
      });
      expect(cold.dependencies.length).toBeGreaterThanOrEqual(1);
      expect(isolatedCaches.nativeContextsByConfig?.size).toBe(1);
    });
  });

  it('keeps ordered external declaration bindings when no workspace declaration is selected', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': packageJson('@example/a', {
        dependencies: { dep: '1.0.0' },
      }),
      'packages/a/tsconfig.json': createTsconfig(['src/*.ts']),
      'packages/a/src/index.ts': [
        'export type { T } from "dep";',
        'export type { Local } from "../../../unmanaged/dep/index";',
      ].join('\n'),
      'node_modules/dep/package.json': '{"name":"dep","types":"index.d.ts"}',
      'node_modules/dep/index.d.ts': 'export type { T } from "./detail";',
      'node_modules/dep/detail.d.ts': 'export type T = number;',
      'unmanaged/dep/index.d.ts': 'export type { Local } from "./detail";',
      'unmanaged/dep/detail.d.ts': 'export type Local = string;',
    });
    await withProviders(fixture.config, undefined, async (providers) => {
      const graph = await providers.buildGraph.getGraph();
      const analysis = graph.dependencyAnalysis!;
      expect(analysis.declarationContexts).toEqual([]);
      const evidence = analysis.declarationEvidence![0]!;
      const rows = evidence.declarations;
      const proof = findNativeSnapshot(
        analysis,
        (snapshot) => snapshot.contexts[0]?.id === evidence.contextId,
      );
      const relations = proof.relations.filter(
        (row) => row.kind === 'declaration-consumption',
      );
      const lexicalPaths = rows.map((row) => row.file.lexicalPath);
      expect(lexicalPaths).toEqual(
        expect.arrayContaining([
          fixture.path('node_modules/dep/index.d.ts'),
          fixture.path('unmanaged/dep/index.d.ts'),
          fixture.path('unmanaged/dep/detail.d.ts'),
        ]),
      );
      expect(lexicalPaths).not.toContain(
        fixture.path('node_modules/dep/detail.d.ts'),
      );
      expect(rows).toHaveLength(relations.length);
      for (const [index, row] of rows.entries()) {
        expectArchivedProjection(row.file, relations[index]!.file);
        expectArchivedProjection(row.requestIds, relations[index]!.requestIds);
      }
      expect(Object.isFrozen(rows)).toBe(true);
      expect(evidence.declarations).toBe(rows);
    });
  });

  it('preserves the selected declaration and its external request inventory after ownership release', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': packageJson('@example/a', {
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
      'packages/a/tsconfig.json': outputProjectionTsconfig,
      'packages/a/src/index.ts':
        'export type { Value } from "../../b/src/api";',
      'packages/b/package.json': packageJson('@example/b', {
        type: 'module',
      }),
      'packages/b/tsconfig.json': outputProjectionTsconfig,
      'packages/b/src/index.ts': 'export {};',
      'packages/b/src/api.d.ts':
        'export type { Value } from "../../../unmanaged/external-value/index";',
      'unmanaged/external-value/index.d.ts':
        'export type { Value } from "./detail";',
      'unmanaged/external-value/detail.d.ts':
        'import type { Some } from "ambient-name"; export type Value = Some;',
      'packages/b/src/ambient.d.ts':
        'declare module "ambient-name" { export type Some = number; }',
    });
    const autoConfig = {
      ...fixture.config,
      regions: {
        scope: fixture.config.regions?.scope,
        checkers: { auto: {} },
      },
    };
    await withProviders(
      autoConfig,
      { subscriptionPlan: planCapabilitySubscriptions(['graph:prepare']) },
      async (providers) => {
        const owner = fixture.path('packages/b/tsconfig.json');
        const graph = await providers.buildGraph.getGraph();
        const analysis = graph.dependencyAnalysis!;
        expect(analysis.declarationValidation?.state).toBe('admitted');
        expect(analysis.declarationContexts).toContainEqual(
          expect.objectContaining({
            consumerConfig: fixture.path('packages/a/tsconfig.json'),
            selection: expect.objectContaining({
              state: 'selected',
              config: owner,
            }),
          }),
        );
        const evidence = analysis.declarationEvidence!.find(
          (row) => row.sourceConfig === owner,
        )!;
        const origins = evidence.requestOrigins;
        const target = fixture.path('unmanaged/external-value/detail.d.ts');
        expect(origins).toContainEqual(
          expect.objectContaining({
            file: fixture.path('unmanaged/external-value/index.d.ts'),
            specifier: './detail',
            binding: expect.objectContaining({ target }),
          }),
        );
        expect(Object.isFrozen(evidence)).toBe(true);
        expect(Object.isFrozen(origins)).toBe(true);
        expect(evidence.requestOrigins).toBe(origins);
        const facts = graph.ownershipPlan.dependencyFacts;
        expect(facts.map(({ importRecord }) => importRecord.specifier)).toEqual(
          [
            '../../b/src/api',
            '../../../unmanaged/external-value/index',
            'ambient-name',
          ],
        );
        expect(facts[2]!.supplementalDiscovery?.state).toBe('unresolved');
        expect(facts[2]).toHaveProperty('supplementalCoverage', undefined);
        expect(facts[2]!.nativeEvidence?.obligation?.existence.state).toBe(
          'absent',
        );
        const binding = facts[1]!.nativeEvidence!;
        const proof = findNativeSnapshot(
          analysis,
          (snapshot) => snapshot.contexts[0]?.id === binding.origin.context.id,
        );
        expectArchivedProjection(
          binding.origin,
          proof.requests.find(({ id }) => id === binding.requestId)?.origin,
        );
        expectArchivedProjection(
          binding.obligation,
          proof.obligations.find((row) => row.id === binding.obligation?.id),
        );
        expect(graph.ownershipPlan.dependencyFacts).toBe(facts);
      },
    );
  });

  it('re-adopts the archived source proof for subscribed runtime work after graph preparation', async () => {
    const fixture = await createLinkedWorkspace({
      'packages/a/src/index.ts':
        'export type { Value } from "../../b/src/index"; export const resolved = require.resolve("@example/b");',
      'packages/a/tsconfig.json': outputProjectionTsconfig,
      'packages/b/src/index.ts': 'export interface Value { value: number }',
      'packages/b/tsconfig.json': outputProjectionTsconfig,
    });
    const sourceConfig = fixture.path('packages/a/tsconfig.json');
    const subscriptionPlan = planCapabilitySubscriptions([
      'graph:prepare',
      'source:check',
    ]);
    const run = (cache?: NativeAnalysisCache, isPaged = false) =>
      withProviders(
        fixture.config,
        { analysisCache: cache, subscriptionPlan },
        async (providers) => {
          const memos = providers.projectDependencies.nativeContextsByConfig!;
          let queriesBeforeBorrow: number | undefined;
          const query = cache && vi.spyOn(cache, 'queryRuntime');
          const borrowContext = cache?.borrowCurrentContext.bind(cache);
          const borrow =
            cache &&
            vi
              .spyOn(cache, 'borrowCurrentContext')
              .mockImplementation((project, locator) => {
                const context = borrowContext!(project, locator);
                const id = context?.nativeEvidence?.contexts[0]?.id;
                if (
                  id !== undefined &&
                  project.configPath === sourceConfig &&
                  project.compilationObligationScope ===
                    'generated-declaration-project-v1' &&
                  memos
                    .values()
                    .some(
                      (memo) =>
                        memo.kind === 'archived' &&
                        memo.binding.evidenceContextId === id,
                    )
                )
                  queriesBeforeBorrow ??= query!.mock.calls.length;
                return context;
              });
          try {
            if (workflowMode() === 'active') {
              await providers.buildGraph.getOwnershipProjection();
              expect(memos.values().some((memo) => memo.kind !== 'live')).toBe(
                isPaged || cache === undefined,
              );
            }
            const graph = await providers.buildGraph.getGraph();
            const unit = findGovernedUnit(graph, sourceConfig)!;
            const runtime = providers.facts
              .createSubscribedView(subscriptionPlan)
              .getRuntimeProjectDependencies(unit);
            expect(runtime.failures).toEqual([]);
            if (cache === undefined && workflowMode() === 'active') {
              const deref = vi
                .spyOn(WeakRef.prototype, 'deref')
                .mockReturnValueOnce(undefined);
              try {
                const replay = providers.facts.getGovernedRuntime(unit)!;
                expect(replay).not.toBe(runtime);
                expect(replay).toEqual(runtime);
                expect(
                  Object.isFrozen(replay.dependencies[0]!.evidence.checker),
                ).toBe(true);
                expect(providers.facts.getGovernedRuntime(unit)).toBe(replay);
              } finally {
                deref.mockRestore();
              }
            }
            expect(queriesBeforeBorrow !== undefined).toBe(isPaged);
            if (isPaged && cache?.previous === undefined) {
              expect(queriesBeforeBorrow).toBeGreaterThan(0);
              expect(query?.mock.calls).toHaveLength(queriesBeforeBorrow!);
            }
            expect(
              memos.values().some((memo) => memo.kind === 'archived'),
            ).toBe(isPaged);
            if (cache !== undefined && workflowMode() === 'active') {
              const output = graph.outputProjections!.find(
                (receipt) => receipt.sourceConfig === sourceConfig,
              )!;
              const id = output.contextId!;
              const snapshot = findNativeSnapshot(
                graph.dependencyAnalysis!,
                (candidate) =>
                  candidate.contexts[0]?.inputs.config ===
                  output.generatedConfig,
              );
              const proof = snapshot.contexts[0]!;
              expect(proof.inputs.sourceConfig).toBe(sourceConfig);
              expect(cache.hasArchivedContext(id, proof.id)).toBe(isPaged);
              expect(cache.hasArchivedContext(id, 'other-proof')).toBe(false);
              if (isPaged && cache.previous === undefined) {
                const rows = cache.currentScopeRecords(output.generatedConfig);
                expect(rows.contexts[id]!.native!.snapshot).toBe(snapshot);
              }
            }
            return {
              edges: graph.dependencyEdges,
              configs: new Map(
                [...graph.generatedFiles].filter(([file]) =>
                  /tsconfig.*\.json$/.test(file),
                ),
              ),
              outputs: graph.outputProjections,
              runtime: runtime.dependencies.map((dependency) => [
                dependency.importRecord.kind,
                dependency.resolutionMode,
                dependency.resolvedFilePath,
                dependency.nativeFact?.nativeEvidence,
              ]),
            };
          } finally {
            borrow?.mockRestore();
            query?.mockRestore();
          }
        },
      );
    const baseline = await run();
    expect(baseline.runtime).toHaveLength(2);
    expect(baseline.configs.size).toBeGreaterThan(0);
    expect(baseline.edges.length).toBeGreaterThan(0);
    expect(baseline.outputs).toHaveLength(2);
    const cold = new NativeAnalysisCache('source-archive', undefined, 'cfg');
    expect(await run(cold, true)).toEqual(baseline);
    expect(cold.metrics.restoredContexts ?? 0).toBe(0);
    const namespace = createLiminaArtifactNamespace({
      rootDir: fixture.rootDir,
      generation: 0,
    });
    const blocks = new AnalysisCacheBlocks(
      namespace,
      path.join(namespace.rootDir, 'cache', 'source-archive'),
    );
    const snapshot = snapshotPublication(cold);
    snapshot.header.baselineTime = Date.now();
    const { index } = await blocks.write(snapshot);
    const previous = openStoredAnalysisSnapshot(
      index,
      (reference) => blocks.read(reference, 'read-block'),
      'source-archive',
      'cfg',
    );
    expect(previous).toBeDefined();
    const warm = new NativeAnalysisCache('source-archive', previous, 'cfg');
    expect(await run(warm, true)).toEqual(baseline);
    expect(warm.metrics.restoredContexts).toBeGreaterThan(0);
    const invocation = new EvidenceScope();
    try {
      const consumer = invocation.run(() => invocationSnapshot(cold));
      const facts = Object.values(consumer.importers).flatMap((row) =>
        Object.values(row.facts),
      );
      const source = Object.values(consumer.contexts).find(
        (row) => row.project.configPath === sourceConfig,
      );
      const request = source!.native!.snapshot.requests[0]!;
      const fact = facts.find(
        (item) => item.nativeEvidence?.requestId === request.id,
      );
      expect(fact?.nativeEvidence?.origin).toBe(request.origin);
      if (workflowMode() === 'active') {
        const { inventory, snapshot: proof } = source!.native!;
        const deref = WeakRef.prototype.deref;
        const evict = vi
          .spyOn(WeakRef.prototype, 'deref')
          .mockImplementation(function (this: WeakRef<object>) {
            const item = deref.call(this);
            return item === inventory || item === proof ? undefined : item;
          });
        try {
          const rows = cold.currentScopeRecords(sourceConfig);
          const native = Object.values(rows.contexts)[0]!.native!;
          expect(native.snapshot).not.toBe(proof);
          expect(native.snapshot).toEqual(proof);
          const importers = Object.values(rows.importers);
          const replayed = importers
            .flatMap((row) => Object.values(row.facts))
            .find((item) => item.nativeEvidence?.requestId === request.id);
          expect(replayed?.nativeEvidence?.origin).toBe(
            native.snapshot.requests[0]!.origin,
          );
          const restored = native.inventory;
          expect(restored).not.toBe(inventory);
          expect(restored).toEqual(inventory);
          expect(isLiveNativeInventory(restored)).toBe(false);
          expect(Object.isFrozen(restored.modules[0])).toBe(true);
          const occurrence = importers.flatMap((row) => row.occurrences)[0]!;
          expect(Object.isFrozen(occurrence.locator)).toBe(true);
        } finally {
          evict.mockRestore();
        }
      }
    } finally {
      invocation.dispose();
    }
    const unsealed = new NativeAnalysisCache(
      'source-archive',
      undefined,
      'cfg',
    );
    const finish = vi
      .spyOn(unsealed, 'finishProjectRecords')
      .mockImplementation(() => {});
    try {
      expect(await run(unsealed)).toEqual(baseline);
    } finally {
      finish.mockRestore();
    }
  });

  it('does not invoke Knip without a single explicit package target', async () => {
    const run = vi.fn();
    for (const workspaceNames of [[], ['a', 'b']]) {
      await expect(
        withTemporaryKnipConfig(
          {
            config: { $schema: '' },
            group: { workspaceNames },
            modules: [],
            rootDir: createTemporaryDirectory('limina-knip-gc-'),
            include: ['files'],
          },
          run,
        ),
      ).rejects.toThrow('exactly one workspace');
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('reclaims expired unreachable cache blocks while preserving active and grace-window blocks', async () => {
    const temporaryRoot = createTemporaryDirectory('limina-cache-gc-');
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: temporaryRoot,
    });
    const cacheDirectory = path.join(
      namespace.rootDir,
      'cache',
      'analysis-v2',
      'test',
    );
    const scopeDirectory = path.join(cacheDirectory, 'scopes', 'shared');
    mkdirSync(scopeDirectory, { recursive: true });

    const activeDigest = 'a'.repeat(64);
    const recentDigest = 'b'.repeat(64);
    const expiredDigest = 'c'.repeat(64);
    const blockFile = (digest: string) =>
      path.join(scopeDirectory, `${digest}.liminainfo`);
    const activeFile = blockFile(activeDigest);
    const recentFile = blockFile(recentDigest);
    const expiredFile = blockFile(expiredDigest);

    writeFileSync(activeFile, 'active-payload');
    writeFileSync(recentFile, 'recent-unreachable');
    writeFileSync(expiredFile, 'expired-unreachable');

    const now = Date.now();
    const oldTime = new Date(now - 60 * 60 * 1000);
    utimesSync(activeFile, oldTime, oldTime);
    utimesSync(expiredFile, oldTime, oldTime);

    const blocks = new AnalysisCacheBlocks(namespace, cacheDirectory);
    const report = await blocks.sweepUnreachable(
      [
        {
          scope: null,
          kind: 'ledger',
          digest: activeDigest,
          bytes: Buffer.byteLength('active-payload'),
        },
      ],
      { graceMs: 10 * 60 * 1000, now },
    );

    expect(report.reclaimedBlocks).toBe(1);
    expect(report.reclaimedBytes).toBe(
      Buffer.byteLength('expired-unreachable'),
    );
    expect(report.activeReferencedBytes).toBe(
      Buffer.byteLength('active-payload'),
    );
    expect(report.retainedBytes).toBe(
      Buffer.byteLength('active-payload') +
        Buffer.byteLength('recent-unreachable'),
    );
    expect(existsSync(activeFile)).toBe(true);
    expect(existsSync(recentFile)).toBe(true);
    expect(existsSync(expiredFile)).toBe(false);
  });

  it('deduplicates concurrent and sequential tarball packing in PackageArtifactProvider', async () => {
    const provider = new PackageArtifactProvider();
    let invocations = 0;
    const packFunction = async () => {
      invocations += 1;
      await Promise.resolve();
      return {
        tarball: Buffer.from('tarball-bytes'),
        tarballName: 'example-1.0.0.tgz',
      };
    };

    const [first, second] = await Promise.all([
      provider.getOrPackTarball('/tmp/pkg-a/dist', packFunction),
      provider.getOrPackTarball('/tmp/pkg-a/dist', packFunction),
    ]);
    const third = await provider.getOrPackTarball(
      '/tmp/pkg-a/dist',
      packFunction,
    );

    expect(invocations).toBe(1);
    expect(first.digest).toBe(second.digest);
    expect(second.digest).toBe(third.digest);
    expect(provider.getStats()).toEqual({ packCount: 1, reuseCount: 2 });
    provider.dispose();
  });

  it('enforces subscription boundaries and deduplicates runtime dependency collections by WorkIdentity', async () => {
    const fixture = createWorkspaceFixture(singlePackageFiles());
    await withProviders(
      fixture.config,
      {
        subscriptionPlan: planCapabilitySubscriptions([
          'source:check',
          'graph:check',
        ]),
      },
      async (providers) => {
        const ownership = await providers.buildGraph.getOwnershipProjection();
        expect(ownership.selections.length).toBeGreaterThanOrEqual(1);
        expect(providers.facts.hasWorkspaceSourceBoundary()).toBe(true);

        const packageView = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['package:check']),
        );
        expect(() => packageView.getWorkspaceSourceBoundary()).toThrow(
          CoreSubscriptionViolationError,
        );

        const graphView = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['graph:check']),
        );
        const sourceView = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['source:check']),
        );
        const graph = await providers.buildGraph.getGraph();
        const unitA = findGovernedUnit(
          graph,
          fixture.path('packages/a/tsconfig.json'),
        );
        expect(unitA).toBeDefined();
        expect(() => packageView.getRuntimeProjectDependencies(unitA!)).toThrow(
          CoreSubscriptionViolationError,
        );
        const counters = providers.facts.getFactCounters();
        const fromGraph = graphView.getRuntimeProjectDependencies(unitA!);
        const fromSource = sourceView.getRuntimeProjectDependencies(unitA!);
        expect(fromSource).toBe(fromGraph);
        expect(providers.facts.getFactCounters()).toEqual(counters);
      },
    );
  });

  it('selectively reads only subscribed scope blocks from sharded analysis snapshots', () => {
    const snapshot = {
      header: {
        version: 29,
        identity: 'test-identity',
        configVersion: 'test-config',
        revision: 'rev-1',
        baselineTime: 1,
      },
      configModules: [],
      inputs: {},
      files: {},
      queries: {},
      runtimeQueries: {},
      importers: {},
      projects: {},
      contexts: {},
      vueContexts: {},
      moduleProjections: {},
      sourceConfigs: {
        '/repo/packages/a/tsconfig.json': {
          configPath: '/repo/packages/a/tsconfig.json',
          digest: 'a',
        },
        '/repo/packages/b/tsconfig.json': {
          configPath: '/repo/packages/b/tsconfig.json',
          digest: 'b',
        },
      },
    } as never;

    const storedBlocks = new Map<string, Buffer>();
    const references = [];
    for (const block of encodeAnalysisBlocks(snapshot)) {
      storedBlocks.set(block.reference.digest, block.bytes);
      references.push(block.reference);
    }

    const readScopes: (string | null)[] = [];
    const restored = readAnalysisBlocks(
      {
        header: (snapshot as { header: unknown }).header,
        configModules: [],
        storage: { version: ANALYSIS_STORAGE, blocks: references },
      },
      (reference) => {
        readScopes.push(reference.scope);
        return storedBlocks.get(reference.digest)!;
      },
      { filter: { scopes: new Set(['/repo/packages/a/tsconfig.json']) } },
    ) as { sourceConfigs: Record<string, unknown> };

    expect(Object.keys(restored.sourceConfigs)).toEqual([
      '/repo/packages/a/tsconfig.json',
    ]);
    expect(readScopes).not.toContain('/repo/packages/b/tsconfig.json');
    expect(readScopes).toContain('/repo/packages/a/tsconfig.json');
  });

  it('plans rule-level subscriptions and distinguishes Stage A/B1-only rules from Stage B2 rules', () => {
    for (const rule of [
      'proof:source-coverage',
      'proof:ancestor-entry',
    ] as const) {
      const proof = planRuleSubscriptions([rule]);
      expect(proof.requiresSemanticFacts).toBe(false);
      expect(proof.requiresStageB2).toBe(false);
      expect(proof.products).toContain('membership');
      expect(proof.products).not.toContain('graph');
    }
    for (const rule of [
      'source:tsconfig-scope',
      'source:project-ownership',
      'source:import-policy',
    ] as const) {
      const plan = planRuleSubscriptions([rule]);
      expect(plan.requiresStageB2).toBe(false);
      expect(plan.products).toContain('ownership');
      expect(plan.products).not.toContain('resource');
    }

    const sourceImportPlan = planRuleSubscriptions(['source:import-authority']);
    expect(sourceImportPlan.requiresSemanticFacts).toBe(true);
    expect(sourceImportPlan.requiresStageB2).toBe(false);
    expect(sourceImportPlan.products).toContain('runtime-only');
    expect(sourceImportPlan.products).not.toContain('graph');

    const graphReferencePlan = planRuleSubscriptions([
      'graph:reference-completeness',
    ]);
    expect(graphReferencePlan.requiresSemanticFacts).toBe(true);
    expect(graphReferencePlan.requiresStageB2).toBe(true);
    expect(graphReferencePlan.products).toContain('graph');
  });

  it('completes Stage B1 ownership projection via CoreOwnershipProvider without triggering Stage B2 graph preparation', async () => {
    const fixture = createWorkspaceFixture(singlePackageFiles());
    const preflight = createManagedPreflight({
      config: fixture.config,
      generatedGraphProvider: async () => {
        throw new Error(
          'Stage B2 generated graph must not be requested for Stage B1 ownership projection.',
        );
      },
    });
    const ownership = await preflight.ensureOwnershipProjection();
    expect(ownership.selections.length).toBeGreaterThanOrEqual(1);
    expect(preflight.providers.facts.hasWorkspaceSourceBoundary()).toBe(true);
  });

  it('qualifies identical relative literals by their enclosing namespace or ambient module', () => {
    const text = [
      'declare namespace N { import A = require("./same"); }',
      'declare module "pkg" { import B = require("./same"); }',
      'declare module "other" {}',
      'declare module "pkg" { import C = require("bare"); }',
    ].join('\n');
    const facts = extractFileDependencyFacts('ambient.d.ts', text, 'v1');
    expect(
      facts.requests.map(({ occurrence, governance, expansion }) => [
        occurrence.specifier,
        occurrence.locator.occurrence,
        governance,
        expansion,
      ]),
    ).toEqual([
      ['./same', 0, true, true],
      ['./same', 1, false, false],
      ['bare', 0, true, true],
      ['pkg', 0, true, false],
      ['other', 0, true, false],
      ['pkg', 1, true, false],
    ]);
  });

  it('extracts strictly context-neutral FileDependencyFacts when reusing Bounded Program SourceFiles', () => {
    const cases: Record<string, string> = {
      '/virtual/plain.ts': 'const value = 1;\n',
      '/virtual/plain.mts': 'const value = 1;\n',
      '/virtual/plain.cts': 'const value = 1;\n',
      '/virtual/ambient.d.ts': [
        'declare module "ambient" {',
        '  import "./relative-inside-ambient";',
        '}',
        'export declare class Derived extends require("pkg").Base {}',
        '',
      ].join('\n'),
      '/virtual/ambient-script.d.ts':
        'declare module "ambient" { import "./relative"; }\n',
      '/virtual/jsx.tsx':
        '/** @jsxRuntime automatic */\nexport const el = <div />;\n',
      '/virtual/invalid-mode.ts':
        'import type { A } from "pkg" with { "resolution-mode": "invalid" };\n',
      '/virtual/valid-mode.ts':
        'import type { A } from "pkg" with { "resolution-mode": "require" };\n',
      '/virtual/cjs.js': 'const a = require("./a");\nmodule.exports = a;\n',
      '/virtual/data.json': '{"a": 1}\n',
    };
    const optionMatrices: ts.CompilerOptions[] = [
      { moduleDetection: ts.ModuleDetectionKind.Legacy, allowJs: true },
      { moduleDetection: ts.ModuleDetectionKind.Auto, allowJs: true },
      { moduleDetection: ts.ModuleDetectionKind.Force, allowJs: true },
      {
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        allowJs: true,
        resolveJsonModule: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    ];
    for (const options of optionMatrices) {
      const host = ts.createCompilerHost(options, true);
      host.fileExists = (fileName) => Object.hasOwn(cases, fileName);
      host.readFile = (fileName) => cases[fileName];
      host.getSourceFile = (fileName, languageVersion) =>
        Object.hasOwn(cases, fileName)
          ? ts.createSourceFile(
              fileName,
              cases[fileName]!,
              languageVersion,
              true,
            )
          : undefined;
      const program = ts.createProgram(Object.keys(cases), options, host);
      for (const [fileName, text] of Object.entries(cases)) {
        const programFile = program.getSourceFile(fileName);
        expect(programFile).toBeDefined();
        const neutral = extractFileDependencyFacts(fileName, text, 'v1');
        const reused = extractFileDependencyFacts(
          fileName,
          text,
          'v1',
          programFile,
        );
        expect(reused).toEqual(neutral);
      }
    }
  });

  it('resolves require, require.resolve, and createRequire aliases under CommonJS in NodeNext .mts modules (0.6.0)', async () => {
    const nodeNextOptions = {
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
    };
    const fixture = await createLinkedWorkspace(
      {
        'packages/a/src/index.mts': [
          "import { createRequire } from 'node:module';",
          "import { esmValue } from '@example/b';",
          'const req = createRequire(import.meta.url);',
          "const freeReq = require('@example/b');",
          "const freeResolve = require.resolve('@example/b');",
          "const aliasReq = req('@example/b');",
          "const aliasResolve = req.resolve('@example/b');",
          'export const all = [esmValue, freeReq, freeResolve, aliasReq, aliasResolve];',
          '',
        ].join('\n'),
        'packages/a/tsconfig.json': createTsconfig(
          ['src/**/*.mts'],
          nodeNextOptions,
        ),
        'packages/b/dist/esm.d.mts': 'export declare const esmValue: number;\n',
        'packages/b/src/cjs.cts': 'export const cjsValue = 1;\n',
        'packages/b/tsconfig.json': createTsconfig(
          ['src/**/*.cts'],
          nodeNextOptions,
        ),
      },
      { '.': { import: './dist/esm.d.mts', require: './src/cjs.cts' } },
    );
    const sourcePlan = planCapabilitySubscriptions(['source:check']);
    await withProviders(
      fixture.config,
      { subscriptionPlan: sourcePlan },
      async (providers) => {
        const graph = await providers.buildGraph.getGraph();
        const unitA = findGovernedUnit(
          graph,
          fixture.path('packages/a/tsconfig.json'),
        );
        expect(unitA).toBeDefined();
        const runtime = providers.facts
          .createSubscribedView(sourcePlan)
          .getRuntimeProjectDependencies(unitA!);
        const bDependencies = runtime.dependencies.filter(
          (dependency) => dependency.importRecord.specifier === '@example/b',
        );
        const cjsTarget = fixture.path('packages/b/src/cjs.cts');
        expect(
          bDependencies.map((dependency) => ({
            kind: dependency.importRecord.kind,
            mode: dependency.resolutionMode,
            target: dependency.resolvedFilePath,
          })),
        ).toEqual([
          {
            kind: 'static',
            mode: 'import',
            target: fixture.path('packages/b/dist/esm.d.mts'),
          },
          { kind: 'commonjs', mode: 'require', target: cjsTarget },
          { kind: 'require-resolve', mode: 'require', target: cjsTarget },
          { kind: 'commonjs', mode: 'require', target: cjsTarget },
          { kind: 'require-resolve', mode: 'require', target: cjsTarget },
        ]);
      },
    );
  });

  it('reuses locked Native facts for import type and noResolve targets, preserves .ts JSDoc and JS shadowed require, and enforces subscription gates', async () => {
    const fixture = await createLinkedWorkspace({
      'packages/a/src/index.ts': [
        "import type { Value } from '@example/b';",
        '/** @type {import("@example/b").Value} */',
        'export const hinted: Value = 1;',
        '',
      ].join('\n'),
      'packages/a/src/shadow.js': [
        'export function run(require) {',
        "  return require('@example/b');",
        '}',
        '',
      ].join('\n'),
      'packages/a/tsconfig.json': createTsconfig(
        ['src/**/*.ts', 'src/**/*.js'],
        { allowJs: true, noResolve: true },
      ),
      'packages/b/src/index.ts': 'export type Value = number;\n',
      'packages/b/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    const baseContext = createDependencyContext({
      configPath: fixture.path('packages/a/tsconfig.json'),
      fileNames: [fixture.path('packages/a/src/index.ts')],
      packageRootDir: fixture.path('packages/a'),
    });

    // Verify subscription gate rejects runtime-only production when plan omits runtime-only.
    await withProviders(
      fixture.config,
      { subscriptionPlan: planCapabilitySubscriptions(['proof:check']) },
      (gatedProviders) => {
        expect(() =>
          gatedProviders.facts.prepareRuntimeProjectDependencies({
            context: baseContext,
            importAnalysis: gatedProviders.imports.context,
          }),
        ).toThrow(CoreSubscriptionViolationError);
      },
    );

    // Verify paths declaration order sensitivity in nativeConfigContextKey.
    const keyFirst = nativeConfigContextKey({
      ...baseContext,
      compilerOptions: { paths: { '@/*': ['./a/*'], '@a/*': ['./b/*'] } },
    });
    const keySwapped = nativeConfigContextKey({
      ...baseContext,
      compilerOptions: { paths: { '@a/*': ['./b/*'], '@/*': ['./a/*'] } },
    });
    expect(keyFirst).not.toBe(keySwapped);

    const sourcePlan = planCapabilitySubscriptions(['source:check']);
    await withProviders(
      fixture.config,
      { subscriptionPlan: sourcePlan },
      async (providers) => {
        const graph = await providers.buildGraph.getGraph();
        const unitA = findGovernedUnit(
          graph,
          fixture.path('packages/a/tsconfig.json'),
        );
        expect(unitA).toBeDefined();
        const sourceView = providers.facts.createSubscribedView(sourcePlan);
        const graphView = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['graph:check']),
        );
        const runtimeFromGraph = graphView.getRuntimeProjectDependencies(
          unitA!,
        );
        const runtimeFromSource = sourceView.getRuntimeProjectDependencies(
          unitA!,
        );
        expect(runtimeFromSource).toBe(runtimeFromGraph);
        expect(providers.facts.getFactCounters().nativeResolutionReuses).toBe(
          1,
        );
        // Only the .ts JSDoc import (absent from Native) uses Runtime-only resolution;
        // import type (even under noResolve: true) reuses locked Native target, and
        // shadowed JS require is excluded from lexical runtime governance.
        expect(providers.facts.getFactCounters().runtimeOnlyResolutions).toBe(
          1,
        );
        const expectedTarget = fixture.path('packages/b/src/index.ts');
        expect(
          runtimeFromSource.dependencies.map((dependency) => ({
            file: path.basename(dependency.importRecord.filePath),
            kind: dependency.importRecord.kind,
            target: dependency.resolvedFilePath,
          })),
        ).toEqual([
          { file: 'index.ts', kind: 'import-type', target: expectedTarget },
          { file: 'index.ts', kind: 'jsdoc-import', target: expectedTarget },
        ]);
      },
    );
  });

  it('restores bounded runtime results and reobserves stale queries through the governing checker', async () => {
    const fixture = await createLinkedWorkspace(
      {
        'packages/a/src/index.ts': [
          "import { esm } from './local';",
          '/** @type {import("@example/b").esm} */',
          'const first = esm;',
          '/** @type {import("@example/b").esm} */',
          'const second = esm;',
          '/** @type {import("@example/b").esm} */',
          "const cjs = require('@example/b');",
          "const maybeVue = require('./Widget');",
          'export const result = [first, second, cjs, maybeVue];',
          '',
        ].join('\n'),
        'packages/a/src/local.ts': 'export const esm = 1;\n',
        'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts'], {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noLib: true,
        }),
        'packages/b/dist/cjs.d.cts': 'export declare const cjs: number;\n',
        'packages/b/dist/esm.d.mts': 'export declare const esm: number;\n',
      },
      { '.': { require: './dist/cjs.d.cts', import: './dist/esm.d.mts' } },
    );
    const identity = 'runtime-cache-phase4-test';
    const configVersion = 'cfg-v1';
    const createCache = (
      previous?: ConstructorParameters<typeof NativeAnalysisCache>[1],
    ) => new NativeAnalysisCache(identity, previous, configVersion);
    const expectedDependencies = (cjsTarget: string) => [
      ...[2, 4, 6].map((line) => ({
        importRecord: { kind: 'jsdoc-import', specifier: '@example/b', line },
        resolutionMode: 'import',
        resolvedFilePath: fixture.path('packages/b/dist/esm.d.mts'),
        referenceRequirement: null,
      })),
      {
        importRecord: { kind: 'commonjs', specifier: '@example/b' },
        resolutionMode: 'require',
        resolvedFilePath: fixture.path('packages/b/dist', cjsTarget),
        referenceRequirement: null,
      },
    ];
    const missingWidgetObservation = expect.objectContaining({
      importRecord: expect.objectContaining({ specifier: './Widget' }),
      kind: 'missing',
      resolutionMode: 'require',
    });
    const sourcePlan = planCapabilitySubscriptions(['source:check']);
    const runRuntime = (
      cache: NativeAnalysisCache | undefined,
      shouldPrepareLiveNative = false,
    ) =>
      withProviders(
        fixture.config,
        { analysisCache: cache, subscriptionPlan: sourcePlan },
        async (providers) => {
          await providers.ownership.getOwnershipProjection();
          const configPath = fixture.path('packages/a/tsconfig.json');
          const parsed = await providers.tsconfig.getProject(configPath, {
            checkerPresets: ['tsc'],
            extensions: ['.ts', '.vue'],
          });
          const request = {
            context: createDependencyContext({
              compilerOptions: parsed.options,
              configPath,
              extensions: ['.ts', '.vue'],
              fileNames: [...parsed.fileNames],
              generation: providers.artifactNamespace.generation,
              packageRootByFileName: new Map(
                parsed.fileNames.map((file) => [
                  file,
                  fixture.path('packages/a'),
                ]),
              ),
              packageRootDir: fixture.path('packages/a'),
              workspaceSourceBoundary: providers.facts
                .createSubscribedView(sourcePlan)
                .getWorkspaceSourceBoundary(),
            }),
            importAnalysis: providers.imports.context,
          };
          if (shouldPrepareLiveNative)
            providers.facts.prepareSemanticProjectDependencies({
              ...request,
              compilationObligationScope: 'generated-declaration-project-v1',
            });
          const programsBefore = cache?.metrics.semanticPrograms;
          const runtime =
            providers.facts.prepareRuntimeProjectDependencies(request);
          if (shouldPrepareLiveNative)
            expect(cache?.metrics.semanticPrograms).toBe(programsBefore);
          return runtime;
        },
      );

    const uncachedRuntime = await runRuntime(undefined);
    expect(uncachedRuntime.dependencies).toMatchObject(
      expectedDependencies('cjs.d.cts'),
    );
    const cacheWithLiveNative = createCache();
    const liveNativeRuntime = await runRuntime(cacheWithLiveNative, true);
    expect(liveNativeRuntime.dependencies).toMatchObject(
      expectedDependencies('cjs.d.cts'),
    );
    expect(cacheWithLiveNative.metrics.runtimeResolverCalls).toBe(5);

    // Run 1: graph:prepare (no runtime-only subscription) persists Native contexts + FileDependencyFacts.
    const cache1 = createCache();
    await withProviders(
      fixture.config,
      {
        analysisCache: cache1,
        subscriptionPlan: planCapabilitySubscriptions(['graph:prepare']),
      },
      (providers) => providers.buildGraph.getGraph(),
    );
    const snapshot1 = parseFutureSnapshot(cache1, identity, configVersion);
    expect(snapshot1).toBeDefined();
    expect(snapshot1!.header.schema).toBe(ANALYSIS_SCHEMA);
    expect(Object.keys(snapshot1!.runtimeQueries)).toHaveLength(0);

    const cache2 = createCache(snapshot1);
    const runtime2 = await runRuntime(cache2);
    expect(cache2.metrics.semanticPrograms ?? 0).toBe(1);
    expect(cache2.metrics.sourceSyntaxParses ?? 0).toBe(0);
    expect(cache2.metrics.runtimeResolverCalls).toBe(5);
    expect(runtime2.dependencies).toMatchObject(
      expectedDependencies('cjs.d.cts'),
    );
    const snapshot2 = parseFutureSnapshot(cache2, identity, configVersion);
    expect(snapshot2).toBeDefined();
    expect(Object.keys(snapshot2!.runtimeQueries)).toHaveLength(5);

    // Run 3: Warm source:check hits persisted runtimeQueries (including .d.cts!) with 0 runtime resolver calls.
    const cache3 = createCache(snapshot2);
    const runtime3 = await runRuntime(cache3);
    expect(cache3.metrics.semanticPrograms ?? 0).toBe(0);
    expect(cache3.metrics.sourceSyntaxParses ?? 0).toBe(0);
    expect(cache3.metrics.runtimeResolverCalls ?? 0).toBe(0);
    expect(cache3.metrics.runtimeQueryHits).toBe(5);
    expect(runtime3.dependencies).toMatchObject(
      expectedDependencies('cjs.d.cts'),
    );
    expect(runtime3.observations).toContainEqual(missingWidgetObservation);

    writeFileSync(
      fixture.path('packages/a/src/Widget.vue'),
      '<script setup lang="ts">\nexport const w = 1;\n</script>\n',
    );
    writeFileSync(
      fixture.path('packages/b/package.json'),
      packageJson('@example/b', {
        type: 'module',
        exports: {
          '.': { require: './dist/cjs-v2.d.cts', import: './dist/esm.d.mts' },
        },
      }),
    );
    writeFileSync(
      fixture.path('packages/b/dist/cjs-v2.d.cts'),
      'export declare const cjs: string;\n',
    );
    const cache4 = createCache(snapshot2);
    expect(cache4.invalidation.runtimeResolutionDirty.size).toBeGreaterThan(0);
    expect(cache4.invalidation.semanticDirty.size).toBe(0);
    const runtime4 = await runRuntime(cache4);
    expect(cache4.metrics.semanticPrograms ?? 0).toBe(1);
    expect(runtime4.dependencies).toMatchObject(
      expectedDependencies('cjs-v2.d.cts'),
    );
    expect(runtime4.observations).toContainEqual(missingWidgetObservation);
  });

  it.each(['source:check', 'graph:prepare'] as const)(
    'resolves edited and unchanged runtime imports after a %s snapshot',
    async (seedStep) => {
      const fixture = createWorkspaceFixture({
        'packages/a/package.json': packageJson('a', { type: 'module' }),
        'packages/a/tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', noLib: true },
          include: ['src/*.ts'],
        }),
        'packages/a/src/edited.ts': "export const a = require('../old.cjs');",
        'packages/a/src/stable.ts':
          "export const b = require('../stable.cjs');",
        'packages/a/old.d.cts': 'export declare const a: number;',
        'packages/a/new.d.cts': 'export declare const a: string;',
        'packages/a/stable.d.cts': 'export declare const b: number;',
      });
      const identity = 'incremental-runtime-imports';
      const seed = new NativeAnalysisCache(identity, undefined, 'cfg');
      await withProviders(
        fixture.config,
        {
          analysisCache: seed,
          subscriptionPlan: planCapabilitySubscriptions([seedStep]),
        },
        (providers) => providers.buildGraph.getGraph(),
      );
      const snapshot = seed.snapshot();
      snapshot.header.baselineTime = Date.now() + 10_000;
      const edited = fixture.path('packages/a/src/edited.ts');
      writeFileSync(edited, "export const a = require('../new.cjs');");
      const editTime = new Date(snapshot.header.baselineTime + 1000);
      utimesSync(edited, editTime, editTime);

      const cache = new NativeAnalysisCache(identity, snapshot, 'cfg');
      const sourcePlan = planCapabilitySubscriptions(['source:check']);
      await withProviders(
        fixture.config,
        { analysisCache: cache, subscriptionPlan: sourcePlan },
        async (current) => {
          const graph = await current.buildGraph.getGraph();
          const unit = findGovernedUnit(
            graph,
            fixture.path('packages/a/tsconfig.json'),
          );
          const runtime = current.facts
            .createSubscribedView(sourcePlan)
            .getRuntimeProjectDependencies(unit!);
          expect(runtime.failures).toEqual([]);
          expect(
            runtime.dependencies.map((entry) => [
              entry.importRecord.filePath,
              entry.resolvedFilePath,
            ]),
          ).toEqual([
            [edited, fixture.path('packages/a/new.d.cts')],
            [
              fixture.path('packages/a/src/stable.ts'),
              fixture.path('packages/a/stable.d.cts'),
            ],
          ]);
          expect(cache.metrics.partialContexts).toBe(1);
          expect(cache.metrics.semanticPrograms).toBe(
            seedStep === 'source:check' ? 1 : 2,
          );
        },
      );
    },
  );

  it('scopes setParentNodes to workspace sources and caches per-file explicit resolution modes', () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': packageJson('@example/a', { type: 'module' }),
      'packages/a/src/index.ts': [
        "import type { A } from './a' with { 'resolution-mode': 'require' };",
        "import type { B } from './b' with { 'resolution-mode': 'import' };",
        "import { c } from './c';",
        "import type { Ext } from 'ext-pkg';",
        'export type Out = A & B & typeof c & Ext;',
        '',
      ].join('\n'),
      'packages/a/src/a.ts': 'export type A = 1;\n',
      'packages/a/src/b.ts': 'export type B = 2;\n',
      'packages/a/src/c.ts': 'export const c = 3;\n',
      'packages/a/node_modules/ext-pkg/package.json': packageJson('ext-pkg', {
        types: './index.d.ts',
      }),
      'packages/a/node_modules/ext-pkg/index.d.ts':
        'export interface Ext { value: string; }\n',
      'packages/a/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          target: 'ES2022',
        },
        include: ['src/**/*.ts'],
      }),
    });
    const configPath = fixture.path('packages/a/tsconfig.json');
    const indexFile = fixture.path('packages/a/src/index.ts');
    const coverage = collectSourceConfigCoverage({
      universe: {
        id: 'activated-fixture',
        revision: '1',
        inputVersion: '1',
        selectionEvidenceId: 'explicit-fixture-selection',
        scopeFingerprint: 'fixture',
        sourceConfigIds: [configPath],
        discovery: 'closed',
      },
      parse: (targetConfigPath) =>
        parseTypeScriptProjectConfig({
          configPath: targetConfigPath,
          tsModule: ts,
        }),
    });
    const workspaceSourceBoundary = {
      ...createWorkspaceSourceBoundary([
        indexFile,
        fixture.path('packages/a/src/a.ts'),
        fixture.path('packages/a/src/b.ts'),
        fixture.path('packages/a/src/c.ts'),
      ]),
      sourceConfigCoverage: coverage,
    };
    const project = {
      admissionMode: 'coverage-bounded' as const,
      configPath,
      fileNames: [indexFile],
      options: {
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
      },
      sourceConfigPath: configPath,
      workspaceSourceBoundary,
    };
    const inputs = nativeContextInputs(project);

    const withoutParents = new NativeObservationAdapter({
      ...inputs,
      collectSyntaxParents: false,
    });
    const indexWithout = withoutParents.program.getSourceFile(indexFile)!;
    expect(indexWithout.endOfFileToken.parent).toBeUndefined();

    const withParents = new NativeObservationAdapter({
      ...inputs,
      collectSyntaxParents: true,
    });
    const indexWith = withParents.program.getSourceFile(indexFile)!;
    expect(indexWith.endOfFileToken.parent).toBe(indexWith);
    expect(
      withParents.program.getSourceFile(
        ts.getDefaultLibFilePath(project.options),
      ),
    ).toBeUndefined();
    expect(
      withParents.program.getSourceFile(
        fixture.path('packages/a/node_modules/ext-pkg/index.d.ts'),
      ),
    ).toBeUndefined();

    const typeEvidenceWithParents = new NativeObservationAdapter({
      ...inputs,
      collectSyntaxParents: true,
      profileRole: 'type-evidence',
    });
    const defaultLibrary = typeEvidenceWithParents.program.getSourceFile(
      ts.getDefaultLibFilePath(project.options),
    );
    expect(defaultLibrary).toBeDefined();
    expect(defaultLibrary!.endOfFileToken.parent).toBeUndefined();
    const externalLibrary = typeEvidenceWithParents.program.getSourceFile(
      fixture.path('packages/a/node_modules/ext-pkg/index.d.ts'),
    );
    expect(externalLibrary).toBeDefined();
    expect(externalLibrary!.endOfFileToken.parent).toBeUndefined();

    const facts = extractFileDependencyFacts(
      indexFile,
      indexWith.text,
      'v1',
      indexWith,
    );
    let readCount = 0;
    const semanticContext = {
      getFileDependencyFacts: (file: string) => {
        readCount += 1;
        return file === indexFile ? structuredClone(facts) : undefined;
      },
    };
    const fakeRequest = {
      context: createDependencyContext({
        compilerOptions: project.options,
        configPath,
        fileNames: [indexFile],
        packageRootDir: fixture.path('packages/a'),
        workspaceSourceBoundary,
      }),
      importAnalysis: {} as never,
      typeScriptSemanticContext: semanticContext as never,
    };
    const records = facts.requests.map((item) => item.occurrence);
    expect(records).toHaveLength(4);
    const resolutionModes = records
      .slice(0, 3)
      .map((importRecord) =>
        getExplicitResolutionMode({ importRecord, request: fakeRequest }),
      );
    expect(resolutionModes).toEqual([
      ts.ModuleKind.CommonJS,
      ts.ModuleKind.ESNext,
      undefined,
    ]);
    // Repeated lookups on the same file reuse the per-context explicit-mode index.
    expect(readCount).toBe(1);
  });
});
