import { receiveConfig } from '#config/transfer';
import { compareCodeUnits } from '#utils/collections';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { workflowMode } from '#utils/workflow-mode';
import { execFileSync } from 'node:child_process';
import { stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { LiminaPreflightManager } from '../preflight';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import { tsConfig } from './helpers/generated-graph-fixture';
import { linkPackages } from './helpers/producer-workspace';
import {
  createSemanticRepairFixture,
  linkSemanticWorkspacePackages,
} from './helpers/semantic-repair';

const app = 'packages/app/tsconfig.json';
const library = 'packages/lib/tsconfig.json';
const source = 'packages/app/src/index.ts';
const withImport =
  'import { value } from "@example/lib"; export const answer: number = value;\n';

function projectConfig(
  options?: Record<string, unknown>,
  include = ['src/**/*.ts', 'src/**/*.vue'],
) {
  return tsConfig(include, {
    composite: true,
    declaration: true,
    emitDeclarationOnly: true,
    rootDir: 'src',
    outDir: 'dist',
    ...options,
  });
}

function createWorkspace(checker: 'tsc' | 'vue-tsc') {
  const config = projectConfig();
  return createSemanticRepairFixture({
    'package.json': '{"name":"scheduling","private":true}',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'limina.config.json': JSON.stringify({
      regions: { checkers: { [checker]: { include: [app, library] } } },
    }),
    [library]: config,
    'packages/lib/package.json': JSON.stringify({
      name: '@example/lib',
      exports: './src/index.ts',
    }),
    'packages/lib/src/index.ts': 'export const value = 1;\n',
    ...(checker === 'vue-tsc' && {
      'packages/lib/src/Widget.vue':
        '<script setup lang="ts">defineProps<{ name: string }>()</script><template>{{ name }}</template>\n',
    }),
    [app]: config,
    'packages/app/package.json': JSON.stringify({
      name: '@example/app',
      dependencies: { '@example/lib': 'workspace:*' },
    }),
    [source]: 'export const answer: number = 1;\n'.padEnd(withImport.length),
  });
}

function createSession(fixture: Awaited<ReturnType<typeof createWorkspace>>) {
  // Vitest's custom loader prevents reuse. Observe the config in the CLI loader.
  const payload = execFileSync(process.execPath, [
    '--import',
    pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
    '--input-type=module',
    '--eval',
    `import { loadConfig } from ${JSON.stringify(new URL('../config/loader.ts', import.meta.url).href)};
     import { prepareDaemonConfigTransfer } from ${JSON.stringify(new URL('../preflight/config-observation.ts', import.meta.url).href)};
     process.stdout.write(prepareDaemonConfigTransfer(await loadConfig({configPath:process.argv[1]})).payload);`,
    fixture.path('limina.config.json'),
  ]);
  // No watcher hints. Every request must qualify its inputs from current evidence.
  const resident = new ResidentAnalysis(() => {});
  return (mode: 'publish' | 'warm' | 'force' | 'disabled') =>
    resident.run(async () => {
      const config = receiveConfig(payload);
      const preflight = new LiminaPreflightManager({
        config,
        analysisCache: mode !== 'disabled',
        forceAnalysisCache: mode === 'force',
      });
      const observer = new AnalysisObserver('check', performance.now());
      observer.setRoot(fixture.root);
      try {
        const graph = await runWithProfile(observer, () =>
          preflight.ensureProducerBuildPlan(),
        );
        observer.stop(true);
        const { work, metrics, projects } = observer.snapshot();
        const paths = new Map(projects.map(({ id, path }) => [id, path]));
        const sequence = work
          .filter((entry) => entry.op === 'locked-project-dependencies')
          .map((entry) => paths.get(entry.scope[1]!)!);
        const scheduled = sequence.toSorted(compareCodeUnits);
        const prepared = metrics
          .filter((entry) => entry.key === 'graph.locked-projects.prepared')
          .map((entry) => paths.get(entry.scope[1]!)!)
          .sort(compareCodeUnits);
        const reused = Object.fromEntries(
          metrics
            .filter((entry) => entry.key === 'daemon.locked-projects.reused')
            .map((entry) => [paths.get(entry.scope[1]!), entry.value]),
        );

        let declaration: string | undefined;
        if (mode === 'publish') {
          const built = await ensureBuilt({
            config,
            preflight,
            cwd: fixture.root,
            runner: createDefaultRunner({ stdio: 'ignore' }),
          });
          if (!built.hasValidReceipt) throw new Error('Missing build receipt');
          declaration = built.receipt.declarations.find(
            (output) => output.sourceFile === fixture.path(source),
          )?.content;
          await preflight.prepareConsumerPhase(built.receipt);
          await preflight.ensureGeneratedArtifactsMaterialized();
          await preflight.publishAnalysisCache();
        }
        return {
          reordered: metrics.some(
            (entry) => entry.key === 'graph.locked-projects.reordered',
          ),
          reindexed: metrics.some(
            (entry) => entry.key === 'graph.locked-projects.reindexed',
          ),
          scheduled,
          sequence,
          prepared,
          reused,
          declaration,
          coverage: graph.sourceConfigCoverage?.inputVersion,
          reference: graph.ownershipPlan.promotionInputs?.find(
            ({ fact }) => fact.consumerConfigPath === fixture.path(app),
          ),
          plan: {
            edges: graph.dependencyEdges,
            owners: graph.ownershipPlan.typeConfigs,
            outputs: graph.declarationOutputs,
            // The completed build adds receipts and manifests to the managed namespace.
            configs: new Map(
              [...graph.generatedFiles].filter(([path]) =>
                path.includes('/tsconfig/'),
              ),
            ),
          },
        };
      } finally {
        preflight.dispose();
      }
    });
}

describe.runIf(workflowMode() === 'active')(
  'resident producer scheduling',
  () => {
    it('rebinds Native references only while both the resolved file and its owner stay current', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkSemanticWorkspacePackages(fixture.root, ['lib']);
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        await writeFile(fixture.path(source), withImport);
        await writeFile(
          fixture.path(app),
          projectConfig({
            paths: {
              '@example/lib': ['../lib/src/first.ts', '../lib/src/index.ts'],
            },
          }),
        );
        const run = createSession(fixture);
        const seed = await run('publish');
        const target = fixture.path('packages/lib/src/index.ts');
        expect(seed.plan.edges).toMatchObject([{ resolvedFilePath: target }]);
        const original = seed.reference!.fact.nativeEvidence!.origin.context;
        let previousCoverage = seed.coverage;
        const added = fixture.path('packages/lib/src/added.ts');
        for (const edit of ['add', 'options', 'remove']) {
          if (edit === 'add') await writeFile(added, 'export const n = 1;');
          else if (edit === 'options')
            await writeFile(
              fixture.path(library),
              projectConfig({ noUnusedLocals: true }),
            );
          else await unlink(added);
          const result = await run('publish');
          expect(result.prepared, edit).toEqual([library]);
          expect(result.scheduled, edit).toEqual([library]);
          expect(result.reused, edit).toEqual({ [app]: 1 });
          expect(result.reordered, edit).toBe(false);
          expect(result.reindexed, edit).toBe(edit !== 'options');
          expect(result.plan.edges, edit).toEqual(seed.plan.edges);
          const evidence = result.reference?.fact.nativeEvidence;
          expect(result.coverage, edit).toBeDefined();
          expect(result.coverage, edit).not.toBe(previousCoverage);
          previousCoverage = result.coverage;
          expect(evidence?.origin.context.collectionId, edit).toBe(
            original.collectionId,
          );
          expect(evidence?.origin.context.epoch, edit).toBe(result.coverage);
          expect(result.reference?.key, edit).toMatchObject({
            contextId: evidence?.origin.context.id,
            requestId: evidence?.requestId,
          });
          expect((await run('warm')).prepared, edit).toEqual([]);
        }
        const preferred = fixture.path('packages/lib/src/first.ts');
        await writeFile(preferred, 'export const value = 2;');
        const changed = await run('publish');
        expect(changed.prepared).toEqual([app, library]);
        expect(changed.plan.edges).toMatchObject([
          { resolvedFilePath: preferred },
        ]);
        expect(changed.plan).toEqual((await run('disabled')).plan);
        expect((await run('warm')).prepared).toEqual([]);
        await writeFile(
          fixture.path(library),
          projectConfig({ noUnusedLocals: true }, ['src/index.ts']),
        );
        for (const mode of ['warm', 'force'] as const)
          await expect(run(mode)).rejects.toThrow(
            /Unproved necessary compilation relation/u,
          );
      } finally {
        await fixture.cleanup();
      }
    });

    it.each(['tsc', 'vue-tsc'] as const)(
      '%s schedules only the importer when a missed edit preserves the declaration and timestamp',
      async (checker) => {
        const fixture = await createWorkspace(checker);
        try {
          await linkSemanticWorkspacePackages(fixture.root, ['lib']);
          await linkPackages(fixture.root, [
            ['typescript', 'typescript'],
            ['vue-tsc', 'vue-tsc'],
            ['vue', 'vue'],
          ]);
          const run = createSession(fixture);
          const file = fixture.path(source);
          await utimes(file, 1_700_000_000, 1_700_000_000);
          const initial = await stat(file);
          const seed = await run('publish');
          expect(seed.plan.edges).toEqual([]);
          expect(seed.plan.configs.size).toBeGreaterThan(0);
          expect(seed.plan.owners.get(fixture.path(library))?.finalOwner).toBe(
            checker,
          );
          expect(seed.declaration).toContain('answer: number');
          expect(seed.scheduled).toEqual([app, library]);
          expect(seed.prepared).toEqual([app, library]);
          const warm = await run('warm');
          expect(warm.plan).toEqual(seed.plan);
          expect(warm.scheduled).toEqual([]);
          expect(warm.prepared).toEqual([]);
          expect(warm.reused).toEqual({ [app]: 1, [library]: 1 });

          await writeFile(file, withImport);
          await utimes(file, initial.atime, initial.mtime);
          expect(await stat(file)).toMatchObject({
            size: initial.size,
            mtimeMs: initial.mtimeMs,
          });
          const changed = await run('publish');
          expect(changed).toMatchObject({ reordered: true, reindexed: true });
          expect(changed.scheduled).toEqual([app]);
          expect(changed.prepared).toEqual([app]);
          expect(changed.reused).toEqual({ [library]: 1 });
          expect(changed.declaration).toBe(seed.declaration);
          expect(changed.plan.edges).toMatchObject([
            {
              fromConfigPath: fixture.path(app),
              toConfigPath: fixture.path(library),
            },
          ]);
          const repeated = await run('warm');
          expect(repeated.scheduled).toEqual([]);
          expect(repeated.prepared).toEqual([]);
          expect(repeated.reused).toEqual(warm.reused);
          expect(repeated.plan).toEqual(changed.plan);
          const provider = fixture.path('packages/lib/src/index.ts');
          await writeFile(provider, 'export const value = 2;\n');
          await writeFile(file, withImport.replace('= value;', '= value + 1;'));
          const pair = await run('warm');
          expect(pair).toMatchObject({ reordered: false, reindexed: false });
          expect(pair.sequence).toEqual([library, app]);
          expect(pair.plan.edges).toEqual(changed.plan.edges);
          for (const mode of ['disabled', 'force'] as const) {
            const cold = await run(mode);
            expect(cold.scheduled, mode).toEqual([app, library]);
            expect(cold.prepared, mode).toEqual([app, library]);
            expect(cold.reused, mode).toEqual({});
            expect(cold.plan, mode).toEqual(pair.plan);
          }
        } finally {
          await fixture.cleanup();
        }
      },
    );
  },
);
