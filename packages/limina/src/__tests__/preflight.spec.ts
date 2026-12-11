import { parseCheckerProjectConfigForContext } from '#checkers';
import type {
  ResolvedCheckerConfig,
  ResolvedLiminaConfig,
} from '#config/runner';
import { type AnalysisProviderSet, createAnalysisProviders } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { workflowMode } from '#utils/workflow-mode';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { materializeGeneratedArtifactPlan } from '../core/build-graph/materializer';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import type { ArtifactPlan } from '../domain/artifacts/plan';
import { measureGraphMaterialization } from '../execution/graph-materialization-progress';
import { createTaskProgressReporter } from '../execution/progress';
import { createLiminaCheckFlowReporter } from '../flow';
import { LiminaPreflightManager } from '../preflight';
import {
  createEmptyFixtureArtifactPlan,
  createFixtureMaterializationPlan,
} from './helpers/artifact-plan';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder } from './helpers/metrics';
import { createFixturePathResolver, toPortablePath } from './helpers/path';
import { createPreflightGenerationController } from './helpers/preflight-generation';

const requireFromTest = createRequire(import.meta.url);

const DEFAULT_CHECKERS: ResolvedCheckerConfig[] = [
  { exclude: [], extensions: ['.ts'], include: [], name: 'tsgo' },
  { exclude: [], extensions: ['.ts', '.vue'], include: [], name: 'vue-tsc' },
  { exclude: [], extensions: ['.ts'], include: [], name: 'tsc' },
];

type PreflightManagerOptions = Omit<
  ConstructorParameters<typeof LiminaPreflightManager>[0],
  'config'
>;

interface PreflightFixture {
  config: ResolvedLiminaConfig;
  createManager: (options?: PreflightManagerOptions) => LiminaPreflightManager;
  createNamespace: (
    generation?: number,
    rootDirectory?: string,
  ) => LiminaArtifactNamespace;
  materializeCompetingGraph: (generation?: number) => Promise<void>;
  onCleanup: (cleanup: () => void) => void;
  path: (...segments: string[]) => string;
  rootDir: string;
}

vi.mock('../core/build-graph/materializer', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/build-graph/materializer')>();
  return {
    ...actual,
    materializeGeneratedArtifactPlan: vi.fn(
      actual.materializeGeneratedArtifactPlan,
    ),
  };
});

function createConfig(rootDirectory: string): ResolvedLiminaConfig {
  const fixturePath = createFixturePathResolver(rootDirectory);
  return withFixtureGovernanceRoot({
    configPath: fixturePath('limina.config.mjs'),
    package: {
      entries: [
        {
          checks: ['boundary'],
          name: '@fixture/pkg',
          outDir: 'packages/pkg/dist',
        },
      ],
    },
    rootDir: rootDirectory,
  });
}

function createGraph(
  namespace: LiminaArtifactNamespace,
  artifactPlan: ArtifactPlan = createEmptyFixtureArtifactPlan(namespace),
): GeneratedTsconfigGraphResult {
  return {
    artifactPlan,
    changed: artifactPlan.changes.length > 0,
    purpose: 'complete',
  } as GeneratedTsconfigGraphResult;
}

function createCheckedGraph(
  namespace: LiminaArtifactNamespace,
  checkerEntries: Map<string, string>,
  checkers: ResolvedCheckerConfig[] = DEFAULT_CHECKERS,
): GeneratedTsconfigGraphResult {
  return {
    ...createGraph(namespace),
    checkerEntries,
    checkers,
    generatedFiles: new Map<string, string>(),
  } as GeneratedTsconfigGraphResult;
}

function createSingleConfigArtifactPlan(
  namespace: LiminaArtifactNamespace,
  filePath: string,
  content: string,
): Promise<ArtifactPlan> {
  return createFixtureMaterializationPlan(namespace, [
    {
      artifact: {
        content,
        kind: 'generated-config',
        origin: { domain: 'test' },
        path: filePath,
      },
      status: 'create',
    },
  ]);
}

function createFrameworkAmbiguities(
  fixturePath: (...segments: string[]) => string,
) {
  return [
    {
      checkers: ['astro', 'svelte-check'] as const,
      sourceConfigPath: fixturePath('packages/pkg/tsconfig.json'),
    },
  ];
}

