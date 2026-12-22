import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import { withRequestSignal } from '#utils/request-signal';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { workflowMode } from '#utils/workflow-mode';
import { execFileSync } from 'node:child_process';
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  type AnalysisProfile,
  runWithProfile,
} from '../application/analysis/observability';
import { loadConfig } from '../config/loader';
import { sourceCompletenessSeal } from '../core/build-graph/source-completeness-seal';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import { LiminaPreflightManager } from '../preflight';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import {
  createDefaultRunner,
  createFrameworkCheckerTargets,
} from '../typecheck/targets';
import {
  createSvelteProducerWorkspace,
  linkPackages,
  observeConfig,
} from './helpers/producer-workspace';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const require = createRequire(import.meta.url);

async function createProducerWorkspace(checker: 'vue-tsc' | 'tsc' = 'vue-tsc') {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'vue-handoff-workspace',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - lib\n  - app\n',
    'limina.config.json': JSON.stringify({
      regions: {
        checkers: {
          [checker]: { include: ['lib/tsconfig.json', 'app/tsconfig.json'] },
        },
      },
    }),
    'lib/package.json': JSON.stringify({
      name: '@fixture/vue-lib',
      private: true,
      type: 'module',
      exports: './src/index.ts',
    }),
    ...(checker === 'vue-tsc'
      ? {
          'lib/src/Comp.vue':
            '<script setup lang="ts">export interface Props { label: string }</script><template><span /></template>\n',
          'lib/src/index.ts': 'export { default as Comp } from "./Comp.vue";\n',
        }
      : { 'lib/src/index.ts': 'export const Comp = 1;\n' }),
    'lib/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        emitDeclarationOnly: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        lib: ['ES2022', 'DOM'],
        types: [],
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src/**/*.ts', 'src/**/*.vue'],
    }),
    'app/package.json': JSON.stringify({
      name: '@fixture/vue-app',
      private: true,
      type: 'module',
      dependencies: { '@fixture/vue-lib': 'workspace:*' },
    }),
    'app/src/index.ts':
      'import { Comp } from "@fixture/vue-lib"; export const used = Comp;\n',
    'app/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        emitDeclarationOnly: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        lib: ['ES2022', 'DOM'],
        types: [],
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
    }),
  });
  await linkPackages(fixture.root, [
    ['vue-tsc', 'vue-tsc'],
    ['vue', 'vue'],
    ['typescript', 'typescript'],
  ]);
  await mkdir(fixture.path('app', 'node_modules', '@fixture'), {
    recursive: true,
  });
  await symlink(
    fixture.path('lib'),
    fixture.path('app', 'node_modules', '@fixture', 'vue-lib'),
    'junction',
  );
  const config = await loadConfig({
    configPath: fixture.path('limina.config.json'),
  });
  return { fixture, config };
}

function createResidentProducer(
  { configPath }: Awaited<ReturnType<typeof loadConfig>>,
  purpose: 'complete' | 'producer-build' = 'producer-build',
) {
  const payload = observeConfig(configPath);
  // Deliberately deliver no watcher events. Every invocation has a new manager.
  const cache = new ResidentAnalysis(() => {});
  return (shouldForce = false, shouldPublish = false) =>
    cache.run(async () => {
      const config = receiveConfig(payload);
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: true,
        forceAnalysisCache: shouldForce,
      });
      const observer = new AnalysisObserver('check', performance.now());
      try {
        const graph = await runWithProfile(observer, async () =>
          purpose === 'complete'
            ? preflight.ensureGeneratedGraph()
            : preflight.ensureProducerBuildPlan(),
        );
        observer.stop(true);
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        const { metrics, work } = observer.snapshot();
        if (shouldPublish && graph.purpose === 'producer-build') {
          const built = await ensureBuilt({
            config,
            preflight,
            cwd: config.rootDir,
            runner: createDefaultRunner({ stdio: 'ignore' }),
          });
          if (!built.hasValidReceipt)
            throw new Error('Producer build did not issue a receipt.');
          await preflight.prepareConsumerPhase(built.receipt);
        }
        if (shouldPublish) {
          await preflight.ensureGeneratedArtifactsMaterialized();
          await preflight.publishAnalysisCache();
        }
        return {
          work: work.map((entry) => entry.op),
          hits: (name: string, event = 'reused') =>
            metrics
              .filter((entry) => entry.key === `daemon.${name}.${event}`)
              .reduce((sum, entry) => sum + entry.value, 0),
          owners: graph.ownershipPlan?.typeConfigs,
          edges: graph.dependencyEdges,
          outputs:
            graph.purpose === 'producer-build'
              ? graph.declarationOutputs
              : undefined,
          analysis: {
            diagnostics: graph.dependencyAnalysis?.diagnostics,
            declarationDiagnostics:
              graph.dependencyAnalysis?.declarationValidation?.diagnostics,
            packageRequests: graph.dependencyAnalysis?.packageRequests,
            facts: graph.dependencyAnalysis?.facts,
            manifest: graph.manifest,
            framework: sourceCompletenessSeal(graph.dependencyAnalysis!)
              ?.framework,
          },
          files: graph.generatedFiles,
        };
      } finally {
        preflight.dispose();
      }
    });
}

