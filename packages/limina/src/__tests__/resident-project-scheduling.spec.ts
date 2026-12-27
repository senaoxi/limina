import { receiveConfig } from '#config/transfer';
import { compareCodeUnits } from '#utils/collections';
import { ResidentAnalysis } from '#utils/resident-analysis';
import { workflowMode } from '#utils/workflow-mode';
import { execFileSync } from 'node:child_process';
import { mkdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import {
  ProjectBatch,
  type ProjectVersion,
} from '../core/analysis-cache/project-batch';
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import { LiminaPreflightManager } from '../preflight';
import { ensureBuilt } from '../typecheck/checker/build-runner';
import { createDefaultRunner } from '../typecheck/targets';
import { solutionConfig } from './helpers/fixture-config';
import { createFixtureToolchain } from './helpers/fixture-toolchain';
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

function numericProjectConfig(
  options?: Record<string, unknown>,
  include?: string[],
) {
  // Only the native scheduling fixtures use local inputs and primitive types.
  // Framework projects retain their full default libraries.
  return projectConfig({ lib: ['ES5'], ...options }, include);
}

function createWorkspace(checker: 'tsc' | 'vue-tsc') {
  const config = checker === 'tsc' ? numericProjectConfig() : projectConfig();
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
  return (
    mode: 'publish' | 'warm' | 'force' | 'disabled',
    batch?: ProjectBatch,
  ) =>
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
        const prepare = () =>
          runWithProfile(observer, () => preflight.ensureProducerBuildPlan());
        const graph = await (batch ? batch.run(prepare) : prepare());
        const cache = preflight.getAnalysisCache()?.cache;
        const version = batch?.finish(cache, graph);
        const requests =
          version &&
          cache &&
          new Map(
            version.projects.keys().map((config) => {
              const entries = Object.values(
                cache.currentScopeRecords(config).queries,
              ).map(({ file, request, result, targetOwners }) => ({
                file,
                request,
                result,
                targetOwners,
              }));
              return [
                config,
                entries.sort((a, b) =>
                  compareCodeUnits(JSON.stringify(a), JSON.stringify(b)),
                ),
              ];
            }),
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

        const dependencies = graph.ownershipPlan.dependencyFacts.map(
          ({ consumerConfigPath, physicalTargetPath }) => ({
            consumerConfigPath,
            physicalTargetPath,
          }),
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
          resolutions: metrics
            .filter(({ key }) => key === 'native.module-resolution.calls')
            .reduce((count, metric) => count + metric.value, 0),
          version,
          requests,
          sequence,
          prepared,
          reused,
          declaration,
          dependencies,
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
    it('keeps shared lookup paths until the last importer changes and uses old paths on deletion', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const run = createSession(fixture);
        const first = fixture.path(source);
        const second = fixture.path('packages/app/src/other.ts');
        const target = fixture.path('packages/app/src/dep.ts');
        const config = fixture.path(app);
        const key = nativeCompilerPathPolicy().key;
        const imported = 'export { value } from "./dep";\n';
        const empty = 'export const v = 1;\n';
        await writeFile(target, 'export const value = 1;\n');
        await writeFile(first, imported);
        await writeFile(second, imported);
        // This lookup remains current through both changes of the "./dep" target.
        await writeFile(fixture.path('packages/app/src/stable.ts'), empty);
        await writeFile(
          fixture.path('packages/app/src/independent.ts'),
          'export { v } from "./stable";\n',
        );
        let current: ProjectVersion | undefined;
        const update = async (files: string[], isContentOnly = true) => {
          const batch = new ProjectBatch(current, {
            files,
            contentOnly: isContentOnly,
            overflow: false,
          });
          const result = await run('publish', batch);
          current = result.version!;
          return { project: current.projects.get(config)!, batch, result };
        };
        const seed = await update([], false);
        expect(seed.project.paths.has(key(target))).toBe(true);
        expect(seed.project.complete).toBe(true);
        await writeFile(first, empty);
        const once = await update([first]);
        expect(once.batch.summary().lookups).toBe(0);
        expect(once.project.paths.has(key(target))).toBe(true);
        expect(once.result.scheduled).toEqual([app]);
        expect(once.batch.summary().incremental).toBe(1);
        await writeFile(second, empty);
        const twice = await update([second]);
        expect(twice.project.paths.has(key(target))).toBe(false);
        expect(seed.project.paths.has(key(target))).toBe(true);
        await writeFile(first, imported);
        await update([first]);
        const fallback = fixture.path('packages/app/src/dep/index.ts');
        await mkdir(path.dirname(fallback));
        await writeFile(fallback, 'export const value = 2;\n');
        await unlink(target);
        const removed = await update([target, fallback], false);
        expect(removed.batch.summary()).toMatchObject({ full: 1, reused: 1 });
        expect(removed.result.resolutions).toBe(1);
        expect(removed.project.paths.has(key(fallback))).toBe(true);
        expect(removed.project.paths.has(key(target))).toBe(true);
        expect(removed.result.plan).toEqual((await run('disabled')).plan);
        await writeFile(target, 'export const value = 3;\n');
        const restored = await update([target], false);
        expect(restored.batch.summary().full).toBe(1);
        expect(restored.result.resolutions).toBe(1);
        expect(restored.project.paths.has(key(fallback))).toBe(false);
        expect(restored.result.plan).toEqual((await run('disabled')).plan);
      } finally {
        await fixture.cleanup();
      }
    });
    it.each([
      ['vue-tsc', 'vue', { vue: 'vue', 'vue-tsc': 'vue-tsc' }],
      [
        'astro',
        'astro',
        { astro: 'astro', '@astrojs/check': '@astrojs/check' },
      ],
      [
        'svelte-check',
        'svelte',
        {
          svelte: 'svelte-v4-min',
          'svelte-check': 'svelte-check-v4-min',
          svelte2tsx: 'svelte2tsx',
        },
      ],
    ] as const)(
      '%s replaces virtual imports and cross-project edges on a content-only save',
      async (checker, extension, dependencies) => {
        const component = `src/Widget.${extension}`;
        const peer = `src/Peer.${extension}`;
        const render = (specifier: string) => {
          const code = `import { value } from "${specifier}";`;
          const markup = '<p>{value}</p>';
          if (extension === 'astro') return `---\n${code}\n---\n${markup}`;
          return extension === 'vue'
            ? `<script setup lang="ts">${code}</script><template>{{ value }}</template>`
            : `<script lang="ts">${code}</script>${markup}`;
        };
        const packages = { typescript: 'typescript', ...dependencies };
        const devDependencies = Object.fromEntries(
          Object.keys(packages).map((name) => [name, '*']),
        );
        const fixture = await createSemanticRepairFixture({
          'package.json': JSON.stringify({
            name: 'framework',
            private: true,
            type: 'module',
            packageManager: 'npm@11.6.1',
            devDependencies,
          }),
          'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}',
          'limina.config.json': JSON.stringify({
            regions: {
              checkers: {
                ...(checker === 'vue-tsc'
                  ? {
                      [checker]: {
                        include: ['tsconfig.json', 'shared/tsconfig.json'],
                      },
                    }
                  : {
                      [checker]: { include: ['tsconfig.json'] },
                      tsc: { include: ['shared/tsconfig.json'] },
                    }),
              },
            },
          }),
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              noLib: extension === 'astro' || undefined,
              skipLibCheck: true,
              types: [],
            },
            include: ['src/**/*', `src/**/*.${extension}`],
          }),
          'shared/tsconfig.json': projectConfig(
            { module: 'ESNext', moduleResolution: 'Bundler' },
            ['src/**/*.ts'],
          ),
          'src/local.ts': 'export const value = 1;',
          'shared/src/remote.ts': 'export const value = 2;',
          [component]: render('./local.js'),
          [peer]: render('./peer-target.js'),
          'src/peer-target.ts': 'export const value = 3;',
        });
        try {
          const toolchain = createFixtureToolchain(
            createRequire(import.meta.url),
          );
          for (const [packageName, installedName] of Object.entries(packages)) {
            await toolchain.linkInstalledPackage({
              rootDir: fixture.root,
              packageName,
              installedName,
            });
          }
          const run = createSession(fixture);
          const empty = { files: [], contentOnly: false, overflow: false };
          const config = fixture.path('tsconfig.json');
          const file = fixture.path(component);
          const key = nativeCompilerPathPolicy().key;
          const moduleDirectory = key(fixture.path('node_modules'));
          const compilerFile = key(
            createRequire(import.meta.url).resolve('typescript'),
          );
          const imports = (version: ProjectVersion, fileName = file) =>
            [
              ...(version.projects.get(config)?.frameworkReceipts?.entries() ??
                []),
            ]
              .filter(([source]) => source.startsWith(key(fileName)))
              .flatMap(([, rows]) =>
                rows
                  .filter((row) => row.name.endsWith('.js'))
                  .map((row) => [row.name, row.resolvedFileName]),
              );
          const seed = await run('warm', new ProjectBatch(undefined, empty));
          expect(imports(seed.version!)).toContainEqual([
            './local.js',
            fixture.path('src/local.ts'),
          ]);
          const specifier = '../shared/src/remote.js';
          let version = seed.version;
          for (const code of [render(specifier), '<p>static</p>']) {
            await writeFile(file, code);
            const batch = new ProjectBatch(version, {
              ...empty,
              files: [file],
              contentOnly: true,
            });
            const next = await run('warm', batch);
            version = next.version!;
            const hasImport = code.includes(specifier);
            expect(batch.summary().lookups).toBe(0);
            expect(imports(version, fixture.path(peer))).toEqual([
              ['./peer-target.js', fixture.path('src/peer-target.ts')],
            ]);
            const project = version.projects.get(config)!;
            expect(project.reads.has(moduleDirectory)).toBe(false);
            expect(project.reads.has(compilerFile)).toBe(true);
            expect(imports(version)).toEqual(
              hasImport
                ? [[specifier, fixture.path('shared/src/remote.ts')]]
                : [],
            );
            expect(
              next.dependencies.some(
                (fact) =>
                  fact.consumerConfigPath === config &&
                  fact.physicalTargetPath ===
                    fixture.path('shared/src/remote.ts'),
              ),
            ).toBe(hasImport);
            const cold = await run('force', new ProjectBatch(undefined, empty));
            expect(next.plan).toEqual(cold.plan);
            expect(version.projects.get(config)).toEqual(
              cold.version?.projects.get(config),
            );
          }
        } finally {
          await fixture.cleanup();
        }
      },
    );

    it('retargets only a linked workspace import when a manifest edit shares a batch with an unrelated write', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkSemanticWorkspacePackages(fixture.root, ['lib']);
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const run = createSession(fixture);
        const manifest = fixture.path('packages/lib/package.json');
        const original = fixture.path('packages/lib/src/index.ts');
        const replacement = fixture.path('packages/lib/src/other.ts');
        const owner = fixture.path(app);
        await writeFile(
          fixture.path('packages/app/src/local.ts'),
          'export const local = 3;',
        );
        await writeFile(
          fixture.path(source),
          `${withImport}export { local } from "./local.js";`,
        );
        await writeFile(replacement, 'export const value = 2;');
        const empty = { files: [], overflow: false, contentOnly: false };
        const seed = await run('publish', new ProjectBatch(undefined, empty));
        expect(seed.dependencies).toContainEqual({
          consumerConfigPath: owner,
          physicalTargetPath: original,
        });
        expect(
          seed.version?.projects
            .get(owner)
            ?.paths.has(nativeCompilerPathPolicy().key(manifest)),
        ).toBe(true);
        await writeFile(
          manifest,
          JSON.stringify({ name: '@example/lib', exports: './src/other.ts' }),
        );
        const unrelated = fixture.path('run.log');
        await writeFile(unrelated, 'test run');
        const batch = new ProjectBatch(seed.version, {
          ...empty,
          files: [manifest, unrelated],
        });
        const updated = await run('warm', batch);
        expect(updated.dependencies).toContainEqual({
          consumerConfigPath: owner,
          physicalTargetPath: replacement,
        });
        expect(updated.dependencies).not.toContainEqual({
          consumerConfigPath: owner,
          physicalTargetPath: original,
        });
        expect(batch.summary()).toMatchObject({ full: 2, incremental: 0 });
        expect(seed.resolutions).toBe(2);
        expect(updated.resolutions).toBe(1);
        const cold = await run('force', new ProjectBatch(undefined, empty));
        expect(updated.plan).toEqual(cold.plan);
        expect(updated.version).toEqual(cold.version);
        expect(updated.requests).toEqual(cold.requests);
        expect(updated.dependencies).toEqual(
          (await run('disabled')).dependencies,
        );
      } finally {
        await fixture.cleanup();
      }
    });

    it('refreshes the importer when an unowned declaration retargets a re-export', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const run = createSession(fixture);
        const declaration = fixture.path('packages/app/ambient/api.d.ts');
        const before = fixture.path('packages/app/ambient/first.d.ts');
        const after = fixture.path('packages/app/ambient/second.d.ts');
        await mkdir(path.dirname(declaration));
        for (const file of [before, after])
          await writeFile(file, 'export declare const value: string;');
        await writeFile(
          fixture.path(source),
          'export { value } from "../ambient/api";',
        );
        await writeFile(declaration, 'export { value } from "./first";');
        const empty = { files: [], overflow: false, contentOnly: false };
        const seed = await run('publish', new ProjectBatch(undefined, empty));
        const key = nativeCompilerPathPolicy().key;
        const consumer = fixture.path(app);
        expect(seed.version?.owners.has(key(declaration))).toBe(false);
        expect(
          seed.version?.projects.get(consumer)?.paths.has(key(before)),
        ).toBe(true);
        await writeFile(declaration, 'export { value } from "./second";');
        const batch = new ProjectBatch(seed.version, {
          ...empty,
          files: [declaration],
        });
        const updated = await run('warm', batch);
        expect(batch.summary()).toMatchObject({ full: 1, reused: 1 });
        expect(
          updated.version?.projects.get(consumer)?.paths.has(key(before)),
        ).toBe(false);
        expect(
          updated.version?.projects.get(consumer)?.paths.has(key(after)),
        ).toBe(true);
        const cold = await run('force', new ProjectBatch(undefined, empty));
        expect(updated.plan).toEqual(cold.plan);
        expect(updated.version).toEqual(cold.version);
        expect(updated.requests).toEqual(cold.requests);
      } finally {
        await fixture.cleanup();
      }
    });

    it('reassigns a target and its consumer when only the Solution reference switches', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkSemanticWorkspacePackages(fixture.root, ['lib']);
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const a = 'packages/lib/tsconfig.a.json';
        const b = 'packages/lib/tsconfig.b.json';
        const shared = fixture.path('packages/lib/src/index.ts');
        const entry = fixture.path(library);
        await writeFile(fixture.path(source), withImport);
        for (const leaf of [a, b])
          await writeFile(fixture.path(leaf), numericProjectConfig());
        await writeFile(entry, solutionConfig(['./tsconfig.a.json']));
        const run = createSession(fixture);
        const empty = { files: [], overflow: false, contentOnly: false };
        const seed = await run('publish', new ProjectBatch(undefined, empty));
        expect(seed.plan.edges).toMatchObject([
          { toConfigPath: fixture.path(a), resolvedFilePath: shared },
        ]);
        await writeFile(entry, solutionConfig(['./tsconfig.b.json']));
        const batch = new ProjectBatch(seed.version, {
          ...empty,
          files: [entry],
        });
        const updated = await run('warm', batch);
        expect(batch.summary()).toMatchObject({
          discoveries: 1,
          removed: 1,
          full: 2,
        });
        expect(updated.plan.edges).toMatchObject([
          { toConfigPath: fixture.path(b), resolvedFilePath: shared },
        ]);
        expect(
          updated.version?.owners.get(nativeCompilerPathPolicy().key(shared)),
        ).toEqual(new Set([fixture.path(b)]));
        expect(updated.version?.projects.has(fixture.path(a))).toBe(false);
        const cold = await run('force', new ProjectBatch(undefined, empty));
        expect(updated.plan).toEqual(cold.plan);
        expect(updated.version).toEqual(cold.version);
        expect(updated.requests).toEqual(cold.requests);
      } finally {
        await fixture.cleanup();
      }
    });

    it('coalesces mixed root changes once independently of the event order', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const run = createSession(fixture);
        const original = fixture.path('packages/app/src/old.ts');
        const added = fixture.path('packages/app/src/new.ts');
        const importer = fixture.path(source);
        await writeFile(original, 'export const unused = 1;');
        const empty = { files: [], overflow: false, contentOnly: false };
        const seed = await run('publish', new ProjectBatch(undefined, empty));
        await unlink(original);
        await writeFile(added, 'export const value = 1;');
        await writeFile(importer, 'export { value } from "./new";');
        const cold = await run('force', new ProjectBatch(undefined, empty));
        for (const files of [
          [original, added, importer],
          [importer, original, added, importer],
        ]) {
          const batch = new ProjectBatch(seed.version, { ...empty, files });
          const updated = await run('warm', batch);
          expect(batch.summary()).toMatchObject({
            discoveries: 1,
            incremental: 1,
            reused: 1,
            full: 0,
            programs: 1,
          });
          expect(updated.version).toEqual(cold.version);
          expect(updated.plan).toEqual(cold.plan);
          expect(updated.requests).toEqual(cold.requests);
        }
      } finally {
        await fixture.cleanup();
      }
    });

    it('keeps missing requests current when an unrelated project gains a root', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        const run = createSession(fixture);
        const added = fixture.path('packages/lib/src/extra.ts');
        const target = fixture.path('packages/app/src/optional.ts');
        await writeFile(
          fixture.path(app),
          numericProjectConfig({ noUncheckedSideEffectImports: false }),
        );
        await writeFile(
          fixture.path(source),
          'import "./optional";\nimport "./icon.css";\nexport const answer = 1;\n',
        );
        const changes = (files: string[]) => ({
          files,
          contentOnly: false,
          overflow: false,
        });
        const initial = await run(
          'publish',
          new ProjectBatch(undefined, changes([])),
        );
        const config = fixture.path(app);
        const key = nativeCompilerPathPolicy().key(target);
        expect(initial.version!.projects.get(config)!.paths.has(key)).toBe(
          true,
        );
        await writeFile(added, 'export const other = 0;\n');
        const batch = new ProjectBatch(initial.version, changes([added]));
        const updated = await run('publish', batch);
        expect(updated.coverage).not.toBe(initial.coverage);
        expect(updated.prepared).toEqual([library]);
        expect(updated.reused).toEqual({ [app]: 1 });
        expect(batch.summary()).toMatchObject({ incremental: 1, reused: 1 });
        const cold = await run(
          'force',
          new ProjectBatch(undefined, changes([])),
        );
        expect(updated.plan).toEqual(cold.plan);
        expect(updated.requests).toEqual(cold.requests);
        expect(updated.version).toEqual(cold.version);
        await writeFile(target, 'export const value = 1;\n');
        const appeared = new ProjectBatch(updated.version, changes([target]));
        const resolved = await run('publish', appeared);
        expect(appeared.summary()).toMatchObject({ full: 1, reused: 1 });
        expect(resolved.prepared).toEqual([app]);
        expect(
          resolved.requests!.get(config)!.map(({ result }) => result),
        ).toContainEqual(
          expect.objectContaining({
            resolvedModule: expect.objectContaining({
              resolvedFileName: target,
            }),
          }),
        );
        expect(resolved.plan).toEqual((await run('disabled')).plan);
      } finally {
        await fixture.cleanup();
      }
    });

    it('rebinds Native references only while both the resolved file and its owner stay current', async () => {
      const fixture = await createWorkspace('tsc');
      try {
        await linkSemanticWorkspacePackages(fixture.root, ['lib']);
        await linkPackages(fixture.root, [['typescript', 'typescript']]);
        await writeFile(fixture.path(source), withImport);
        await writeFile(
          fixture.path(app),
          numericProjectConfig({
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
              numericProjectConfig({ noUnusedLocals: true }),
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
          numericProjectConfig({ noUnusedLocals: true }, ['src/index.ts']),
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
