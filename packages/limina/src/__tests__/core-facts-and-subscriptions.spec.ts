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
import { describe, expect, it, vi } from 'vitest';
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
import { collectSourceConfigCoverage } from '../core/build-graph/source-config-coverage';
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
import { requiresPipelineSemanticFacts } from '../pipeline/steps';
import { LiminaPreflightManager } from '../preflight';
import { AnalysisCacheBlocks } from '../preflight/analysis-cache-blocks';
import { withTemporaryVirtualEntries } from '../source-check/knip/temporary';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import { createFixturePathResolver } from './helpers/path';
import { linkSemanticWorkspacePackages } from './helpers/semantic-repair';

function expectArchivedProjection(actual: unknown, issued: unknown): void {
  expect(issued).toBeDefined();
  expect(actual).toEqual(issued);
  expect(Object.isFrozen(actual)).toBe(true);
  if (workflowMode() === 'active') expect(actual).not.toBe(issued);
  else expect(actual).toBe(issued);
}

const observed = observeNativeIssuance();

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
    scope: {
      checkers: {
        tsc: {
          include: ['tsconfig.json', '**/tsconfig.json'],
        },
      },
    },
    ...overrides,
  });
  return {
    config,
    path: resolvePath,
    rootDir: rootDirectory,
    cleanup() {
      rmSync(rootDirectory, { force: true, recursive: true });
    },
  };
}