function expectFrameworkHandoff(
  profile: AnalysisProfile,
  projects: string[],
  start: number,
  end: number,
) {
  const handoffs = profile.metrics.filter(
    (entry) => entry.key === 'graph.locked-projects.handoff',
  );
  expect(
    new Map(handoffs.map((entry) => [entry.scope[1], entry.value])),
  ).toEqual(new Map(projects.map((project) => [project, 1])));
  expect(
    profile.work.filter(
      (entry) =>
        entry.op === 'locked-project-dependencies' &&
        entry.scope[0] === 'project' &&
        projects.includes(entry.scope[1]) &&
        entry.time !== undefined &&
        entry.time[0] >= start &&
        entry.time[1] <= end,
    ),
  ).toHaveLength(0);
}

describe.runIf(workflowMode() === 'active')(
  'producer-to-complete incremental handoff reuse',
  () => {
    it.each(['vue-tsc', 'tsc'] as const)(
      'revalidates resident producer dependencies, ownership and outgoing references for %s without watcher hints',
      async (checker) => {
        const { fixture, config } = await createProducerWorkspace(checker);
        const dependencies =
          checker === 'vue-tsc'
            ? 'project-dependencies'
            : 'native-dependencies';
        try {
          const run = createResidentProducer(config);
          const source = fixture.path('app/src/index.ts');
          const original = await readFile(source, 'utf8');
          await utimes(source, 1_700_000_000, 1_700_000_000);
          const seed = await run(false, true);
          const hot = await run();
          // Resuming a whole project must bypass its lower-level collection.
          expect(hot.hits('locked-projects')).toBe(2);
          expect(hot.work).not.toContain('locked-project-dependencies');
          expect(hot.hits(dependencies)).toBe(0);
          if (checker === 'vue-tsc')
            expect(hot.hits(dependencies, 'borrowed')).toBe(0);
          expect(hot.hits('checker-component')).toBeGreaterThan(0);
          expect(hot.hits('producer-references')).toBeGreaterThan(0);
          expect(hot.edges).toEqual(seed.edges);
          expect(hot.owners).toEqual(seed.owners);
          expect(hot.outputs).toEqual(seed.outputs);
          if (checker === 'vue-tsc') {
            // The first materialization creates a managed manifest, changing the
            // virtual namespace seen by the mapping worker exactly once.
            const stable = await run();
            expect(stable.work).not.toContain(
              'vue-producer-output-mapping-process',
            );
          }
          await writeFile(
            source,
            'export const used = 1;'.padEnd(original.length),
          );
          await utimes(source, 1_700_000_000, 1_700_000_000);
          const edited = await run();
          const forced = await run(true);
          expect(edited.edges).not.toEqual(seed.edges);
          expect(edited.hits('locked-projects')).toBe(1);
          expect(
            edited.work.filter((op) => op === 'locked-project-dependencies'),
          ).toHaveLength(1);
          expect(edited.hits(dependencies)).toBe(0);
          if (checker === 'vue-tsc') {
            expect(edited.hits(dependencies, 'borrowed')).toBe(0);
            expect(forced.hits(dependencies, 'borrowed')).toBe(0);
          }
          expect(edited.hits('producer-references')).toBe(0);
          if (checker === 'vue-tsc')
            expect(edited.work).toContain(
              'vue-producer-output-mapping-process',
            );
          expect(edited.edges).toEqual(forced.edges);
          expect(edited.owners).toEqual(forced.owners);
          expect(edited.outputs).toEqual(forced.outputs);
          expect(edited.files).toEqual(forced.files);
          if (checker === 'vue-tsc')
            expect(forced.work).toContain(
              'vue-producer-output-mapping-process',
            );
          for (const name of [
            'locked-projects',
            dependencies,
            'checker-component',
            'producer-references',
          ])
            expect(forced.hits(name)).toBe(0);
        } finally {
          await fixture.cleanup();
        }
      },
    );

    it('recolors only split and merged components and remaps moved imports', async () => {
      const { fixture, config } = await createProducerWorkspace('tsc');
      try {
        const paths = ['lib', 'app', 'peer', 'other'];
        await writeFile(
          fixture.path('pnpm-workspace.yaml'),
          `packages:\n${paths.map((p) => `  - ${p}\n`).join('')}`,
        );
        await writeFile(
          config.configPath!,
          JSON.stringify({
            regions: {
              checkers: {
                tsc: { include: ['*/tsconfig.json'] },
              },
            },
          }),
        );
        for (const name of ['peer', 'other']) {
          await mkdir(fixture.path(name, 'src'), { recursive: true });
          await writeFile(
            fixture.path(name, 'package.json'),
            JSON.stringify({
              name: `@fixture/${name}`,
              private: true,
              type: 'module',
            }),
          );
          await writeFile(
            fixture.path(name, 'tsconfig.json'),
            await readFile(fixture.path('lib/tsconfig.json')),
          );
        }
        const link = 'export { Comp } from "../../other/src/index.js";\n';
        await writeFile(
          fixture.path('other/src/index.ts'),
          'export const Comp = 2;\n',
        );
        await writeFile(fixture.path('peer/src/index.ts'), link);
        const run = createResidentProducer(config);
        const app = fixture.path('app/src/index.ts');
        const seed = await run(false, true);
        expect(seed.edges).toHaveLength(2);
        expect(seed.hits('checker-component', 'rebuilt')).toBe(2);
        expect(seed.hits('producer-references', 'mapped')).toBe(2);
        const hot = await run();
        expect(hot.hits('checker-component', 'reused')).toBe(2);
        expect(hot.hits('checker-component', 'rebuilt')).toBe(0);
        expect(hot.hits('producer-references', 'reused')).toBe(2);
        expect(hot.hits('producer-references', 'mapped')).toBe(0);
        expect(hot.edges).toEqual(seed.edges);
        await writeFile(app, 'export const used = 1;\n');
        const split = await run();
        expect(split.hits('checker-component')).toBe(1);
        expect(split.hits('checker-component', 'rebuilt')).toBe(2);
        expect(split.hits('producer-references')).toBe(1);
        expect(split.edges).toMatchObject([
          {
            fromConfigPath: fixture.path('peer/tsconfig.json'),
            toConfigPath: fixture.path('other/tsconfig.json'),
          },
        ]);
        await writeFile(app, link);
        const merged = await run();
        expect(merged.hits('checker-component')).toBe(1);
        expect(merged.hits('checker-component', 'rebuilt')).toBe(1);
        expect(merged.hits('producer-references')).toBe(1);
        expect(merged.edges).toHaveLength(2);
        expect(
          merged.edges.every(
            (edge) => edge.toConfigPath === fixture.path('other/tsconfig.json'),
          ),
        ).toBe(true);
        await writeFile(app, `\n${link}`);
        const moved = await run();
        expect(moved.hits('checker-component')).toBe(2);
        expect(moved.hits('producer-references')).toBe(1);
        expect(moved.hits('producer-references', 'mapped')).toBe(1);
        expect(moved.edges).not.toEqual(merged.edges);
        const cold = await run(true);
        expect(moved.owners).toEqual(cold.owners);
        expect(moved.edges).toEqual(cold.edges);
        expect(moved.files).toEqual(cold.files);
        await rm(fixture.path('app'), { recursive: true });
        const removed = await run();
        expect(removed.hits('checker-component')).toBe(1);
        expect(removed.hits('checker-component', 'rebuilt')).toBe(1);
        expect(removed.owners?.has(fixture.path('app/tsconfig.json'))).toBe(
          false,
        );
        expect(removed.edges).toEqual(split.edges);
        const withoutApp = await run(true);
        expect(removed.analysis).toEqual(withoutApp.analysis);
        expect(removed.owners).toEqual(withoutApp.owners);
        expect(removed.files).toEqual(withoutApp.files);
      } finally {
        await fixture.cleanup();
      }
    });

    it.each(['tsc', 'vue-tsc'] as const)(
      'adopts current %s edges on a complete graph without a consumer receipt',
      async (checker) => {
        const { fixture, config } = await createProducerWorkspace(checker);
        try {
          const run = createResidentProducer(config, 'complete');
          const cold = await run(false, true);
          const hot = await run();
          expect(cold.edges).toHaveLength(1);
          expect(hot.hits('producer-references')).toBe(1);
          const force = await run(true);
          expect(hot.edges).toEqual(force.edges);
          expect(hot.owners).toEqual(force.owners);
          expect(hot.files).toEqual(force.files);
          expect(hot.analysis).toEqual(force.analysis);
        } finally {
          await fixture.cleanup();
        }
      },
    );

    it('reports a new implicit reference conflict across unchanged ownership inputs', async () => {
      const { fixture, config } = await createProducerWorkspace('tsc');
      try {
        await writeFile(
          fixture.path('app/src/index.ts'),
          'export const answer = 1;\n',
        );
        await writeFile(
          config.configPath!,
          JSON.stringify({
            regions: {
              checkers: {
                tsc: { include: ['app/tsconfig.json'] },
                'vue-tsc': { include: ['lib/tsconfig.json'] },
              },
            },
          }),
        );
        const run = createResidentProducer(config);
        const seed = await run();
        const hot = await run();
        expect(hot.hits('checker-component')).toBe(2);
        const filename = fixture.path('app/tsconfig.json');
        const original = await readFile(filename, 'utf8');
        const app = JSON.parse(original);
        app.liminaOptions = {
          implicitRefs: [
            { path: '../lib/tsconfig.json', reason: 'uses lib declarations' },
          ],
        };
        await writeFile(filename, JSON.stringify(app));
        for (const shouldForce of [false, true])
          await expect(run(shouldForce)).rejects.toThrow(
            /Build checker ownership conflict:[\s\S]+liminaOptions.implicitRefs ..\/lib\/tsconfig.json/u,
          );
        await writeFile(filename, original);
        expect((await run()).owners).toEqual(seed.owners);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reopens only complete Svelte groups and catches a peer edit with restored mtime', async () => {
      const { fixture, config } = await createSvelteProducerWorkspace();
      try {
        const peer = fixture.path('app/src/Peer.svelte');
        await writeFile(
          peer,
          '<script lang="ts">export let note = "aa";</script><p>{note}</p>',
        );
        // Date round trips can otherwise truncate sub-millisecond stamps.
        await utimes(peer, 1_700_000_000, 1_700_000_000);
        const run = createResidentProducer(config);
        const first = await run();
        expect(first.work).toContain('svelte-program-create');
        const hot = await run();
        expect(hot.work).not.toContain('svelte-program-create');
        expect(hot.files).toEqual(first.files);
        const original = await readFile(peer, 'utf8');
        const stamp = await stat(peer);
        await writeFile(peer, original.replace('"aa"', '"bb"'));
        await utimes(peer, stamp.atime, stamp.mtime);
        expect((await stat(peer)).mtimeMs).toBe(stamp.mtimeMs);
        const changed = await run();
        expect(changed.work).toContain('svelte-program-create');
        const forced = await run(true);
        expect(forced.work).toContain('svelte-program-create');
        expect(changed.edges).toEqual(forced.edges);
        expect(changed.outputs).toEqual(forced.outputs);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reuses module projections after a Proof-only graph and Svelte handoff', async () => {
      const { fixture } = await createSvelteProducerWorkspace();
      try {
        const { path } = fixture;
        await copyFile(
          path('shared/src/index.ts'),
          path('shared/src/greet.ts'),
        );
        await writeFile(
          path('shared/src/index.ts'),
          'export { greet } from "./greet";',
        );
        const payload = observeConfig(path('limina.config.json'));
        const resident = new ResidentAnalysis(() => {});
        const run = async (command: 'proof' | 'check') => {
          const config = receiveConfig(payload);
          const observer = new AnalysisObserver(command, performance.now());
          const preflight = new LiminaPreflightManager({
            config,
            analysisCache: command === 'check' || 'read-only',
            subscriptionPlan: planCapabilitySubscriptions(
              command === 'proof'
                ? ['proof:check']
                : ['graph:check', 'proof:check', 'source:check'],
            ),
          });
          try {
            await runWithProfile(observer, async () => {
              if (command === 'proof') {
                await resident.run(
                  () => preflight.ensureGeneratedGraph(),
                  'prepare',
                );
                return;
              }
              const built = await resident.run(
                () =>
                  ensureBuilt({
                    config,
                    preflight,
                    cwd: fixture.root,
                    runner: createDefaultRunner({ stdio: 'ignore' }),
                  }),
                'prepare',
              );
              if (!built.hasValidReceipt)
                throw new Error('Missing producer receipt.');
              await resident.run(async () => {
                await preflight.prepareConsumerPhase(built.receipt);
                await preflight.ensureGeneratedArtifactsMaterialized();
                await preflight.publishAnalysisCache();
              }, 'consumer');
            });
            observer.stop(true);
            return observer.snapshot();
          } finally {
            preflight.dispose();
          }
        };
        const resolutions = expect.objectContaining({
          key: 'cache.generated-module-projection.resolve.calls',
        });
        expect((await run('check')).metrics).toContainEqual(resolutions);
        await run('proof');
        const warm = await run('check');
        expect(warm.metrics).not.toContainEqual(resolutions);
        expect(warm.decisions).toContainEqual(
          expect.objectContaining({
            layer: 'generated-module-projection',
            stage: 'adoption',
            outcome: 'adopted',
          }),
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('rebuilds only the Svelte consumer whose current declaration mirror changed', async () => {
      const { fixture } = await createSvelteProducerWorkspace();
      try {
        const { path } = fixture;
        await writeFile(
          path('pnpm-workspace.yaml'),
          'packages:\n  - shared\n  - app\n  - peer\n',
        );
        await writeFile(
          path('limina.config.json'),
          JSON.stringify({
            regions: {
              checkers: {
                tsc: { include: ['shared/tsconfig.json'] },
                'svelte-check': {
                  include: ['app/tsconfig.json', 'peer/tsconfig.json'],
                },
              },
            },
          }),
        );
        await mkdir(path('peer/src'), { recursive: true });
        await writeFile(
          path('peer/package.json'),
          JSON.stringify({
            name: '@fixture/peer',
            type: 'module',
            private: true,
            devDependencies: { svelte: '4.0.0', 'svelte-check': '4.0.0' },
          }),
        );
        await writeFile(
          path('peer/src/Peer.svelte'),
          '<script lang="ts">export let value = 1;</script><p>{value}</p>\n',
        );
        await copyFile(path('app/tsconfig.json'), path('peer/tsconfig.json'));
        await linkPackages(path('peer'), [
          ['typescript', 'typescript'],
          ['svelte', 'svelte-v4-min'],
          ['svelte-check', 'svelte-check-v4-min'],
          ['svelte2tsx', 'svelte2tsx'],
        ]);

        // The app reads the mirror itself. Both projects see the same virtual
        // namespace, but the independent peer never requests that declaration.
        const mirror = '.limina/declarations/svelte/shared/src/index.d.ts';
        const app = JSON.parse(
          await readFile(path('app/tsconfig.json'), 'utf8'),
        );
        app.compilerOptions.paths = {
          '@fixture/shared': [`../${mirror}`, '../shared/src/index.ts'],
        };
        await writeFile(path('app/tsconfig.json'), JSON.stringify(app));
        const payload = observeConfig(path('limina.config.json'));
        const cache = new ResidentAnalysis(() => {});
        async function run(shouldForce = false) {
          const config = receiveConfig(payload);
          const preflight = new LiminaPreflightManager({
            config,
            analysisCache: true,
            forceAnalysisCache: shouldForce,
          });
          try {
            const built = await cache.run(
              () =>
                ensureBuilt({
                  config,
                  preflight,
                  cwd: fixture.root,
                  runner: createDefaultRunner({ stdio: 'ignore' }),
                }),
              'prepare',
            );
            if (!built.hasValidReceipt)
              throw new Error('Missing producer receipt.');
            const observer = new AnalysisObserver('check', performance.now());
            const graph = await cache.run(async () => {
              const materialized = await runWithProfile(observer, async () => {
                await preflight.prepareConsumerPhase(built.receipt);
                return preflight.ensureGeneratedArtifactsMaterialized();
              });
              await preflight.publishAnalysisCache();
              return materialized.graph;
            }, 'consumer');
            expect(graph.producerBuildReceipt).toBe(built.receipt);
            observer.stop(true);
            const { work, contexts } = observer.snapshot();
            const projects = new Map(
              contexts.map((entry) => [entry.id, entry.project]),
            );
            const created = new Set(
              work
                .filter((entry) => entry.op === 'svelte-program-create')
                .map((entry) =>
                  entry.scope[0] === 'context'
                    ? projects.get(entry.scope[1])
                    : entry.scope[1],
                ),
            );
            return {
              receipt: built.receipt.identity,
              app: created.has(observer.project(path('app/tsconfig.json'))),
              peer: created.has(observer.project(path('peer/tsconfig.json'))),
              edges: graph.dependencyEdges,
              files: graph.generatedFiles,
              inputs: work.some(
                (entry) =>
                  entry.op === 'framework-execution-input-program-create',
              ),
            };
          } finally {
            preflight.dispose();
          }
        }
        const first = await run();
        expect(first).toMatchObject({ app: true, peer: true, inputs: true });
        expect(first.edges).toContainEqual(
          expect.objectContaining({
            kind: 'framework-declaration',
            resolvedFilePath: path(mirror),
          }),
        );
        const hot = await run();
        expect(hot).toMatchObject({ app: false, peer: false, inputs: false });
        expect(hot.edges).toEqual(first.edges);
        await writeFile(
          path('shared/src/index.ts'),
          'export const greet = (name: string) => 1;\n',
        );
        const changed = await run();
        expect(changed.receipt).not.toBe(hot.receipt);
        expect(changed).toMatchObject({ app: true, peer: false, inputs: true });
        expect(await readFile(path(mirror), 'utf8')).toContain('=> number');
        const forced = await run(true);
        expect(forced).toMatchObject({ app: true, peer: true, inputs: true });
        expect(changed.edges).toEqual(forced.edges);
        expect(changed.files).toEqual(forced.files);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reopens Vue compiler observations only for the current staged reference closure', async () => {
      const { fixture, config } = await createProducerWorkspace();
      try {
        const declaration = fixture.path('app/src/ambient.d.ts');
        const original = 'export interface Exposed { value: string }';
        await writeFile(declaration, original);
        await utimes(declaration, 1_700_000_000, 1_700_000_000);
        const run = createResidentProducer(config);
        const first = await run();
        expect(first.work).toContain('vue-declaration-candidate-process');
        const hot = await run();
        expect(hot.work).not.toContain('vue-declaration-candidate-process');
        expect(hot.edges).toEqual(first.edges);
        expect(hot.outputs).toEqual(first.outputs);

        // The staged configs still match. The old worker read different bytes.
        const stamp = await stat(declaration);
        await writeFile(declaration, original.replace('string', 'number'));
        await utimes(declaration, stamp.atime, stamp.mtime);
        const edited = await run();
        expect(edited.work).toContain('vue-declaration-candidate-process');
        expect((await run()).work).not.toContain(
          'vue-declaration-candidate-process',
        );

        const extra = fixture.path('lib/src/extra.ts');
        await writeFile(extra, 'export const extra = 1;');
        const changed = await run();
        expect(changed.work).toContain('vue-declaration-candidate-process');
        expect(changed.outputs?.some((item) => item.sourceFile === extra)).toBe(
          true,
        );
        const forced = await run(true);
        expect(forced.work).toContain('vue-declaration-candidate-process');
        expect(changed.edges).toEqual(forced.edges);
        expect(changed.outputs).toEqual(forced.outputs);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reuses Vue declaration candidate history across profile toggle and propagates request aborts', async () => {
      const { fixture, config } = await createProducerWorkspace();
      try {
        const payload = observeConfig(config.configPath);
        const cache = new ResidentAnalysis(() => {});
        const run = (options: {
          profile: boolean;
          force?: boolean;
          signal?: AbortSignal;
        }) =>
          cache.run(async () => {
            const preflight = new LiminaPreflightManager({
              config: receiveConfig(payload),
              analysisCache: true,
              forceAnalysisCache: options.force === true,
            });
            const observer = options.profile
              ? new AnalysisObserver('check', performance.now())
              : undefined;
            const execute = () =>
              observer === undefined
                ? preflight.ensureProducerBuildPlan()
                : runWithProfile(observer, () =>
                    preflight.ensureProducerBuildPlan(),
                  );
            try {
              const graph = await (options.signal === undefined
                ? execute()
                : withRequestSignal(options.signal, execute));
              observer?.stop(true);
              return {
                edges: graph.dependencyEdges,
                outputs: graph.declarationOutputs,
                work: observer?.snapshot().work.map((entry) => entry.op) ?? [],
              };
            } finally {
              preflight.dispose();
            }
          });

        const unprofiled = await run({ profile: false });
        const profiled = await run({ profile: true });
        expect(profiled.work).not.toContain(
          'vue-declaration-candidate-process',
        );
        expect(profiled.edges).toEqual(unprofiled.edges);
        expect(profiled.outputs).toEqual(unprofiled.outputs);

        const controller = new AbortController();
        const reason = new Error('preempted-for-test');
        controller.abort(reason);
        const abortedObserver = new AnalysisObserver(
          'check',
          performance.now(),
        );
        await expect(
          cache.run(async () => {
            const preflight = new LiminaPreflightManager({
              config: receiveConfig(payload),
              analysisCache: true,
              forceAnalysisCache: true,
            });
            try {
              return await withRequestSignal(controller.signal, () =>
                runWithProfile(abortedObserver, () =>
                  preflight.ensureProducerBuildPlan(),
                ),
              );
            } finally {
              preflight.dispose();
            }
          }),
        ).rejects.toBe(reason);
        abortedObserver.stop(false);
        expect(
          abortedObserver.snapshot().work.map((entry) => entry.op),
        ).not.toContain('vue-declaration-candidate-process');
      } finally {
        await fixture.cleanup();
      }
    });

    it('reuses workspace discovery, locked framework facts, and single-pass Svelte projection while preserving I09 seal isolation', async () => {
      const { fixture, config } = await createSvelteProducerWorkspace();
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: false,
      });
      const observer = new AnalysisObserver('check', performance.now());
      try {
        const { producerPlan, completeGraph } = await runWithProfile(
          observer,
          async () => {
            const built = await ensureBuilt({
              config,
              preflight,
              cwd: fixture.root,
              runner: createDefaultRunner({ stdio: 'ignore' }),
            });
            expect(built.result.passed).toBe(true);
            if (!built.hasValidReceipt)
              throw new Error('Expected a valid producer receipt.');
            expect(
              sourceCompletenessSeal(built.receipt.plan.dependencyAnalysis!),
            ).toBeDefined();

            await preflight.prepareConsumerPhase(built.receipt);
            // I09: retiring the producer provider generation revokes its seal immediately.
            expect(
              sourceCompletenessSeal(built.receipt.plan.dependencyAnalysis!),
            ).toBeUndefined();

            const materialized =
              await preflight.ensureGeneratedArtifactsMaterialized();
            const isGraphCheckPassed = await isRunGraphCheckImpl(config, {
              preflight,
            });
            expect(isGraphCheckPassed).toBe(true);
            return {
              producerPlan: built.receipt.plan,
              completeGraph: materialized.graph,
            };
          },
        );
        observer.stop(true);

        expect(producerPlan.purpose).toBe('producer-build');
        expect(completeGraph.purpose).toBe('complete');
        expect(
          sourceCompletenessSeal(completeGraph.dependencyAnalysis!),
        ).toBeDefined();

        const target = createFrameworkCheckerTargets({
          generatedGraph: completeGraph,
          workspaceRootDir: fixture.root,
        }).find(
          (candidate) =>
            candidate.sourceConfigPath === fixture.path('app/tsconfig.json'),
        )!;
        const admission = new ExecutionAdmission(preflight, completeGraph, [
          target,
        ]);
        const outcome = await admission.withAuthorizedTarget(
          target,
          'launch',
          async (permit) => {
            await admission.assertPermit(permit, target, 'launch');
            return true;
          },
        );
        expect(outcome).toMatchObject({ state: 'executed', value: true });

        const profile = observer.snapshot();
        const work = profile.work;
        const local = work.filter((entry) =>
          entry.op.startsWith('svelte.consumer.'),
        );
        expect(local.map((entry) => entry.op)).toEqual(
          expect.arrayContaining([
            'svelte.consumer.mirrors',
            'svelte.consumer.validate',
            'svelte.consumer.local-handoff',
          ]),
        );
        expect(local.every((entry) => entry.end === 'performed')).toBe(true);
        expect(
          local.some((entry) => entry.op === 'svelte.consumer.hydrate'),
        ).toBe(false);
        expect(
          profile.metrics.some((row) => row.key.startsWith('daemon.consumer.')),
        ).toBe(false);
        const materializations = work.filter(
          (entry) => entry.op === 'graph.materialize',
        );
        expect(materializations).toHaveLength(2);
        const completeMaterialization = materializations[1]!;
        const completeStart = completeMaterialization.time?.[0] ?? 0;
        const completeEnd = completeMaterialization.time?.[1] ?? 0;
        // Tier 2A: complete materialization reused producer validated workspace without redoing island discovery.
        expect(
          work.filter(
            (entry) =>
              entry.op === 'workspace-island-discovery' &&
              entry.time !== undefined &&
              entry.time[0] >= completeStart &&
              entry.time[1] <= completeEnd,
          ),
        ).toHaveLength(0);
        // Tier 2B: complete core.analyze did not rerun Svelte component preparation.
        const coreAnalyses = work.filter(
          (entry) => entry.op === 'core.analyze',
        );
        expect(coreAnalyses).toHaveLength(2);
        const completeCore = coreAnalyses[1]!;
        const completeCoreStart = completeCore.time?.[0] ?? 0;
        const completeCoreEnd = completeCore.time?.[1] ?? 0;
        expectFrameworkHandoff(
          profile,
          [observer.project(fixture.path('app/tsconfig.json'))],
          completeCoreStart,
          completeCoreEnd,
        );
        expect(
          work.filter(
            (entry) =>
              entry.op === 'svelte-component-preparation' &&
              entry.time !== undefined &&
              entry.time[0] >= completeCoreStart &&
              entry.time[1] <= completeCoreEnd,
          ),
        ).toHaveLength(0);
        // Tier 3: Svelte Pass 1 seeded sourceCheckRoot so Pass 2 did not rerun.
        expect(
          work.filter(
            (entry) => entry.op === 'framework-execution-input-program-create',
          ),
        ).toHaveLength(1);
        // Priority 1 Target 2: graph:check reuses complete's coverage-bounded Svelte context
        // without creating a duplicate native program for the Svelte check config.
        const contextById = new Map(
          profile.contexts.map((context) => [context.id, context]),
        );
        const appCheckProjectId = observer.project(
          fixture.path('app/.limina/check/tsconfig.check.json'),
        );
        const svelteCheckPrograms = work.filter((entry) => {
          if (entry.op !== 'native-program-create') return false;
          const projectId =
            entry.scope[0] === 'project'
              ? entry.scope[1]
              : entry.scope[0] === 'context'
                ? contextById.get(entry.scope[1])?.project
                : undefined;
          return projectId === appCheckProjectId;
        });
        expect(svelteCheckPrograms).toHaveLength(1);
        expect(
          svelteCheckPrograms.filter(
            (entry) => entry.time !== undefined && entry.time[0] >= completeEnd,
          ),
        ).toEqual([]);

        // I09: disposing the manager revokes the complete generation's seal too.
        preflight.dispose();
        expect(
          sourceCompletenessSeal(completeGraph.dependencyAnalysis!),
        ).toBeUndefined();
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    });

    it('rejects handoff reuse when a new consumer source file joins a Svelte include glob between build and consumer handoff', async () => {
      const { fixture, config } = await createSvelteProducerWorkspace();
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: false,
      });
      try {
        const built = await ensureBuilt({
          config,
          preflight,
          cwd: fixture.root,
          runner: createDefaultRunner({ stdio: 'ignore' }),
        });
        expect(built.result.passed).toBe(true);
        if (!built.hasValidReceipt)
          throw new Error('Expected a valid producer receipt.');

        // New root matching app/tsconfig.json include glob (absent from receipt.inputs).
        await writeFile(
          fixture.path('app/src/Extra.svelte'),
          '<p>Extra</p>\n',
          'utf8',
        );
        await preflight.prepareConsumerPhase(built.receipt);
        await expect(preflight.ensureGeneratedGraph()).rejects.toThrow(
          /frozen checker ownership or semantic authority/u,
        );
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    });

    it('continues the analysis cache epoch cleanly across unchanged handoff and publishes a complete restorable snapshot', async () => {
      const { fixture } = await createSvelteProducerWorkspace();
      const moduleUrl = (relativePath: string) =>
        new URL(`../${relativePath}.ts`, import.meta.url).href;
      const runnerPath = fixture.path('handoff-cache-runner.mjs');
      await writeFile(
        runnerPath,
        [
          `import { loadConfig } from ${JSON.stringify(moduleUrl('config/loader'))};`,
          `import { LiminaPreflightManager } from ${JSON.stringify(moduleUrl('preflight/manager'))};`,
          `import { ensureBuilt } from ${JSON.stringify(moduleUrl('typecheck/checker/build-runner'))};`,
          `import { createDefaultRunner } from ${JSON.stringify(moduleUrl('typecheck/targets'))};`,
          `const config = await loadConfig({ configPath: ${JSON.stringify(fixture.path('limina.config.json'))} });`,
          `const first = new LiminaPreflightManager({ config, analysisCache: true });`,
          `const events = [];`,
          `const second = new LiminaPreflightManager({ config, analysisCache: true, metrics: { record: (event) => events.push(event) } });`,
          `try {`,
          `  const built = await ensureBuilt({ config, preflight: first, cwd: ${JSON.stringify(fixture.root)}, runner: createDefaultRunner({ stdio: 'ignore' }) });`,
          `  if (!built.result.passed || !built.hasValidReceipt) throw new Error('Expected valid producer build.');`,
          `  await first.prepareConsumerPhase(built.receipt);`,
          `  await first.ensureGeneratedArtifactsMaterialized();`,
          `  await first.publishAnalysisCache();`,
          `  const warm = await ensureBuilt({ config, preflight: second, cwd: ${JSON.stringify(fixture.root)}, runner: createDefaultRunner({ stdio: 'ignore' }) });`,
          `  if (!warm.result.passed || !warm.hasValidReceipt) throw new Error('Expected valid warm producer build.');`,
          `  await second.prepareConsumerPhase(warm.receipt);`,
          `  const { graph } = await second.ensureGeneratedArtifactsMaterialized();`,
          `  await second.publishAnalysisCache();`,
          `  const restoredContexts = events.filter((event) => event.name === 'analysis-cache' && event.kind === 'restoredContexts').reduce((sum, event) => sum + (event.count ?? 0), 0);`,
          `  console.log(JSON.stringify({ purpose: graph.purpose, restoredContexts }));`,
          `} finally { second.dispose(); first.dispose(); }`,
        ].join('\n'),
        'utf8',
      );
      try {
        const output = execFileSync(
          process.execPath,
          ['--import', pathToFileURL(require.resolve('tsx')).href, runnerPath],
          { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
        );
        const result = JSON.parse(output.trim().split('\n').at(-1)!) as {
          purpose: string;
          restoredContexts: number;
        };
        expect(result.purpose).toBe('complete');
        expect(result.restoredContexts).toBeGreaterThan(0);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reuses Vue declaration candidate proofs across unchanged warm handoff without spawning duplicate candidate workers', async () => {
      const { fixture, config } = await createProducerWorkspace();
      const seed = new LiminaPreflightManager({
        config,
        analysisCache: true,
      });
      const warm = new LiminaPreflightManager({
        config,
        analysisCache: true,
      });
      const observer = new AnalysisObserver('check', performance.now());
      try {
        const seeded = await ensureBuilt({
          config,
          preflight: seed,
          cwd: fixture.root,
          runner: createDefaultRunner({ stdio: 'ignore' }),
        });
        expect(seeded.result.passed).toBe(true);
        if (!seeded.hasValidReceipt)
          throw new Error('Expected a valid producer receipt on seed.');
        await seed.prepareConsumerPhase(seeded.receipt);
        await seed.ensureGeneratedArtifactsMaterialized();
        await seed.publishAnalysisCache();

        const completeGraph = await runWithProfile(observer, async () => {
          const built = await ensureBuilt({
            config,
            preflight: warm,
            cwd: fixture.root,
            runner: createDefaultRunner({ stdio: 'ignore' }),
          });
          expect(built.result.passed).toBe(true);
          if (!built.hasValidReceipt)
            throw new Error('Expected a valid producer receipt on warm.');
          await warm.prepareConsumerPhase(built.receipt);
          return (await warm.ensureGeneratedArtifactsMaterialized()).graph;
        });
        observer.stop(true);
        expect(
          completeGraph.dependencyAnalysis?.declarationValidation?.state,
        ).toBe('admitted');

        const profile = observer.snapshot();
        const validations = profile.work.filter(
          (entry) => entry.op === 'graph.validate.declaration-contexts',
        );
        expect(validations).toHaveLength(2);
        const completeValidation = validations[1]!;
        const start = completeValidation.time?.[0] ?? 0;
        const end = completeValidation.time?.[1] ?? 0;
        // Tier 1: zero duplicate vue-declaration-candidate-process spawns in complete.
        expect(
          profile.work.filter(
            (entry) =>
              entry.op === 'vue-declaration-candidate-process' &&
              entry.time !== undefined &&
              entry.time[0] >= start &&
              entry.time[1] <= end,
          ),
        ).toHaveLength(0);
        // Tier 2B: zero duplicate vue-context-restore calls in complete core.analyze.
        const coreAnalyses = profile.work.filter(
          (entry) => entry.op === 'core.analyze',
        );
        expect(coreAnalyses).toHaveLength(2);
        const completeCore = coreAnalyses[1]!;
        const coreStart = completeCore.time?.[0] ?? 0;
        const coreEnd = completeCore.time?.[1] ?? 0;
        expectFrameworkHandoff(
          profile,
          [
            observer.project(fixture.path('app/tsconfig.json')),
            observer.project(fixture.path('lib/tsconfig.json')),
          ],
          coreStart,
          coreEnd,
        );
        expect(
          profile.work.filter(
            (entry) =>
              entry.op === 'vue-context-restore' &&
              entry.time !== undefined &&
              entry.time[0] >= coreStart &&
              entry.time[1] <= coreEnd,
          ),
        ).toHaveLength(0);
      } finally {
        warm.dispose();
        seed.dispose();
        await fixture.cleanup();
      }
    });
  },
);