function spyOnFrameworkAmbiguities(
  manager: LiminaPreflightManager,
  value: ReturnType<
    LiminaPreflightManager['providers']['buildGraph']['getFrameworkInferenceAmbiguities']
  >,
) {
  return vi
    .spyOn(manager.providers.buildGraph, 'getFrameworkInferenceAmbiguities')
    .mockReturnValue(value);
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function createFakeCore(options: {
  config: ResolvedLiminaConfig;
  getGraph?: () => Promise<GeneratedTsconfigGraphResult>;
  namespace: LiminaArtifactNamespace;
}): AnalysisProviderSet {
  const providers = createAnalysisProviders(options.config, options.namespace);
  return {
    ...providers,
    buildGraph: {
      getGraph:
        options.getGraph ?? vi.fn(async () => createGraph(options.namespace)),
    },
  } as unknown as AnalysisProviderSet;
}

function startNextGeneration(manager: LiminaPreflightManager): void {
  createPreflightGenerationController(manager).startNextGeneration();
}

function createObserver(label = 'graph prepare'): AnalysisObserver {
  return new AnalysisObserver(label, performance.now());
}

async function withFixture(
  run: (fixture: PreflightFixture) => Promise<void>,
): Promise<void> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), 'limina-preflight-'));
  await mkdir(path.join(rootDirectory, 'packages/pkg'), { recursive: true });
  await mkdir(path.join(rootDirectory, 'node_modules'), { recursive: true });
  await Promise.all([
    writeFile(
      path.join(rootDirectory, 'limina.config.mjs'),
      'export default {};\n',
    ),
    writeFile(
      path.join(rootDirectory, 'package.json'),
      '{"name":"root","private":true}\n',
    ),
    writeFile(
      path.join(rootDirectory, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    ),
    writeFile(
      path.join(rootDirectory, 'packages/pkg/package.json'),
      '{"name":"@fixture/pkg","private":true}\n',
    ),
  ]);
  const vueTscManifest = requireFromTest.resolve('vue-tsc/package.json');
  await symlink(
    path.dirname(vueTscManifest),
    path.join(rootDirectory, 'node_modules/vue-tsc'),
    'junction',
  );

  const config = createConfig(rootDirectory);
  const cleanups: (() => void)[] = [];
  const createNamespace = (generation = 0, targetDirectory = rootDirectory) =>
    createLiminaArtifactNamespace({
      generation,
      rootDir: targetDirectory,
    });
  const onCleanup = (cleanup: () => void) => {
    cleanups.push(cleanup);
  };

  try {
    await run({
      config,
      createManager: (options = {}) => {
        const manager = new LiminaPreflightManager({
          config,
          ...options,
        });
        onCleanup(() => {
          manager.dispose();
        });
        return manager;
      },
      createNamespace,
      materializeCompetingGraph: async (generation = 0) => {
        const competingNamespace = createNamespace(generation);
        const competingProviders = createAnalysisProviders(
          config,
          competingNamespace,
        );
        onCleanup(() => {
          competingProviders.dispose?.();
        });
        await competingProviders.workspace.getValidatedContext();
        const competingGraph = await competingProviders.buildGraph.getGraph();
        await materializeGeneratedArtifactPlan(
          competingNamespace,
          competingGraph.artifactPlan,
        );
      },
      onCleanup,
      path: createFixturePathResolver(rootDirectory),
      rootDir: rootDirectory,
    });
  } finally {
    for (const cleanup of cleanups.toReversed()) {
      cleanup();
    }
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

describe('LiminaPreflightManager', () => {
  it.each([false, true])(
    'retains converged inference diagnostics after graph completion (failure: %s)',
    async (fails) => {
      await withFixture(async (fixture) => {
        const ambiguities = createFrameworkAmbiguities(fixture.path);
        const failure = new Error('locked semantic failure');
        const manager: LiminaPreflightManager = fixture.createManager({
          generatedGraphProvider: async () => {
            spyOnFrameworkAmbiguities(manager, ambiguities);
            if (fails) throw failure;
            return createGraph(manager.artifactNamespace);
          },
        });

        if (fails) {
          await expect(manager.ensureGeneratedGraph()).rejects.toBe(failure);
        } else {
          await manager.ensureGeneratedGraph();
        }
        expect(manager.getFrameworkInferenceAmbiguities()).toEqual(ambiguities);
        startNextGeneration(manager);
        expect(manager.getFrameworkInferenceAmbiguities()).toEqual([]);
      });
    },
  );

  it('preserves diagnostics across an early managed refresh failure but replaces a completed empty result', async () => {
    await withFixture(async (fixture) => {
      const ambiguities = createFrameworkAmbiguities(fixture.path);
      const manager: LiminaPreflightManager = fixture.createManager({
        generatedGraphProvider: async () => {
          spyOnFrameworkAmbiguities(manager, ambiguities);
          return createGraph(manager.artifactNamespace);
        },
      });
      const failure = new Error('managed refresh failed');
      const materialize = vi.spyOn(
        LiminaPreflightManager.prototype,
        'ensureExecutionArtifactsMaterialized',
      );
      fixture.onCleanup(() => {
        materialize.mockRestore();
      });

      await manager.ensureGeneratedGraph();
      materialize.mockRejectedValueOnce(failure);
      await expect(manager.refreshAfterManagedOutputs()).rejects.toBe(failure);
      expect(manager.getFrameworkInferenceAmbiguities()).toEqual(ambiguities);
      materialize.mockImplementationOnce(async function (
        this: LiminaPreflightManager,
      ) {
        spyOnFrameworkAmbiguities(this, []);
        vi.spyOn(this.providers.buildGraph, 'getGraph').mockResolvedValue(
          createGraph(this.artifactNamespace),
        );
        await this.ensureGeneratedGraph();
        throw failure;
      });
      await expect(manager.refreshAfterManagedOutputs()).rejects.toBe(failure);
      expect(manager.getFrameworkInferenceAmbiguities()).toEqual([]);
    });
  });

  it('discards diagnostics from a rejected analysis attempt before retrying', async () => {
    await withFixture(async (fixture) => {
      const retryFailure = new Error('retry failed before inference completed');
      let attempts = 0;
      const manager = fixture.createManager({
        analysisCache: true,
        generatedGraphProvider: async () => {
          attempts += 1;
          if (attempts > 1) throw retryFailure;
          spyOnFrameworkAmbiguities(
            manager,
            createFrameworkAmbiguities(fixture.path),
          );
          throw new AnalysisInputDriftError('fixture input drift');
        },
      });

      await expect(manager.ensureGeneratedGraph()).rejects.toBe(retryFailure);
      expect(attempts).toBe(2);
      expect(manager.getFrameworkInferenceAmbiguities()).toEqual([]);
    });
  });

  it('caches generated graph promises within a generation', async () => {
    await withFixture(async (fixture) => {
      let graph = createGraph(fixture.createNamespace());
      const getGraph = vi.fn(async () => graph);
      const manager = fixture.createManager({
        generatedGraphProvider: getGraph,
      });

      const [first, second] = await Promise.all([
        manager.ensureGeneratedGraph(),
        manager.ensureGeneratedGraph(),
      ]);

      expect(first).toBe(graph);
      expect(second).toBe(graph);
      expect(getGraph).toHaveBeenCalledTimes(1);

      startNextGeneration(manager);
      graph = createGraph(manager.artifactNamespace);
      await expect(manager.ensureGeneratedGraph()).resolves.toBe(graph);

      expect(getGraph).toHaveBeenCalledTimes(2);
      expect(manager.run.generation).toBe('1');
    });
  });

  it('uses a generatedGraphProvider before core graph access', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const graph = createGraph(namespace);
      const provider = vi.fn(async () => graph);
      const getGraph = vi.fn(async () => {
        throw new Error('core graph should not be used');
      });
      const manager = fixture.createManager({
        generatedGraphProvider: provider,
        providers: createFakeCore({
          config: fixture.config,
          getGraph,
          namespace,
        }),
      });

      await expect(manager.ensureGeneratedGraph()).resolves.toBe(graph);
      await expect(manager.ensureGeneratedGraph()).resolves.toBe(graph);

      expect(provider).toHaveBeenCalledTimes(1);
      expect(getGraph).not.toHaveBeenCalled();
    });
  });

  it('deduplicates in-flight materialization and caches one successful receipt', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const generatedPath = fixture.path('.limina', 'generated.json');
      const graph = createGraph(
        namespace,
        await createSingleConfigArtifactPlan(namespace, generatedPath, '{}\n'),
      );
      const graphReady = deferred<GeneratedTsconfigGraphResult>();
      const manager = fixture.createManager({
        generatedGraphProvider: () => graphReady.promise,
        providers: createFakeCore({ config: fixture.config, namespace }),
      });
      const output: string[] = [];
      const flow = createLiminaCheckFlowReporter({
        env: { CI: 'true' },
        output: {
          write: (line) => {
            output.push(line);
          },
        },
      });
      const progress = createTaskProgressReporter(flow.tree('graph prepare'));
      const materialize = () =>
        measureGraphMaterialization({
          materialize: (onAccess) =>
            manager.ensureGeneratedArtifactsMaterialized(onAccess),
          progress,
          purpose: 'complete',
        });

      const profile = createObserver();
      const receipts = await runWithProfile(profile, async () => {
        const prepared = manager.ensureGeneratedGraph();
        expect(manager.ensureGeneratedGraph()).toBe(prepared);
        const requests = [materialize(), materialize(), materialize()];
        const waiting = profile
          .snapshot()
          .work.filter(
            ({ op, end }) => op.startsWith('graph.wait.') && end === 'open',
          )
          .map(({ op }) => op);
        graphReady.resolve(graph);
        const joined = await Promise.all(requests);
        expect(await prepared).toBe(joined[0]?.graph);
        expect(waiting).toEqual([
          'graph.wait.preparation',
          'graph.wait.materialization',
          'graph.wait.materialization',
        ]);
        return [...joined, await materialize()];
      });
      expect(receipts[0]).toBe(receipts[1]);
      expect(receipts[1]).toBe(receipts[2]);
      expect(receipts[2]).toBe(receipts[3]);
      expect(receipts[0]?.generation).toBe(0);
      expect(await readFile(generatedPath, 'utf8')).toBe('{}\n');
      expect(
        output.filter((line) =>
          line.includes('[start] materialize complete reference graph'),
        ),
      ).toHaveLength(1);
      expect(
        output.filter((line) =>
          line.includes('[pass] wait for complete reference graph ('),
        ),
      ).toHaveLength(2);
      expect(output.join('')).toMatch(
        /^\s*\[pass\] reuse complete reference graph$/mu,
      );
      const snapshot = profile.snapshot();
      const completion = snapshot.graphs.find(
        (row) => row.receipt !== undefined,
      );
      expect(completion?.prepared?.map(({ gate }) => gate)).toEqual([
        'preflight',
      ]);
      expect(completion?.applied?.atUs).toBeLessThanOrEqual(
        completion?.receipt?.atUs ?? -1,
      );
      const attempts = snapshot.work.filter(
        ({ op }) => op === 'graph.materialize',
      );
      expect(attempts).toHaveLength(1);
      const waiters = snapshot.work
        .filter((work) => work.end === 'shared' && work.reuse === 'joined')
        .filter(({ op }) => op === 'graph.wait.materialization');
      expect(waiters).toHaveLength(2);
      for (const waiter of waiters) {
        expect(waiter.producer).toEqual({ work: attempts[0]?.id });
        expect(waiter.time[0]).toBeLessThan(waiter.time[1]);
        expect(waiter.time[1]).toBeGreaterThanOrEqual(
          completion?.applied?.atUs ?? -1,
        );
      }
      expect(snapshot.work).toContainEqual(
        expect.objectContaining({
          end: 'shared',
          op: 'graph.wait.preparation',
          reuse: 'joined',
        }),
      );
      expect(
        snapshot.providerRuns.find(({ id }) => id === completion?.providerRun)
          ?.view,
      ).toBe(completion?.receipt?.view);
      const requests = snapshot.graphs.filter(
        (row) => row.requestGate === 'receipt' && row.result === completion?.id,
      );
      expect(requests).toHaveLength(4);
      for (const request of requests) {
        expect(request.deliveredAtUs).toBeGreaterThanOrEqual(
          completion?.receipt?.atUs ?? Infinity,
        );
      }
      const relations = snapshot.links
        .filter(
          ({ from, to }) =>
            requests.some((row) => row.request === from) &&
            to === attempts[0]?.id,
        )
        .map(({ kind }) => kind);
      expect(relations).toEqual(['uses-result', 'uses-result']);
    });
  });

  it('does not describe a rejected memoized graph as a ready shared result', async () => {
    await withFixture(async (fixture) => {
      const failure = new Error('Rejected graph');
      const graphReady = deferred<GeneratedTsconfigGraphResult>();
      const providerStarted = deferred<void>();
      const getGraph = vi.fn(() => {
        providerStarted.resolve();
        return graphReady.promise;
      });
      const manager = fixture.createManager({
        generatedGraphProvider: getGraph,
      });

      const profile = createObserver('graph check');
      await runWithProfile(profile, async () => {
        const results = Promise.allSettled([
          manager.ensureGeneratedGraph(),
          manager.ensureGeneratedArtifactsMaterialized(),
          manager.ensureGeneratedArtifactsMaterialized(),
        ]);
        await providerStarted.promise;
        graphReady.reject(failure);
        expect(await results).toEqual(
          Array.from({ length: 3 }, () => ({
            reason: failure,
            status: 'rejected',
          })),
        );
        await expect(manager.ensureGeneratedGraph()).rejects.toBe(failure);
      });
      expect(getGraph).toHaveBeenCalledTimes(1);
      const snapshot = profile.snapshot();
      expect(
        snapshot.graphs.filter((row) => row.requestGate === 'preflight'),
      ).toHaveLength(3);
      expect(
        snapshot.graphs.some(
          (row) =>
            row.result !== undefined ||
            row.source === 'shared' ||
            row.deliveredAtUs !== undefined,
        ),
      ).toBe(false);
      expect(snapshot.work.some((work) => work.end === 'shared')).toBe(false);
      const failedWaits = snapshot.work
        .filter((work) => work.end === 'failed')
        .filter(({ op }) => op.startsWith('graph.wait.'));
      expect(failedWaits.map(({ op }) => op)).toEqual([
        'graph.wait.preparation',
        'graph.wait.materialization',
      ]);
      for (const wait of failedWaits) {
        expect(wait.time?.[0]).toBeLessThan(wait.time?.[1] ?? -1);
        expect(snapshot.links).toContainEqual(
          expect.objectContaining({ from: wait.id, kind: 'waits-for' }),
        );
      }
    });
  });

  it('withholds aggregate application and a receipt when an auxiliary fails after the root writes', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const scope = fixture.path('packages/pkg');
      const auxiliaryNamespace = fixture.createNamespace(0, scope);
      const otherNamespace = fixture.createNamespace(0, scope);
      const file = fixture.path('.limina', 'generated.json');
      const graph = createGraph(
        namespace,
        await createSingleConfigArtifactPlan(namespace, file, '{}\n'),
      );
      graph.auxiliaryArtifacts = [
        {
          namespace: auxiliaryNamespace,
          plan: createEmptyFixtureArtifactPlan(otherNamespace),
          replan: async () => {
            throw new Error('Unexpected auxiliary replan');
          },
          retiring: false,
        },
      ];
      const manager = fixture.createManager({
        generatedGraphProvider: async () => graph,
        providers: createFakeCore({ config: fixture.config, namespace }),
      });

      const profile = createObserver();
      await runWithProfile(profile, () =>
        expect(manager.ensureGeneratedArtifactsMaterialized()).rejects.toThrow(
          'different preflight generation',
        ),
      );
      expect(await readFile(file, 'utf8')).toBe('{}\n');
      const snapshot = profile.snapshot();
      expect(snapshot.summary.firstCompleteGraphPrepared).toMatchObject({
        atUs: expect.any(Number),
        gate: 'preflight',
      });
      expect(
        snapshot.graphs.some(
          (row) => row.applied !== undefined || row.receipt !== undefined,
        ),
      ).toBe(false);
      expect(manager.getMaterializedGraph()).toBeUndefined();
    });
  });

  it('records the managed receipt only when the active manager adopts its materialized view', async () => {
    await withFixture(async (fixture) => {
      const manager = fixture.createManager();
      const profile = createObserver('checker build');
      const materialize =
        LiminaPreflightManager.prototype.ensureExecutionArtifactsMaterialized;
      const staged = vi.spyOn(
        LiminaPreflightManager.prototype,
        'ensureExecutionArtifactsMaterialized',
      );
      fixture.onCleanup(() => {
        staged.mockRestore();
      });

      await runWithProfile(profile, async () => {
        const initial = await manager.ensureGeneratedArtifactsMaterialized();
        staged.mockImplementationOnce(async function (
          this: LiminaPreflightManager,
          purpose,
        ) {
          const receipt = await materialize.call(this, purpose);
          expect(manager.getMaterializedGraph()).toBe(initial.graph);
          const { graphs } = profile.snapshot();
          const id = profile.identity(receipt.graph, 'graph');
          const applied = graphs.find((row) => row.id === id);
          expect(applied?.applied).toBeDefined();
          expect(applied?.receipt).toBeUndefined();
          const delivery = graphs.find(
            (row) => row.requestGate === 'applied' && row.result === id,
          );
          expect(delivery?.deliveredAtUs).toBeGreaterThanOrEqual(
            applied?.applied?.atUs ?? Infinity,
          );
          return receipt;
        });
        const refreshed = await manager.refreshAfterManagedOutputs();
        expect(manager.getMaterializedGraph()).toBe(refreshed.graph);
        const snapshot = profile.snapshot();
        const receipts = snapshot.graphs.filter(
          (row) => row.receipt !== undefined,
        );
        expect(receipts.map(({ id }) => id)).toEqual([
          profile.identity(initial.graph, 'graph'),
          profile.identity(refreshed.graph, 'graph'),
        ]);
        expect(receipts[0]?.receipt?.view).not.toBe(receipts[1]?.receipt?.view);
        for (const receipt of receipts) {
          expect(
            snapshot.providerRuns.find(({ id }) => id === receipt.providerRun)
              ?.view,
          ).toBe(receipt.receipt?.view);
        }
      });
      expect(staged).toHaveBeenCalledOnce();
    });
  });

  it('replaces Vue input text on provider-only replan and reads materialized inputs', async () => {
    await withFixture(async (fixture) => {
      const configPath = fixture.path('packages/pkg/tsconfig.json');
      const sourcePath = fixture.path('packages/pkg/App.vue');
      await writeFile(
        configPath,
        JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          include: ['*.vue'],
        }),
      );
      await writeFile(
        sourcePath,
        '<script setup lang="ts">const value = "before"</script>',
      );
      const manager = fixture.createManager();
      const acquire = (providers: AnalysisProviderSet) => {
        const parsed = parseCheckerProjectConfigForContext({
          cache: providers.projectConfigs,
          configPath,
          context: { checkerPresets: ['vue-tsc'], extensions: [] },
          projectRootDir: fixture.rootDir,
        });
        if (parsed.vueSemanticIdentity === undefined) {
          throw new Error('Missing Vue identity');
        }
        return providers.vueSemanticContexts.acquire(
          parsed.vueSemanticIdentity,
        );
      };

      const profile = createObserver();
      const graph = await runWithProfile(profile, () =>
        manager.ensureGeneratedGraph(),
      );
      const initialProviders = manager.providers;
      const first = acquire(initialProviders);
      const source = first.language.scripts.get(sourcePath)?.snapshot;
      expect(source?.getText(0, source.getLength())).toContain('"before"');
      const generatedPath = graph.generatedFiles.keys().next().value!;
      expect(first.language.scripts.get(generatedPath)).toBeUndefined();

      await fixture.materializeCompetingGraph(0);
      await writeFile(
        sourcePath,
        '<script setup lang="ts">const value = "after"</script>',
      );
      const receipt = await runWithProfile(profile, () =>
        manager.ensureGeneratedArtifactsMaterialized(),
      );
      expect(receipt.generation).toBe(0);
      expect(manager.run.generation).toBe('0');
      expect(manager.providers).not.toBe(initialProviders);
      const next = acquire(manager.providers);
      expect(next).not.toBe(first);
      expect(() => first.assertActive()).toThrow('disposed');
      const updated = next.language.scripts.get(sourcePath)?.snapshot;
      expect(updated?.getText(0, updated.getLength())).toContain('"after"');
      const materialized = next.language.scripts.get(generatedPath)?.snapshot;
      expect(materialized?.getText(0, materialized.getLength())).toBe(
        await readFile(generatedPath, 'utf8'),
      );
      const snapshot = profile.snapshot();
      const original = profile.identity(graph, 'graph');
      const replacement = profile.identity(receipt.graph, 'graph');
      expect(
        snapshot.graphs
          .filter((row) => row.applied !== undefined)
          .map(({ id }) => id),
      ).toEqual([replacement]);
      const originalProducer = snapshot.graphs.find(
        (row) => row.requestGate === 'preflight' && row.result === original,
      )?.producer;
      const replacementProducer = snapshot.graphs.find(
        (row) => row.requestGate === 'preflight' && row.result === replacement,
      )?.producer;
      expect(snapshot.links).toContainEqual({
        from: replacementProducer,
        kind: 'supersedes',
        to: originalProducer,
      });
      const committed = snapshot.graphs.find(({ id }) => id === replacement);
      const ready = committed?.prepared?.find(
        ({ gate }) => gate === 'preflight',
      );
      const applyElapsed = snapshot.summary.graphRows.find(
        ({ graph: rowGraph }) => rowGraph === replacement,
      )?.artifactsApplyElapsedUs;
      expect(applyElapsed).toBeGreaterThanOrEqual(0);
      expect(applyElapsed).toBeLessThanOrEqual(
        (committed?.applied?.atUs ?? 0) - (ready?.atUs ?? Infinity),
      );
    });
  });

  it('rebuilds region events and canonical projection on provider-only materialization replan', async () => {
    await withFixture(async (fixture) => {
      const manager = fixture.createManager();
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';

      await mkdir(fixture.path('packages/pkg/live'), { recursive: true });
      await mkdir(fixture.path('packages/pkg/blocked'), { recursive: true });
      await symlink(
        fixture.path('packages/pkg/live'),
        fixture.path('alias'),
        linkType,
      );
      const initialIndex = await manager.ensureWorkspacePathIndex();
      const aliasPath = fixture.path('alias/missing.ts');
      const before = initialIndex.classifyPath(aliasPath);
      expect(before.package?.name).toBe('@fixture/pkg');
      const initialProviders = manager.providers;
      await manager.ensureGeneratedGraph();
      await fixture.materializeCompetingGraph(99);

      await rm(fixture.path('alias'));
      await symlink(
        fixture.path('packages/pkg/blocked'),
        fixture.path('alias'),
        linkType,
      );
      await writeFile(
        fixture.path('packages/pkg/blocked/package.json'),
        '{"private":true}\n',
      );
      const receipt = await manager.ensureGeneratedArtifactsMaterialized();
      expect(receipt.generation).toBe(0);
      expect(manager.providers).not.toBe(initialProviders);
      const refreshedIndex = await manager.ensureWorkspacePathIndex();
      expect(refreshedIndex).not.toBe(initialIndex);
      expect(await manager.ensureWorkspacePathIndex()).toBe(refreshedIndex);
      const after = refreshedIndex.classifyPath(aliasPath);
      expect(after.package).toBeNull();
      expect(after.boundary?.rootDir).toBe(
        fixture.path('packages/pkg/blocked'),
      );
      expect(after.canonicalPath).not.toBe(before.canonicalPath);
      expect(after.canonicalPath).toBe(
        refreshedIndex.classifyPath(
          fixture.path('packages/pkg/blocked/missing.ts'),
        ).canonicalPath,
      );
      expect(initialIndex.classifyPath(aliasPath)).toBe(before);
    });
  });

  it('hands an in-flight materialization slot across provider-only replan but not a new command generation', async () => {
    await withFixture(async (fixture) => {
      let manager!: LiminaPreflightManager;
      const replanStarted = deferred<void>();
      const releaseReplan = deferred<void>();
      const generatedGraphProvider = vi.fn(async () => {
        const graph = await manager.providers.buildGraph.getGraph();
        if (generatedGraphProvider.mock.calls.length === 2) {
          replanStarted.resolve();
          await releaseReplan.promise;
        }
        return graph;
      });
      manager = fixture.createManager({ generatedGraphProvider });
      const initialNamespace = manager.artifactNamespace;
      const initialGraph = await manager.ensureGeneratedGraph();

      await fixture.materializeCompetingGraph(99);
      vi.mocked(materializeGeneratedArtifactPlan).mockClear();

      const preparation = manager.ensureGeneratedArtifactsMaterialized();
      await replanStarted.promise;
      expect(manager.artifactNamespace).not.toBe(initialNamespace);

      const whileReplanning = manager.ensureGeneratedArtifactsMaterialized();
      expect(materializeGeneratedArtifactPlan).toHaveBeenCalledTimes(1);

      releaseReplan.resolve();
      const [preparationReceipt, concurrentReceipt] = await Promise.all([
        preparation,
        whileReplanning,
      ]);
      expect(concurrentReceipt).toBe(preparationReceipt);
      expect(preparationReceipt.graph).not.toBe(initialGraph);
      expect(generatedGraphProvider).toHaveBeenCalledTimes(2);
      expect(materializeGeneratedArtifactPlan).toHaveBeenCalledTimes(1);

      const observations = await Promise.all(
        [
          'graph:check',
          'source:check',
          'proof:check',
          'graph:prepare',
          'checker:build',
          'checker:typecheck',
        ].map(async (issueTask) => ({
          graph: await manager.ensureGeneratedGraph(),
          namespace: manager.artifactNamespace,
          providers: manager.providers,
          receipt:
            issueTask === 'graph:prepare' || issueTask.startsWith('checker:')
              ? await manager.ensureGeneratedArtifactsMaterialized()
              : undefined,
          run: manager.run,
        })),
      );
      for (const observation of observations) {
        expect(observation.graph).toBe(preparationReceipt.graph);
        expect(observation.namespace).toBe(manager.artifactNamespace);
        expect(observation.providers).toBe(manager.providers);
        expect(observation.run).toBe(manager.run);
        if (observation.receipt !== undefined) {
          expect(observation.receipt).toBe(preparationReceipt);
        }
      }
      expect(preparationReceipt.graph.artifactPlan.generationToken).toBe(
        manager.artifactNamespace.generationToken,
      );

      const cachedReceipts = await Promise.all([
        manager.ensureGeneratedArtifactsMaterialized(),
        manager.ensureGeneratedArtifactsMaterialized(),
        manager.ensureGeneratedArtifactsMaterialized(),
      ]);
      expect(cachedReceipts).toEqual([
        preparationReceipt,
        preparationReceipt,
        preparationReceipt,
      ]);
      expect(materializeGeneratedArtifactPlan).toHaveBeenCalledTimes(1);

      startNextGeneration(manager);
      const nextGenerationReceipt =
        await manager.ensureGeneratedArtifactsMaterialized();
      expect(nextGenerationReceipt).not.toBe(preparationReceipt);
      expect(nextGenerationReceipt.generation).toBe(1);
      expect(generatedGraphProvider).toHaveBeenCalledTimes(3);
      expect(materializeGeneratedArtifactPlan).toHaveBeenCalledTimes(2);
    });
  });

  it('clears a failed materialization slot so a later call can retry', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const collisionPath = fixture.path('.limina', 'collision.json');
      await mkdir(collisionPath, { recursive: true });
      const graph = createGraph(
        namespace,
        await createSingleConfigArtifactPlan(namespace, collisionPath, 'first'),
      );
      const manager = fixture.createManager({
        generatedGraphProvider: async () => graph,
        providers: createFakeCore({ config: fixture.config, namespace }),
      });

      await expect(
        manager.ensureGeneratedArtifactsMaterialized(),
      ).rejects.toBeDefined();
      const generatedPath = fixture.path('.limina', 'generated.json');
      (
        graph as { artifactPlan: GeneratedTsconfigGraphResult['artifactPlan'] }
      ).artifactPlan = await createSingleConfigArtifactPlan(
        namespace,
        generatedPath,
        'second',
      );
      await expect(
        manager.ensureGeneratedArtifactsMaterialized(),
      ).resolves.toMatchObject({ generation: 0 });
      expect(await readFile(generatedPath, 'utf8')).toBe('second');
    });
  });

  it('does not let old generation rejection or resolution replace the new slot', async () => {
    await withFixture(async (fixture) => {
      const oldGraph = deferred<GeneratedTsconfigGraphResult>();
      const newGraph = deferred<GeneratedTsconfigGraphResult>();
      const provider = vi
        .fn<() => Promise<GeneratedTsconfigGraphResult>>()
        .mockReturnValueOnce(oldGraph.promise)
        .mockReturnValueOnce(newGraph.promise);
      const manager = fixture.createManager({
        generatedGraphProvider: provider,
      });

      const waitForCalls = (count: number) =>
        vi.waitFor(() => {
          expect(provider).toHaveBeenCalledTimes(count);
        });

      const oldReceipt = manager.ensureGeneratedArtifactsMaterialized();
      await waitForCalls(1);
      startNextGeneration(manager);
      const generationOneNamespace = manager.artifactNamespace;
      const newReceipt = manager.ensureGeneratedArtifactsMaterialized();
      await waitForCalls(2);
      newGraph.resolve(createGraph(generationOneNamespace));
      await expect(newReceipt).resolves.toMatchObject({ generation: 1 });
      oldGraph.reject(new Error('old generation failed'));
      await expect(oldReceipt).rejects.toThrow('old generation failed');
      await expect(
        manager.ensureGeneratedArtifactsMaterialized(),
      ).resolves.toMatchObject({ generation: 1 });

      const profile = createObserver();
      await runWithProfile(profile, async () => {
        startNextGeneration(manager);
        const generationTwoNamespace = manager.artifactNamespace;
        const lateOld = deferred<GeneratedTsconfigGraphResult>();
        const latest = deferred<GeneratedTsconfigGraphResult>();
        provider
          .mockReturnValueOnce(lateOld.promise)
          .mockReturnValueOnce(latest.promise);
        const generationTwo = manager.ensureGeneratedArtifactsMaterialized();
        await waitForCalls(3);
        startNextGeneration(manager);
        const generationThreeNamespace = manager.artifactNamespace;
        const generationThree = manager.ensureGeneratedArtifactsMaterialized();
        await waitForCalls(4);
        const currentGraph = createGraph(generationThreeNamespace);
        latest.resolve(currentGraph);
        await expect(generationThree).resolves.toMatchObject({ generation: 3 });
        const staleGraph = createGraph(generationTwoNamespace);
        lateOld.resolve(staleGraph);
        if (workflowMode() === 'active') {
          await expect(generationTwo).rejects.toThrow(
            'Graph inputs changed before preparation completed',
          );
        } else {
          await expect(generationTwo).resolves.toMatchObject({ generation: 2 });
        }
        await expect(
          manager.ensureGeneratedArtifactsMaterialized(),
        ).resolves.toMatchObject({ generation: 3 });
        const snapshot = profile.snapshot();
        expect(
          snapshot.graphs
            .filter((row) => row.receipt !== undefined)
            .map(({ id }) => id),
        ).toEqual([profile.identity(currentGraph, 'graph')]);
        const stale = snapshot.graphs.find(
          (row) => row.id === profile.identity(staleGraph, 'graph'),
        );
        expect(stale?.prepared).toBeUndefined();
        if (workflowMode() === 'active') {
          expect(stale?.applied).toBeUndefined();
        } else {
          expect(stale?.applied).toBeDefined();
          expect(
            snapshot.work.find(({ id }) => id === stale?.applied?.work)?.end,
          ).toBe('superseded');
        }
      });
    });
  });

  it.runIf(workflowMode() === 'active')(
    'preserves the original input drift error from a superseded graph',
    async () => {
      await withFixture(async (fixture) => {
        const oldGraph = deferred<GeneratedTsconfigGraphResult>();
        const provider = vi.fn(() => oldGraph.promise);
        const manager = fixture.createManager({
          analysisCache: 'read-only',
          generatedGraphProvider: provider,
        });

        const oldReceipt = manager.ensureGeneratedArtifactsMaterialized();
        await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
        startNextGeneration(manager);
        const currentToken = manager.run.snapshotToken;
        const failure = new AnalysisInputDriftError(fixture.rootDir);
        oldGraph.reject(failure);

        await expect(oldReceipt).rejects.toBe(failure);
        expect(provider).toHaveBeenCalledTimes(1);
        expect(manager.run.snapshotToken).toBe(currentToken);
      });
    },
  );

  it('creates package entry plans without reading the generated graph', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const getGraph = vi.fn(async () => {
        throw new Error(
          'package selection should not read the generated graph',
        );
      });
      const manager = fixture.createManager({
        providers: createFakeCore({
          config: fixture.config,
          getGraph,
          namespace,
        }),
      });

      const options = {
        cwd: fixture.rootDir,
        packageNames: ['@fixture/pkg'],
        requireCwdPackageMatch: false,
        tool: 'boundary' as const,
      };
      const first = await manager.ensurePackageEntrySelectionPlan(options);
      const second = await manager.ensurePackageEntrySelectionPlan(options);

      expect(first).not.toBe(second);
      expect(first.entries).toHaveLength(1);
      expect(first.entries[0]?.label).toBe('@fixture/pkg');
      expect(getGraph).not.toHaveBeenCalled();
    });
  });

  it('shares one route traversal per normalized checker entry root while preserving projections', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const rootConfigPath = path.join(
        fixture.rootDir,
        '.limina/tsconfig.shared.build.json',
      );
      const rootConfigAlias = `${path.dirname(rootConfigPath)}${path.sep}.${path.sep}${path.basename(rootConfigPath)}`;
      const projectConfigPath = path.join(
        fixture.rootDir,
        '.limina/tsconfig.shared.dts.json',
      );
      await mkdir(path.dirname(rootConfigPath), { recursive: true });
      await writeFile(
        rootConfigPath,
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.shared.dts.json' }],
        }),
      );
      await writeFile(projectConfigPath, JSON.stringify({ files: [] }));
      const graph = createCheckedGraph(
        namespace,
        new Map([
          ['tsgo', rootConfigPath],
          ['vue-tsc', rootConfigAlias],
          ['tsc', rootConfigPath],
        ]),
      );
      const metrics = createTestMetricsRecorder();
      const customProviders = createFakeCore({
        config: fixture.config,
        namespace,
      });
      const dispose = vi.fn();
      customProviders.dispose = dispose;
      const manager = fixture.createManager({
        generatedGraphProvider: vi.fn(async () => graph),
        metrics,
        providers: customProviders,
      });

      const [graphRoutes, entryRoutes, sourceExtensions] = await Promise.all([
        manager.ensureGraphProjectRoutes(),
        manager.ensureCheckerEntryProjectRoutes(),
        manager.ensureSourceGraphProjectExtensions(),
      ]);

      expect(graphRoutes.problems).toEqual([]);
      expect(graphRoutes.routes.map((route) => route.checkerName)).toEqual([
        'tsgo',
        'vue-tsc',
        'tsc',
      ]);
      expect(entryRoutes.problems).toEqual([]);
      expect(entryRoutes.routes.map((route) => route.checkerName)).toEqual([
        'tsgo',
        'vue-tsc',
        'tsc',
      ]);
      const portableProjectConfigPath = toPortablePath(projectConfigPath);
      expect(
        sourceExtensions.projectContextsByPath.get(portableProjectConfigPath)
          ?.checkerPresets,
      ).toEqual(['tsgo', 'vue-tsc', 'tsc']);
      expect(
        sourceExtensions.projectExtensionsByPath.get(portableProjectConfigPath),
      ).toEqual(expect.arrayContaining(['.ts', '.vue']));
      expect(
        sourceExtensions.projectExtensionsByPath.get(portableProjectConfigPath),
      ).not.toContain('.svelte');

      const snapshot = metrics.snapshot();
      const countMetric = (name: string, kind: string): number | undefined =>
        snapshot.find((metric) => metric.name === name && metric.kind === kind)
          ?.count;
      for (const [name, kind, expectedCount] of [
        ['checker-route-projection', 'checker-snapshot', 3],
        ['checker-route-projection', 'unique-entry-root', 1],
        ['checker-route-traversal', 'traversal', 1],
        ['checker-route-traversal', 'cache-hit', 2],
        ['checker-route-projection', 'graph-route', 1],
        ['checker-route-projection', 'entry-route', 1],
        ['checker-route-projection', 'source-extension', 1],
      ] as const) {
        expect(countMetric(name, kind)).toBe(expectedCount);
      }
      expect(
        countMetric('checker-route-traversal', 'traversal') ?? 0,
      ).toBeLessThanOrEqual(
        countMetric('checker-route-projection', 'unique-entry-root') ?? 0,
      );

      const providers = manager.providers;
      expect(() => startNextGeneration(manager)).toThrow(
        'Custom analysis providers support generation 0 only and cannot advance.',
      );
      expect(manager.providers).toBe(providers);
      expect(manager.run.generation).toBe('0');
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  it('preserves projection-specific missing-entry diagnostics', async () => {
    await withFixture(async (fixture) => {
      const namespace = fixture.createNamespace();
      const graph = createCheckedGraph(
        namespace,
        new Map([
          ['vue-tsc', fixture.path('.limina', 'missing-vue.build.json')],
          ['tsc', fixture.path('.limina', 'missing-tsc.build.json')],
        ]),
      );
      const manager = fixture.createManager({
        generatedGraphProvider: vi.fn(async () => graph),
        providers: createFakeCore({ config: fixture.config, namespace }),
      });

      const graphRoutes = await manager.ensureGraphProjectRoutes();
      const entryRoutes = await manager.ensureCheckerEntryProjectRoutes();
      const sourceExtensions =
        await manager.ensureSourceGraphProjectExtensions();
      expect(graphRoutes.problems).toEqual([
        [
          'Missing generated checker graph entry:',
          '  checker: tsgo',
          '  reason: run limina graph prepare before collecting checker graph routes.',
        ].join('\n'),
        [
          'Checker graph entry references a missing tsconfig:',
          '  checker: vue-tsc',
          '  config: .limina/missing-vue.build.json',
        ].join('\n'),
        [
          'Checker graph entry references a missing tsconfig:',
          '  checker: tsc',
          '  config: .limina/missing-tsc.build.json',
        ].join('\n'),
      ]);
      expect(entryRoutes.problems).toEqual([
        [
          'Missing generated checker entry:',
          '  checker: tsgo',
          '  reason: run limina graph prepare before collecting checker entry routes.',
        ].join('\n'),
        [
          'Checker entry references a missing tsconfig:',
          '  checker: vue-tsc',
          '  config: .limina/missing-vue.build.json',
        ].join('\n'),
        [
          'Checker entry references a missing tsconfig:',
          '  checker: tsc',
          '  config: .limina/missing-tsc.build.json',
        ].join('\n'),
      ]);
      expect(sourceExtensions.problems).toEqual(graphRoutes.problems);
    });
  });
});