function createTsconfig(include: readonly string[]): string {
  return JSON.stringify({
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'bundler',
      noEmit: true,
      skipLibCheck: true,
      target: 'ES2022',
    },
    include,
  });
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

    const fixture = createWorkspaceFixture(
      {
        'packages/a/package.json': JSON.stringify({ name: '@example/a' }),
        'packages/a/src/index.ts': 'export const a = 1;\n',
        'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
      },
      {
        pipelines: {
          pkg: ['package:check'],
          release: ['release:check'],
          graph: ['graph:check'],
        },
      },
    );
    try {
      expect(requiresPipelineSemanticFacts(fixture.config, 'pkg')).toBe(false);
      expect(requiresPipelineSemanticFacts(fixture.config, 'release')).toBe(
        false,
      );
      expect(requiresPipelineSemanticFacts(fixture.config, 'graph')).toBe(true);
      expect(requiresPipelineSemanticFacts(fixture.config, undefined)).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it('assigns distinct instance-scoped snapshotTokens to separate preflight managers on the same root', () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({ name: '@example/a' }),
      'packages/a/src/index.ts': 'export const a = 1;\n',
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    const first = new LiminaPreflightManager({ config: fixture.config });
    const second = new LiminaPreflightManager({ config: fixture.config });
    try {
      expect(first.run.snapshotToken).not.toBe(second.run.snapshotToken);
    } finally {
      first.dispose();
      second.dispose();
      fixture.cleanup();
    }
  });

  it('enumerates Proof expected source files without triggering generated graph preparation', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({ name: '@example/a' }),
      'packages/a/src/index.ts': 'export const a = 1;\n',
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    const preflight = new LiminaPreflightManager({
      config: fixture.config,
      generatedGraphProvider: async () => {
        throw new Error(
          'Generated graph must not be requested for physical source enumeration.',
        );
      },
    });
    try {
      const files = await preflight.ensureExpectedSourceFiles();
      expect([...files]).toContain(fixture.path('packages/a/src/index.ts'));
    } finally {
      preflight.dispose();
      fixture.cleanup();
    }
  });

  it('reuses locked Native facts for ordinary imports while retaining Runtime-only resolution for require.resolve', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
      'packages/a/src/index.ts': [
        "export { value } from '@example/b';",
        "export const resolved = require.resolve('@example/b');",
        '',
      ].join('\n'),
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/b/src/index.ts': 'export const value = 42;\n',
      'packages/b/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    try {
      await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);
      const providers = createAnalysisProviders(fixture.config);
      try {
        const graph = await providers.buildGraph.getGraph();
        const unitA = graph.governedSources
          .values()
          .flatMap((units) => units.values())
          .find(
            (unit) =>
              unit.configPath === fixture.path('packages/a/tsconfig.json'),
          );
        expect(unitA).toBeDefined();

        const parsedProject = await providers.tsconfig.getProject(
          unitA!.configPath,
          unitA!.context,
        );
        const caches = providers.projectDependencies;
        const context = {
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
          references: [],
          resolverConfigPath: unitA!.configPath,
          semanticAuthority: parsedProject.semanticAuthority!,
          workspaceSourceBoundary: createWorkspaceSourceBoundary(
            unitA!.ownedFileNames,
          ),
        };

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
      } finally {
        providers.dispose();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('keeps ordered external declaration bindings when no workspace declaration is selected', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        dependencies: { dep: '1.0.0' },
      }),
      'packages/a/tsconfig.json': createTsconfig(['src/*.ts']),
      'packages/a/src/index.ts': 'export type { T } from "dep";',
      'node_modules/dep/package.json': '{"name":"dep","types":"index.d.ts"}',
      'node_modules/dep/index.d.ts': 'export type { T } from "./detail";',
      'node_modules/dep/detail.d.ts': 'export type T = number;',
    });
    const providers = createAnalysisProviders(fixture.config);
    try {
      const graph = await providers.buildGraph.getGraph();
      const analysis = graph.dependencyAnalysis!;
      expect(analysis.declarationContexts).toEqual([]);
      const evidence = analysis.declarationEvidence![0]!;
      const rows = evidence.declarations;
      const proof = analysis
        .nativeEvidence!.map(observed)
        .find(
          ({ snapshot }) => snapshot.contexts[0]?.id === evidence.contextId,
        )!.snapshot;
      const relations = proof.relations.filter(
        (row) => row.kind === 'declaration-consumption',
      );
      expect(rows.map((row) => row.file.lexicalPath)).toEqual(
        expect.arrayContaining([
          fixture.path('node_modules/dep/index.d.ts'),
          fixture.path('node_modules/dep/detail.d.ts'),
        ]),
      );
      expect(rows).toHaveLength(relations.length);
      for (const [index, row] of rows.entries()) {
        expectArchivedProjection(row.file, relations[index]!.file);
        expectArchivedProjection(row.requestIds, relations[index]!.requestIds);
      }
      expect(Object.isFrozen(rows)).toBe(true);
      expect(evidence.declarations).toBe(rows);
    } finally {
      providers.dispose();
      fixture.cleanup();
    }
  });

  it('preserves the selected declaration and its external request inventory after ownership release', async () => {
    const tsconfig = JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noLib: true,
        types: [],
      },
      include: ['src/*.ts'],
      liminaOptions: { outputs: { rootDir: './src' } },
    });
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
      'packages/a/tsconfig.json': tsconfig,
      'packages/a/src/index.ts':
        'export type { Value } from "../../b/src/api";',
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        dependencies: { 'external-value': '1.0.0' },
      }),
      'packages/b/tsconfig.json': tsconfig,
      'packages/b/src/index.ts': 'export {};',
      'packages/b/src/api.d.ts': 'export type { Value } from "external-value";',
      'node_modules/external-value/package.json': JSON.stringify({
        name: 'external-value',
        version: '1.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/external-value/index.d.ts':
        'export type { Value } from "./detail";',
      'node_modules/external-value/detail.d.ts':
        'import type { Some } from "ambient-name"; export type Value = Some;',
      'packages/b/src/ambient.d.ts':
        'declare module "ambient-name" { export type Some = number; }',
    });
    const providers = createAnalysisProviders(
      {
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      },
      undefined,
      undefined,
      {
        subscriptionPlan: planCapabilitySubscriptions(['graph:prepare']),
      },
    );
    try {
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
      const target = fixture.path('node_modules/external-value/detail.d.ts');
      expect(origins).toContainEqual(
        expect.objectContaining({
          file: fixture.path('node_modules/external-value/index.d.ts'),
          specifier: './detail',
          binding: expect.objectContaining({ target }),
        }),
      );
      expect(Object.isFrozen(evidence)).toBe(true);
      expect(Object.isFrozen(origins)).toBe(true);
      expect(evidence.requestOrigins).toBe(origins);
      const facts = graph.ownershipPlan.dependencyFacts;
      expect(facts.map(({ importRecord }) => importRecord.specifier)).toEqual([
        '../../b/src/api',
        'external-value',
        'ambient-name',
      ]);
      expect(facts[2]!.supplementalDiscovery?.state).toBe('unresolved');
      expect(facts[2]).toHaveProperty('supplementalCoverage', undefined);
      expect(facts[2]!.nativeEvidence?.obligation?.existence.state).toBe(
        'absent',
      );
      const binding = facts[1]!.nativeEvidence!;
      const proof = analysis
        .nativeEvidence!.map(observed)
        .find(
          ({ snapshot }) =>
            snapshot.contexts[0]?.id === binding.origin.context.id,
        )!.snapshot;
      expectArchivedProjection(
        binding.origin,
        proof.requests.find(({ id }) => id === binding.requestId)?.origin,
      );
      expectArchivedProjection(
        binding.obligation,
        proof.obligations.find((row) => row.id === binding.obligation?.id),
      );
      expect(graph.ownershipPlan.dependencyFacts).toBe(facts);
    } finally {
      providers.dispose();
      fixture.cleanup();
    }
  });

  it('re-adopts the archived source proof for subscribed runtime work after graph preparation', async () => {
    const tsconfig = JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noLib: true,
        types: [],
      },
      include: ['src/*.ts'],
      liminaOptions: { outputs: { rootDir: './src' } },
    });
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
      'packages/a/src/index.ts':
        'export type { Value } from "../../b/src/index"; export const resolved = require.resolve("@example/b");',
      'packages/a/tsconfig.json': tsconfig,
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/b/src/index.ts': 'export interface Value { value: number }',
      'packages/b/tsconfig.json': tsconfig,
    });
    const sourceConfig = fixture.path('packages/a/tsconfig.json');
    const subscriptionPlan = planCapabilitySubscriptions([
      'graph:prepare',
      'source:check',
    ]);
    const run = async (cache?: NativeAnalysisCache, isPaged = false) => {
      const providers = createAnalysisProviders(
        fixture.config,
        undefined,
        undefined,
        {
          analysisCache: cache,
          subscriptionPlan,
        },
      );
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
        const unit = graph.governedSources
          .values()
          .flatMap((units) => units.values())
          .find((source) => source.configPath === sourceConfig)!;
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
        expect(memos.values().some((memo) => memo.kind === 'archived')).toBe(
          isPaged,
        );
        if (cache !== undefined && workflowMode() === 'active') {
          const output = graph.outputProjections!.find(
            (receipt) => receipt.sourceConfig === sourceConfig,
          )!;
          const id = output.contextId!;
          const snapshot = graph
            .dependencyAnalysis!.nativeEvidence!.map(observed)
            .find(
              (entry) =>
                entry.snapshot.contexts[0]?.inputs.config ===
                output.generatedConfig,
            )!.snapshot;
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
          configs: [...graph.generatedFiles].filter(([file]) =>
            /tsconfig.*\.json$/.test(file),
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
        providers.dispose();
      }
    };
    try {
      await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);
      const baseline = await run();
      expect(baseline.runtime).toHaveLength(2);
      expect(baseline.configs.length).toBeGreaterThan(0);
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
    } finally {
      fixture.cleanup();
    }
  });

  it('cleans up all sibling temporary Knip entries when one concurrent owner fails', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'limina-knip-gc-'));
    const validDirectory = path.join(temporaryRoot, 'pkg-valid');
    const blockedParent = path.join(temporaryRoot, 'pkg-blocked', '.tsbuild');
    const blockedDirectory = path.dirname(blockedParent);
    mkdirSync(validDirectory, { recursive: true });
    mkdirSync(blockedDirectory, { recursive: true });
    writeFileSync(blockedParent, 'not-a-directory');

    try {
      await expect(
        withTemporaryVirtualEntries(
          [
            {
              directory: validDirectory,
              entryFiles: [],
              ignoreFiles: [],
              projectFiles: [],
              virtualEntrySourceFiles: [
                path.join(validDirectory, 'src/index.ts'),
              ],
            },
            {
              directory: blockedDirectory,
              entryFiles: [],
              ignoreFiles: [],
              projectFiles: [],
              virtualEntrySourceFiles: [
                path.join(blockedDirectory, 'src/index.ts'),
              ],
            },
          ],
          async () => 'unexpected',
        ),
      ).rejects.toThrow();

      expect(existsSync(path.join(validDirectory, '.tsbuild'))).toBe(false);
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('reclaims expired unreachable cache blocks while preserving active and grace-window blocks', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'limina-cache-gc-'));
    try {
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
      const activeFile = path.join(
        scopeDirectory,
        `${activeDigest}.liminainfo`,
      );
      const recentFile = path.join(
        scopeDirectory,
        `${recentDigest}.liminainfo`,
      );
      const expiredFile = path.join(
        scopeDirectory,
        `${expiredDigest}.liminainfo`,
      );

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
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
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
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({ name: '@example/a' }),
      'packages/a/src/index.ts': 'export const a = 1;\n',
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    const providers = createAnalysisProviders(
      fixture.config,
      undefined,
      undefined,
      {
        subscriptionPlan: planCapabilitySubscriptions([
          'source:check',
          'graph:check',
        ]),
      },
    );
    try {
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
      const unitA = graph.governedSources
        .values()
        .flatMap((units) => units.values())
        .find(
          (unit) =>
            unit.configPath === fixture.path('packages/a/tsconfig.json'),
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
    } finally {
      providers.dispose();
      fixture.cleanup();
    }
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
        storage: {
          version: ANALYSIS_STORAGE,
          blocks: references,
        },
      },
      (reference) => {
        readScopes.push(reference.scope);
        return storedBlocks.get(reference.digest)!;
      },
      {
        filter: {
          scopes: new Set(['/repo/packages/a/tsconfig.json']),
        },
      },
    ) as { sourceConfigs: Record<string, unknown> };

    expect(Object.keys(restored.sourceConfigs)).toEqual([
      '/repo/packages/a/tsconfig.json',
    ]);
    expect(readScopes).not.toContain('/repo/packages/b/tsconfig.json');
    expect(readScopes).toContain('/repo/packages/a/tsconfig.json');
  });

  it('plans rule-level subscriptions and distinguishes Stage A/B1-only rules from Stage B2 rules', () => {
    const proofFilesPlan = planRuleSubscriptions([
      'proof:expected-source-files',
    ]);
    expect(proofFilesPlan.requiresSemanticFacts).toBe(false);
    expect(proofFilesPlan.requiresStageB2).toBe(false);
    expect(proofFilesPlan.products).toEqual(['workspace']);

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
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({ name: '@example/a' }),
      'packages/a/src/index.ts': 'export const a = 1;\n',
      'packages/a/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    const preflight = new LiminaPreflightManager({
      config: fixture.config,
      generatedGraphProvider: async () => {
        throw new Error(
          'Stage B2 generated graph must not be requested for Stage B1 ownership projection.',
        );
      },
    });
    try {
      const ownership = await preflight.ensureOwnershipProjection();
      expect(ownership.selections.length).toBeGreaterThanOrEqual(1);
      expect(preflight.providers.facts.hasWorkspaceSourceBoundary()).toBe(true);
    } finally {
      preflight.dispose();
      fixture.cleanup();
    }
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
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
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
      'packages/a/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          skipLibCheck: true,
          target: 'ES2022',
        },
        include: ['src/**/*.mts'],
      }),
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        exports: {
          '.': {
            import: './dist/esm.d.mts',
            require: './src/cjs.cts',
          },
        },
      }),
      'packages/b/dist/esm.d.mts': 'export declare const esmValue: number;\n',
      'packages/b/src/cjs.cts': 'export const cjsValue = 1;\n',
      'packages/b/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          skipLibCheck: true,
          target: 'ES2022',
        },
        include: ['src/**/*.cts'],
      }),
    });
    try {
      await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);
      const providers = createAnalysisProviders(
        fixture.config,
        undefined,
        undefined,
        { subscriptionPlan: planCapabilitySubscriptions(['source:check']) },
      );
      try {
        const graph = await providers.buildGraph.getGraph();
        const unitA = graph.governedSources
          .values()
          .flatMap((units) => units.values())
          .find(
            (unit) =>
              unit.configPath === fixture.path('packages/a/tsconfig.json'),
          );
        expect(unitA).toBeDefined();
        const view = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['source:check']),
        );
        const runtime = view.getRuntimeProjectDependencies(unitA!);
        const bDependencies = runtime.dependencies.filter(
          (dependency) => dependency.importRecord.specifier === '@example/b',
        );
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
          {
            kind: 'commonjs',
            mode: 'require',
            target: fixture.path('packages/b/src/cjs.cts'),
          },
          {
            kind: 'require-resolve',
            mode: 'require',
            target: fixture.path('packages/b/src/cjs.cts'),
          },
          {
            kind: 'commonjs',
            mode: 'require',
            target: fixture.path('packages/b/src/cjs.cts'),
          },
          {
            kind: 'require-resolve',
            mode: 'require',
            target: fixture.path('packages/b/src/cjs.cts'),
          },
        ]);
      } finally {
        providers.dispose();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('reuses locked Native facts for import type and noResolve targets, preserves .ts JSDoc and JS shadowed require, and enforces subscription gates', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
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
      'packages/a/tsconfig.json': JSON.stringify({
        compilerOptions: {
          allowJs: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          noResolve: true,
          skipLibCheck: true,
          target: 'ES2022',
        },
        include: ['src/**/*.ts', 'src/**/*.js'],
      }),
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/b/src/index.ts': 'export type Value = number;\n',
      'packages/b/tsconfig.json': createTsconfig(['src/**/*.ts']),
    });
    try {
      await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);

      // Verify subscription gate rejects runtime-only production when plan omits runtime-only.
      const gatedProviders = createAnalysisProviders(
        fixture.config,
        undefined,
        undefined,
        { subscriptionPlan: planCapabilitySubscriptions(['proof:check']) },
      );
      try {
        expect(() =>
          gatedProviders.facts.prepareRuntimeProjectDependencies({
            context: {
              compilerOptions: {},
              configPath: fixture.path('packages/a/tsconfig.json'),
              extensions: ['.ts'],
              fileNames: [fixture.path('packages/a/src/index.ts')],
              generation: 0,
              packageRootByFileName: new Map(),
              packageRootDir: fixture.path('packages/a'),
              references: [],
              resolverConfigPath: fixture.path('packages/a/tsconfig.json'),
              semanticAuthority: {
                family: 'typescript',
                kind: 'locked',
                source: 'baseline',
              },
              workspaceSourceBoundary: createWorkspaceSourceBoundary([]),
            },
            importAnalysis: gatedProviders.imports.context,
          }),
        ).toThrow(CoreSubscriptionViolationError);
      } finally {
        gatedProviders.dispose();
      }

      // Verify paths declaration order sensitivity in nativeConfigContextKey.
      const baseContext = {
        configPath: fixture.path('packages/a/tsconfig.json'),
        extensions: ['.ts'],
        fileNames: [fixture.path('packages/a/src/index.ts')],
        generation: 0,
        packageRootByFileName: new Map<string, string>(),
        packageRootDir: fixture.path('packages/a'),
        references: [],
        resolverConfigPath: fixture.path('packages/a/tsconfig.json'),
        semanticAuthority: {
          family: 'typescript' as const,
          kind: 'locked' as const,
          source: 'baseline' as const,
        },
        workspaceSourceBoundary: createWorkspaceSourceBoundary([]),
      };
      const keyFirst = nativeConfigContextKey({
        ...baseContext,
        compilerOptions: { paths: { '@/*': ['./a/*'], '@a/*': ['./b/*'] } },
      });
      const keySwapped = nativeConfigContextKey({
        ...baseContext,
        compilerOptions: { paths: { '@a/*': ['./b/*'], '@/*': ['./a/*'] } },
      });
      expect(keyFirst).not.toBe(keySwapped);

      const providers = createAnalysisProviders(
        fixture.config,
        undefined,
        undefined,
        { subscriptionPlan: planCapabilitySubscriptions(['source:check']) },
      );
      try {
        const graph = await providers.buildGraph.getGraph();
        const unitA = graph.governedSources
          .values()
          .flatMap((units) => units.values())
          .find(
            (unit) =>
              unit.configPath === fixture.path('packages/a/tsconfig.json'),
          );
        expect(unitA).toBeDefined();
        const sourceView = providers.facts.createSubscribedView(
          planCapabilitySubscriptions(['source:check']),
        );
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
        expect(
          runtimeFromSource.dependencies.map((dependency) => ({
            file: path.basename(dependency.importRecord.filePath),
            kind: dependency.importRecord.kind,
            target: dependency.resolvedFilePath,
          })),
        ).toEqual([
          {
            file: 'index.ts',
            kind: 'import-type',
            target: fixture.path('packages/b/src/index.ts'),
          },
          {
            file: 'index.ts',
            kind: 'jsdoc-import',
            target: fixture.path('packages/b/src/index.ts'),
          },
        ]);
      } finally {
        providers.dispose();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('restores bounded runtime results and reobserves stale queries through the governing checker', async () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
        dependencies: { '@example/b': 'workspace:*' },
      }),
      'packages/a/src/index.ts': [
        "import { esm } from './local';",
        '/** @type {import("@example/b").esm} */',
        "const cjs = require('@example/b');",
        "const maybeVue = require('./Widget');",
        'export const result = [esm, cjs, maybeVue];',
        '',
      ].join('\n'),
      'packages/a/src/local.ts': 'export const esm = 1;\n',
      'packages/a/tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          noLib: true,
          skipLibCheck: true,
          target: 'ES2022',
        },
        include: ['src/**/*.ts'],
      }),
      'packages/b/package.json': JSON.stringify({
        name: '@example/b',
        type: 'module',
        exports: {
          '.': {
            require: './dist/cjs.d.cts',
            import: './dist/esm.d.mts',
          },
        },
      }),
      'packages/b/dist/cjs.d.cts': 'export declare const cjs: number;\n',
      'packages/b/dist/esm.d.mts': 'export declare const esm: number;\n',
    });
    try {
      await linkSemanticWorkspacePackages(fixture.rootDir, ['b']);
      const identity = 'runtime-cache-phase4-test';
      const configVersion = 'cfg-v1';
      const expectedDependencies = (cjsTarget: string) => [
        {
          importRecord: { kind: 'jsdoc-import', specifier: '@example/b' },
          resolutionMode: 'import',
          resolvedFilePath: fixture.path('packages/b/dist/esm.d.mts'),
          referenceRequirement: null,
        },
        {
          importRecord: { kind: 'commonjs', specifier: '@example/b' },
          resolutionMode: 'require',
          resolvedFilePath: fixture.path('packages/b/dist', cjsTarget),
          referenceRequirement: null,
        },
      ];
      const sourcePlan = planCapabilitySubscriptions(['source:check']);
      const runRuntime = async (
        cache: NativeAnalysisCache | undefined,
        shouldPrepareLiveNative = false,
      ) => {
        const providers = createAnalysisProviders(
          fixture.config,
          undefined,
          undefined,
          {
            analysisCache: cache,
            subscriptionPlan: sourcePlan,
          },
        );
        try {
          await providers.ownership.getOwnershipProjection();
          const configPath = fixture.path('packages/a/tsconfig.json');
          const parsed = await providers.tsconfig.getProject(configPath, {
            checkerPresets: ['tsc'],
            extensions: ['.ts', '.vue'],
          });
          const request = {
            context: {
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
              references: [],
              resolverConfigPath: configPath,
              semanticAuthority: {
                family: 'typescript' as const,
                kind: 'locked' as const,
                source: 'baseline' as const,
              },
              workspaceSourceBoundary: providers.facts
                .createSubscribedView(sourcePlan)
                .getWorkspaceSourceBoundary(),
            },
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
        } finally {
          providers.dispose();
        }
      };
      expect((await runRuntime(undefined)).dependencies).toMatchObject(
        expectedDependencies('cjs.d.cts'),
      );
      const cacheWithLiveNative = new NativeAnalysisCache(
        identity,
        undefined,
        configVersion,
      );
      expect(
        (await runRuntime(cacheWithLiveNative, true)).dependencies,
      ).toMatchObject(expectedDependencies('cjs.d.cts'));
      expect(cacheWithLiveNative.metrics.runtimeResolverCalls).toBe(3);

      // Run 1: graph:prepare (no runtime-only subscription) persists Native contexts + FileDependencyFacts.
      const cache1 = new NativeAnalysisCache(
        identity,
        undefined,
        configVersion,
      );
      const providers1 = createAnalysisProviders(
        fixture.config,
        undefined,
        undefined,
        {
          analysisCache: cache1,
          subscriptionPlan: planCapabilitySubscriptions(['graph:prepare']),
        },
      );
      try {
        await providers1.buildGraph.getGraph();
      } finally {
        providers1.dispose();
      }
      const rawSnapshot1 = cache1.snapshot();
      rawSnapshot1.header.baselineTime = Date.now() + 10_000;
      const snapshot1 = parseStoredAnalysisSnapshot(
        rawSnapshot1,
        identity,
        configVersion,
      );
      expect(snapshot1).toBeDefined();
      expect(snapshot1!.header.schema).toBe(ANALYSIS_SCHEMA);
      expect(Object.keys(snapshot1!.runtimeQueries)).toHaveLength(0);

      const cache2 = new NativeAnalysisCache(
        identity,
        snapshot1,
        configVersion,
      );
      const runtime2 = await runRuntime(cache2);
      expect(cache2.metrics.semanticPrograms ?? 0).toBe(1);
      expect(cache2.metrics.sourceSyntaxParses ?? 0).toBe(0);
      expect(cache2.metrics.runtimeResolverCalls).toBe(3);
      expect(runtime2.dependencies).toMatchObject(
        expectedDependencies('cjs.d.cts'),
      );
      const rawSnapshot2 = cache2.snapshot();
      rawSnapshot2.header.baselineTime = Date.now() + 10_000;
      const snapshot2 = parseStoredAnalysisSnapshot(
        rawSnapshot2,
        identity,
        configVersion,
      );
      expect(snapshot2).toBeDefined();
      expect(Object.keys(snapshot2!.runtimeQueries)).toHaveLength(3);

      // Run 3: Warm source:check hits persisted runtimeQueries (including .d.cts!) with 0 runtime resolver calls.
      const cache3 = new NativeAnalysisCache(
        identity,
        snapshot2,
        configVersion,
      );
      const runtime3 = await runRuntime(cache3);
      expect(cache3.metrics.semanticPrograms ?? 0).toBe(0);
      expect(cache3.metrics.sourceSyntaxParses ?? 0).toBe(0);
      expect(cache3.metrics.runtimeResolverCalls ?? 0).toBe(0);
      expect(cache3.metrics.runtimeQueryHits).toBe(3);
      expect(runtime3.dependencies).toMatchObject(
        expectedDependencies('cjs.d.cts'),
      );
      expect(runtime3.observations).toContainEqual(
        expect.objectContaining({
          importRecord: expect.objectContaining({ specifier: './Widget' }),
          kind: 'missing',
          resolutionMode: 'require',
        }),
      );

      writeFileSync(
        fixture.path('packages/a/src/Widget.vue'),
        '<script setup lang="ts">\nexport const w = 1;\n</script>\n',
      );
      writeFileSync(
        fixture.path('packages/b/package.json'),
        JSON.stringify({
          name: '@example/b',
          type: 'module',
          exports: {
            '.': {
              require: './dist/cjs-v2.d.cts',
              import: './dist/esm.d.mts',
            },
          },
        }),
      );
      writeFileSync(
        fixture.path('packages/b/dist/cjs-v2.d.cts'),
        'export declare const cjs: string;\n',
      );
      const cache4 = new NativeAnalysisCache(
        identity,
        snapshot2,
        configVersion,
      );
      expect(cache4.invalidation.runtimeResolutionDirty.size).toBeGreaterThan(
        0,
      );
      expect(cache4.invalidation.semanticDirty.size).toBe(0);
      const runtime4 = await runRuntime(cache4);
      expect(cache4.metrics.semanticPrograms ?? 0).toBe(1);
      expect(runtime4.dependencies).toMatchObject(
        expectedDependencies('cjs-v2.d.cts'),
      );
      expect(runtime4.observations).toContainEqual(
        expect.objectContaining({
          importRecord: expect.objectContaining({ specifier: './Widget' }),
          kind: 'missing',
          resolutionMode: 'require',
        }),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it.each(['source:check', 'graph:prepare'] as const)(
    'resolves edited and unchanged runtime imports after a %s snapshot',
    async (seedStep) => {
      const fixture = createWorkspaceFixture({
        'packages/a/package.json': JSON.stringify({
          name: 'a',
          type: 'module',
        }),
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
      const providersFor = (
        cache: NativeAnalysisCache,
        step: typeof seedStep,
      ) =>
        createAnalysisProviders(fixture.config, undefined, undefined, {
          analysisCache: cache,
          subscriptionPlan: planCapabilitySubscriptions([step]),
        });
      try {
        const seed = new NativeAnalysisCache(identity, undefined, 'cfg');
        const initial = providersFor(seed, seedStep);
        try {
          await initial.buildGraph.getGraph();
        } finally {
          initial.dispose();
        }
        const snapshot = seed.snapshot();
        snapshot.header.baselineTime = Date.now() + 10_000;
        const edited = fixture.path('packages/a/src/edited.ts');
        writeFileSync(edited, "export const a = require('../new.cjs');");
        const editTime = new Date(snapshot.header.baselineTime + 1000);
        utimesSync(edited, editTime, editTime);

        const cache = new NativeAnalysisCache(identity, snapshot, 'cfg');
        const current = providersFor(cache, 'source:check');
        try {
          const graph = await current.buildGraph.getGraph();
          const unit = graph.governedSources
            .values()
            .flatMap((units) => units.values())
            .find(
              (entry) =>
                entry.configPath === fixture.path('packages/a/tsconfig.json'),
            );
          const runtime = current.facts
            .createSubscribedView(planCapabilitySubscriptions(['source:check']))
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
        } finally {
          current.dispose();
        }
      } finally {
        fixture.cleanup();
      }
    },
  );

  it('scopes setParentNodes to workspace sources and caches per-file explicit resolution modes', () => {
    const fixture = createWorkspaceFixture({
      'packages/a/package.json': JSON.stringify({
        name: '@example/a',
        type: 'module',
      }),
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
      'packages/a/node_modules/ext-pkg/package.json': JSON.stringify({
        name: 'ext-pkg',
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
    try {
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
      const externalLibrary = withParents.program.getSourceFile(
        fixture.path('packages/a/node_modules/ext-pkg/index.d.ts'),
      );
      expect(externalLibrary).toBeDefined();
      expect(externalLibrary!.endOfFileToken.parent).toBeUndefined();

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
        context: {
          compilerOptions: project.options,
          configPath,
          extensions: ['.ts'],
          fileNames: [indexFile],
          generation: 0,
          packageRootByFileName: new Map(),
          packageRootDir: fixture.path('packages/a'),
          references: [],
          resolverConfigPath: configPath,
          semanticAuthority: {
            family: 'typescript' as const,
            kind: 'locked' as const,
            source: 'baseline' as const,
          },
          workspaceSourceBoundary,
        },
        importAnalysis: {} as never,
        typeScriptSemanticContext: semanticContext as never,
      };
      const records = facts.requests.map((item) => item.occurrence);
      expect(records).toHaveLength(4);
      expect(
        getExplicitResolutionMode({
          importRecord: records[0]!,
          request: fakeRequest,
        }),
      ).toBe(ts.ModuleKind.CommonJS);
      expect(
        getExplicitResolutionMode({
          importRecord: records[1]!,
          request: fakeRequest,
        }),
      ).toBe(ts.ModuleKind.ESNext);
      expect(
        getExplicitResolutionMode({
          importRecord: records[2]!,
          request: fakeRequest,
        }),
      ).toBeUndefined();
      // Repeated lookups on the same file reuse the per-context explicit-mode index.
      expect(readCount).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });
});
