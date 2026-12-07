import { workflowMode } from '#utils/workflow-mode';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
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
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const require = createRequire(import.meta.url);

async function linkPackages(
  root: string,
  entries: readonly (readonly [string, string])[],
) {
  const targetDirectory = path.join(root, 'node_modules');
  await mkdir(targetDirectory, { recursive: true });
  for (const [name, installed] of entries) {
    await symlink(
      path.dirname(require.resolve(`${installed}/package.json`)),
      path.join(targetDirectory, name),
      'junction',
    );
  }
}

async function createSvelteProducerWorkspace() {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'handoff-workspace',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - shared\n  - app\n',
    'limina.config.json': JSON.stringify({
      scope: {
        checkers: {
          tsc: { include: ['shared/tsconfig.json'] },
          'svelte-check': { include: ['app/tsconfig.json'] },
        },
      },
    }),
    'shared/package.json': JSON.stringify({
      name: '@fixture/shared',
      private: true,
      type: 'module',
      exports: './src/index.ts',
    }),
    'shared/src/index.ts': 'export const greet = (name: string) => name;\n',
    'shared/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022'],
        strict: true,
        types: [],
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
    }),
    'app/package.json': JSON.stringify({
      name: '@fixture/app',
      private: true,
      type: 'module',
      dependencies: { '@fixture/shared': 'workspace:*' },
      devDependencies: { svelte: '4.0.0', 'svelte-check': '4.0.0' },
    }),
    'app/src/App.svelte':
      '<script lang="ts">import { greet } from "@fixture/shared"; export const msg = greet("hi");</script><p>{msg}</p>\n',
    'app/src/helper.ts': 'export { greet } from "@fixture/shared";\n',
    'app/tsconfig.json': JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022', 'DOM'],
        strict: true,
        types: [],
        rootDir: '.',
      },
      include: ['src/**/*.ts', 'src/**/*.svelte'],
    }),
  });
  await linkPackages(fixture.path('app'), [
    ['typescript', 'typescript'],
    ['svelte', 'svelte-v4-min'],
    ['svelte-check', 'svelte-check-v4-min'],
    ['svelte2tsx', 'svelte2tsx'],
  ]);
  await mkdir(fixture.path('app', 'node_modules', '@fixture'), {
    recursive: true,
  });
  await symlink(
    fixture.path('shared'),
    fixture.path('app', 'node_modules', '@fixture', 'shared'),
    'junction',
  );
  const config = await loadConfig({
    configPath: fixture.path('limina.config.json'),
  });
  return { fixture, config };
}

async function createVueProducerWorkspace() {
  const fixture = await createSemanticRepairFixture({
    'package.json': JSON.stringify({
      name: 'vue-handoff-workspace',
      private: true,
      type: 'module',
    }),
    'pnpm-workspace.yaml': 'packages:\n  - lib\n  - app\n',
    'limina.config.json': JSON.stringify({
      scope: {
        checkers: {
          'vue-tsc': { include: ['lib/tsconfig.json', 'app/tsconfig.json'] },
        },
      },
    }),
    'lib/package.json': JSON.stringify({
      name: '@fixture/vue-lib',
      private: true,
      type: 'module',
      exports: './src/index.ts',
    }),
    'lib/src/Comp.vue':
      '<script setup lang="ts">export interface Props { label: string }</script><template><span /></template>\n',
    'lib/src/index.ts': 'export { default as Comp } from "./Comp.vue";\n',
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

describe.runIf(workflowMode() === 'active')(
  'producer-to-complete incremental handoff reuse',
  () => {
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
    }, 60_000);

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
    }, 60_000);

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
    }, 60_000);

    it('reuses Vue declaration candidate proofs across unchanged warm handoff without spawning duplicate candidate workers', async () => {
      const { fixture, config } = await createVueProducerWorkspace();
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
    }, 90_000);
  },
);
