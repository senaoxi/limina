import {
  createImportAnalysisContext,
  parseProject,
} from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { LiminaStructuredError } from '../check-reporting/errors';
import { readFrameworkInferenceAmbiguities } from '../core/build-graph/core-collection-run';
import type { SupplementalResolutionRequest } from '../core/import-analysis/supplemental-resolution';
import {
  createManagedOutputDeclarationLookup,
  managedOutputLookupIdentity,
} from '../core/import-graph/managed-output-provider';
import { createProjectDependencyCaches } from '../core/project-dependencies/runner';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { resolveGeneratedGraphCheckers } from './helpers/checker-resolution';
import { solutionConfig } from './helpers/fixture-config';
import { stringifyConfig as json, writeText } from './helpers/fixture-files';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import {
  createFixture,
  createSpiedImportAnalysis,
  examplePackageJson,
  filesConfig,
  linkAstroToolchain,
  linkWorkspacePackage,
  readGeneratedIndexDeclaration,
  requireFromTest,
  resolveInstalledPackageRoot,
  runCheckerBuild,
  STANDARD_COMPILER_OPTIONS,
  tsConfig,
  withFixture,
} from './helpers/generated-graph-fixture';
import { observeNativeIssuance } from './helpers/issued-observation';
import { toPortablePath, toPortableRelativePaths } from './helpers/path';

const observed = observeNativeIssuance();

describe('prepareGeneratedTsconfigGraph', () => {
  it('requires one package scope for a named source leaf before it acquires its first root', async () => {
    await withFixture(
      {
        'packages/a/package.json': json({ name: 'a' }),
        'packages/b/package.json': json({ name: 'b' }),
        'packages/a/tsconfig.json': solutionConfig([
          './link/tsconfig.leaf.json',
        ]),
        'packages/b/configs/base.json': '{}',
        'packages/b/configs/tsconfig.leaf.json': json({
          extends: './base.json',
          files: [],
          include: [],
        }),
      },
      async (fixture) => {
        await symlink(
          fixture.path('packages/b/configs'),
          fixture.path('packages/a/link'),
          'junction',
        );
        await expect(
          prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: {
              checkers: { tsc: { include: ['packages/a/tsconfig.json'] } },
            },
          }),
        ).rejects.toThrow(
          'compiler path config package.json: packages/a/package.json',
        );
      },
    );
  });

  it.each([
    { target: 'src', root: 'index.ts', accepted: false },
    { target: '.', root: 'src/index.ts', accepted: true },
  ])(
    'checks the compiler package scope of a root reached through a link to $target',
    async ({ target, root, accepted }) => {
      await withFixture(
        {
          'packages/a/package.json': json({
            name: 'a',
            type: 'commonjs',
            imports: { '#choose': './a.d.ts' },
          }),
          'packages/a/a.d.ts': 'export declare const value: number;',
          'packages/b/package.json': json({
            name: 'b',
            type: 'module',
            imports: { '#choose': './b.d.ts' },
          }),
          'packages/b/b.d.ts': 'export declare const value: string;',
          'packages/b/src/index.ts': 'export { value } from "#choose";',
          'packages/b/tsconfig.json': filesConfig([`../a/link/${root}`], {
            module: 'NodeNext',
            target: 'ES2022',
            types: [],
            noLib: true,
          }),
        },
        async (fixture) => {
          await symlink(
            fixture.path('packages/b', target),
            fixture.path('packages/a/link'),
            'junction',
          );
          const graph = prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: {
              checkers: { tsc: { include: ['packages/b/tsconfig.json'] } },
            },
          });
          if (accepted) {
            expect(
              (await graph).ownershipPlan.typeConfigs.has(
                fixture.path('packages/b/tsconfig.json'),
              ),
            ).toBe(true);
          } else {
            await expect(graph).rejects.toThrow(
              'compiler path file package.json: packages/a/package.json',
            );
          }
        },
      );
    },
  );

  it('does not probe unused Vue tools for an explicit Native solution terminal', async () => {
    await withFixture(
      {
        'packages/solution/tsconfig.json': solutionConfig(['../app']),
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/src/App.vue': '<template>Hello</template>',
        'packages/app/tsconfig.json': tsConfig(['src/**/*']),
      },
      async (fixture) => {
        await rm(path.join(fixture.rootDir, 'node_modules/vue-tsc'));
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: {
            ...fixture.config.regions,
            checkers: { tsc: { include: ['packages/solution/tsconfig.json'] } },
          },
        });
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          ),
        ).toMatchObject({
          authoritativeOwner: 'tsc',
          finalOwner: 'tsc',
          frozenSemanticAuthority: { family: 'typescript', source: 'explicit' },
        });
      },
    );
  });

  it('infers Astro from a directly selected preset even when its compiler options are overridden', async () => {
    const presetPath = path.join(
      resolveInstalledPackageRoot({
        installedName: 'astro',
        packageName: 'astro',
      }),
      'tsconfigs/base.json',
    );
    const preset = ts.parseConfigFileTextToJson(
      presetPath,
      readFileSync(presetPath, 'utf8'),
    ).config as { compilerOptions: Record<string, unknown> };
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/tsconfig.json': json({
          extends: 'astro/tsconfigs/base',
          compilerOptions: {
            ...preset.compilerOptions,
            types: [],
            plugins: [],
            noLib: true,
          },
          include: ['src/**/*.ts'],
          exclude: [],
        }),
      },
      async (fixture) => {
        await linkAstroToolchain(fixture.rootDir);
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: { ...fixture.config.regions, checkers: {} },
        });
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          ),
        ).toMatchObject({
          finalOwner: 'astro',
          frozenSemanticAuthority: { family: 'astro', source: 'config' },
        });
      },
    );
  });

  it.each([
    { selection: 'inherited only', owner: 'tsc', extension: undefined },
    { selection: 'explicit checker', owner: 'vue-tsc', extension: '.md' },
    { selection: 'leaf override', owner: 'vue-tsc', extension: '.html' },
  ] as const)(
    'applies Vue extension precedence after authority selection: $selection',
    async ({ selection, owner, extension }) => {
      await withFixture(
        {
          'base-a.json': json({ vueCompilerOptions: { extensions: ['.md'] } }),
          'base-b.json': json({
            vueCompilerOptions: { extensions: ['.html'] },
          }),
          'packages/app/src/App.md':
            '<template>Excluded inherited extension</template>',
          'packages/app/src/App.html': '<template>Current extension</template>',
          'packages/app/src/index.ts': 'export const value = 1;',
          'packages/app/tsconfig.json': json({
            extends: ['../../base-a.json', '../../base-b.json'],
            ...(selection === 'leaf override' && {
              vueCompilerOptions: { extensions: ['.html'] },
            }),
            compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
          }),
        },
        async (fixture) => {
          const graph = await prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: {
              ...fixture.config.regions,
              checkers:
                selection === 'explicit checker'
                  ? { 'vue-tsc': { include: ['packages/app/tsconfig.json'] } }
                  : {},
            },
          });
          const config = fixture.path('packages/app/tsconfig.json');
          expect(graph.ownershipPlan.typeConfigs.get(config)).toMatchObject({
            finalOwner: owner,
            frozenSemanticAuthority: {
              family: owner === 'tsc' ? 'typescript' : 'vue',
            },
          });
          const unit = graph.governedSources.get(owner)?.get(config);
          expect(unit?.ownedFileNames).toEqual([
            ...(extension
              ? [fixture.path(`packages/app/src/App${extension}`)]
              : []),
            fixture.path('packages/app/src/index.ts'),
          ]);
        },
      );
    },
  );

  it.each([false, true])(
    'preserves obligations after an Auto consumer infers multiple frameworks: noResolve=%s',
    async (noResolve) => {
      await withFixture(
        {
          'packages/app/src/index.ts': [
            "import First from '../../view/src/App.vue';",
            "import Second from '../../view/src/App.vue';",
            'export const value = [First, Second];',
          ].join('\n'),
          'packages/app/tsconfig.json': tsConfig(
            ['src/**/*.ts', 'src/**/*.astro', 'src/**/*.vue'],
            { noLib: true, noResolve },
          ),
          'packages/view/src/index.ts': 'export const value = 1;',
          'packages/view/src/App.vue':
            '<script setup lang="ts">const value = 1;</script>',
          'packages/view/tsconfig.json': tsConfig(
            ['src/**/*.ts', 'src/**/*.vue'],
            { noLib: true },
          ),
        },
        async (fixture) => {
          const caches = createProjectDependencyCaches();

          const result = prepareGeneratedTsconfigGraph(
            {
              ...fixture.config,
              regions: {
                ...fixture.config.regions,
                checkers: {},
              },
            },
            { projectDependencyCaches: caches },
          );
          if (noResolve) {
            const graph = await result;
            expect(graph.dependencyEdges).toEqual([]);
            expect(
              graph.ownershipPlan.typeConfigs.get(
                fixture.path('packages/view/tsconfig.json'),
              ),
            ).toMatchObject({
              finalOwner: 'vue-tsc',
              frozenSemanticAuthority: { family: 'vue' },
            });
          } else
            await expect(result).rejects.toThrow(
              'framework-semantic-authority-required',
            );
          expect(readFrameworkInferenceAmbiguities(caches)).toEqual([
            {
              sourceConfigPath: fixture.path('packages/app/tsconfig.json'),
              checkers: ['astro', 'vue-tsc'],
            },
          ]);
          const assessments = caches.supplementalAssessments ?? [];
          expect(assessments.map(({ occurrence }) => occurrence.line)).toEqual([
            1, 2,
          ]);
          expect(
            new Set(assessments.map(({ requestId }) => requestId)).size,
          ).toBe(2);
          for (const assessment of assessments) {
            expect(assessment.discovery.requestId).toBe(assessment.requestId);
            expect(assessment.coverage.state).toBe('unique');
            expect(assessment.context.authority).toMatchObject({
              phase: 'locked',
              family: 'typescript',
            });
            if (!noResolve)
              expect(assessment.obligation.existence).toEqual({
                state: 'unknown',
                gapIds: ['framework-semantic-authority-required'],
              });
            expect(summarizeCompilationObligation(assessment.obligation)).toBe(
              noResolve ? 'not-required' : 'unknown',
            );
          }
        },
      );
    },
  );

  it('retains Native unsupported-root errors after ambiguous framework inference', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue': '<template>Hello</template>',
        'packages/app/src/Page.astro': '<div />',
        'packages/app/tsconfig.json': filesConfig(
          ['src/App.vue', 'src/Page.astro'],
          STANDARD_COMPILER_OPTIONS,
        ),
      },
      async (fixture) => {
        const caches = createProjectDependencyCaches();

        await expect(
          prepareGeneratedTsconfigGraph(
            {
              ...fixture.config,
              regions: { ...fixture.config.regions, checkers: {} },
            },
            { projectDependencyCaches: caches },
          ),
        ).rejects.toThrow(
          'Native TypeScript cannot compile an explicitly selected root',
        );
        expect(readFrameworkInferenceAmbiguities(caches)).toEqual([
          {
            sourceConfigPath: fixture.path('packages/app/tsconfig.json'),
            checkers: ['astro', 'vue-tsc'],
          },
        ]);
      },
    );
  });

  it.each([false, true])(
    'keeps ambiguous framework inference pending until Native build fallback: tsgo=%s',
    async (useTsgo) => {
      await withFixture(
        {
          'packages/app/src/index.ts': 'export const value = 1;',
          'packages/app/tsconfig.json': json({
            compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
            include: ['src/**/*.ts', 'src/**/*.astro', 'src/**/*.svelte'],
            vueCompilerOptions: {},
          }),
        },
        async (fixture) => {
          const caches = createProjectDependencyCaches();

          const graph = await prepareGeneratedTsconfigGraph(
            {
              ...fixture.config,
              regions: {
                ...fixture.config.regions,
                checkers: { auto: { useTsgo } },
              },
            },
            { projectDependencyCaches: caches },
          );
          const state = graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          );
          expect(state).toMatchObject({
            finalOwner: useTsgo ? 'tsgo' : 'tsc',
            frozenSemanticAuthority: { family: 'typescript', kind: 'locked' },
          });
          expect(state?.semanticAuthorityUnavailable).toBeUndefined();
          expect(readFrameworkInferenceAmbiguities(caches)).toEqual([
            {
              sourceConfigPath: fixture.path('packages/app/tsconfig.json'),
              checkers: ['astro', 'svelte-check', 'vue-tsc'],
            },
          ]);
          expect(graph.dependencyEdges).toEqual([]);
        },
      );
    },
  );

  it.each([
    'extensions',
    'vitePressExtensions',
    'petiteVueExtensions',
  ] as const)(
    'discovers default-glob Vue members for %s before deciding an empty source',
    async (key) => {
      const extension = key === 'petiteVueExtensions' ? '.html' : '.md';
      await withFixture(
        {
          [`packages/app/src/App${extension}`]:
            '<script setup lang="ts">const value = 1;</script><template>Hello</template>',
          'packages/app/tsconfig.json': json({
            compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
            vueCompilerOptions: { [key]: [extension] },
          }),
          'packages/empty/tsconfig.json': json({ files: [] }),
        },
        async (fixture) => {
          const graph = await prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: { ...fixture.config.regions, checkers: {} },
          });
          expect(
            graph.ownershipPlan.typeConfigs.get(
              fixture.path('packages/app/tsconfig.json'),
            ),
          ).toMatchObject({
            finalOwner: 'vue-tsc',
            semanticAuthority: { family: 'vue' },
          });
          expect(
            graph.ownershipPlan.typeConfigs.has(
              fixture.path('packages/empty/tsconfig.json'),
            ),
          ).toBe(false);
        },
      );
    },
  );

  it('uses effective config features after ancestor types plugins and selectors are overridden', async () => {
    await withFixture(
      {
        'base.json': json({
          compilerOptions: {
            types: ['astro/client'],
            plugins: [{ name: '@astrojs/ts-plugin' }],
          },
          files: ['ignored.astro'],
          include: ['**/*.svelte'],
        }),
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/tsconfig.json': json({
          extends: '../../base.json',
          compilerOptions: {
            ...STANDARD_COMPILER_OPTIONS,
            noLib: true,
            plugins: [],
          },
          files: ['src/index.ts'],
          include: [],
        }),
      },
      async (fixture) => {
        const caches = createProjectDependencyCaches();

        const graph = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            regions: { ...fixture.config.regions, checkers: {} },
          },
          { projectDependencyCaches: caches },
        );
        const state = graph.ownershipPlan.typeConfigs.get(
          fixture.path('packages/app/tsconfig.json'),
        );
        expect(state).toMatchObject({
          finalOwner: 'tsc',
          semanticAuthority: { family: 'typescript' },
        });
        expect(
          state?.evidence.filter((item) => item.source === 'config'),
        ).toEqual([]);
        expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
      },
    );
  });

  it('keeps Astro authority when a TypeScript source imports a Vue component', async () => {
    await withFixture(
      {
        'packages/app/src/Page.astro': '<div />',
        'packages/app/src/index.ts':
          "import Component from '../../view/src/App.vue'; export const value = Component;",
        'packages/app/tsconfig.json': tsConfig(
          ['src/**/*.ts', 'src/**/*.astro'],
          { noLib: true },
        ),
        'packages/view/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>',
        'packages/view/tsconfig.json': tsConfig(['src/**/*.vue'], {
          noLib: true,
        }),
      },
      async (fixture) => {
        const checkers = await resolveGeneratedGraphCheckers({
          ...fixture.config,
          regions: { ...fixture.config.regions, checkers: {} },
        });
        expect(checkers).toContainEqual(
          expect.objectContaining({
            name: 'astro',
            include: ['packages/app/tsconfig.json'],
          }),
        );
      },
    );
  });

  it.each(['auto', 'explicit-framework', 'literal-root'] as const)(
    'preserves Native solution references without reclassifying real source roots: %s',
    async (mode) => {
      await withFixture(
        {
          'packages/app/tsconfig.json': json({
            compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
            ...(mode === 'literal-root'
              ? { files: ['src/Loose.vue'] }
              : { include: ['src/**/*'] }),
            references: [{ path: './tsconfig.lib.json' }],
          }),
          'packages/app/tsconfig.lib.json': tsConfig(['lib/**/*'], {
            noLib: true,
          }),
          'packages/app/src/Loose.vue': '<template>Hello</template>',
          'packages/app/lib/index.ts': 'export const value = 1;',
        },
        async (fixture) => {
          const caches = createProjectDependencyCaches();

          if (mode === 'auto')
            await rm(path.join(fixture.rootDir, 'node_modules/vue-tsc'));
          const result = prepareGeneratedTsconfigGraph(
            {
              ...fixture.config,
              regions: {
                ...fixture.config.regions,
                checkers:
                  mode === 'explicit-framework'
                    ? { 'vue-tsc': { include: ['packages/app/tsconfig.json'] } }
                    : {},
              },
            },
            { projectDependencyCaches: caches },
          );
          if (mode === 'auto') {
            const graph = await result;
            expect(
              graph.ownershipPlan.solutions.get(
                fixture.path('packages/app/tsconfig.json'),
              )?.sourceConfigPaths,
            ).toEqual([fixture.path('packages/app/tsconfig.lib.json')]);
            expect(
              graph.ownershipPlan.typeConfigs.get(
                fixture.path('packages/app/tsconfig.lib.json'),
              ),
            ).toMatchObject({
              finalOwner: 'tsc',
              frozenSemanticAuthority: { family: 'typescript' },
            });
            const leaf = fixture.path('packages/app/tsconfig.lib.json');
            const contexts = Array.from(
              caches.nativeObservations?.contexts() ?? [],
            ).filter((context) => context.inputs.config === leaf);
            expect(contexts.map((context) => context.authority)).toContainEqual(
              expect.objectContaining({
                phase: 'locked',
                family: 'typescript',
              }),
            );
            expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
          } else
            await expect(result).rejects.toThrow(
              'Source typecheck config declares project references',
            );
        },
      );
    },
  );

  it('keeps an Astro consumer under Astro semantics when it imports a custom Vue input', async () => {
    await withFixture(
      {
        'packages/astro/src/Page.astro':
          "---\nimport App from '../../vue/src/App.md';\n---\n<App />",
        'packages/astro/src/index.ts': 'export const value = 1;',
        'packages/astro/tsconfig.json': tsConfig(
          ['src/**/*.astro', 'src/**/*.ts'],
          { noLib: true },
        ),
        'packages/vue/src/App.md':
          '<script setup lang="ts">const value = 1;</script><template>Hello</template>',
        'packages/vue/tsconfig.json': json({
          compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
          vueCompilerOptions: { extensions: ['.md'] },
        }),
      },
      async (fixture) => {
        const caches = createProjectDependencyCaches();

        const graph = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            regions: { ...fixture.config.regions, checkers: {} },
          },
          { projectDependencyCaches: caches },
        );
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/astro/tsconfig.json'),
          ),
        ).toMatchObject({
          finalOwner: 'astro',
          frozenSemanticAuthority: { family: 'astro' },
        });
        expect(
          graph.governedSources
            .get('vue-tsc')
            ?.get(fixture.path('packages/vue/tsconfig.json'))?.ownedFileNames,
        ).toContain(fixture.path('packages/vue/src/App.md'));
        expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
      },
    );
  });

  it('keeps TypeScript semantics for a broad glob containing a Vue file that imports Astro', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/src/App.vue':
          "<script setup lang='ts'>import Page from '../../page/src/Page.astro'; const value = Page;</script>",
        'packages/app/tsconfig.json': tsConfig(['src/**/*'], { noLib: true }),
        'packages/page/src/Page.astro': '---\n---\n<div />',
        'packages/page/tsconfig.json': tsConfig(['src/**/*.astro'], {
          noLib: true,
        }),
      },
      async (fixture) => {
        const caches = createProjectDependencyCaches();

        const graph = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            regions: { ...fixture.config.regions, checkers: {} },
          },
          { projectDependencyCaches: caches },
        );
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          ),
        ).toMatchObject({
          finalOwner: 'tsc',
          frozenSemanticAuthority: { family: 'typescript' },
        });
        expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
      },
    );
  });

  it.each(['tsc', 'vue-tsc'])(
    'respects Native coverage and framework authority for non-root type environments: %s',
    async (checker) => {
      const options = {
        composite: true,
        declaration: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2022',
        types: [],
      };
      await withFixture(
        {
          'packages/app/package.json': '{"name":"@example/app","private":true}',
          'packages/core/package.json':
            '{"name":"@example/core","private":true}',
          'packages/model/package.json':
            '{"name":"@example/model","private":true}',
          'packages/app/tsconfig.json': JSON.stringify({
            compilerOptions: { ...options, types: ['./env'] },
            files: ['src/index.ts'],
          }),
          'packages/core/tsconfig.json': JSON.stringify({
            compilerOptions: options,
            files: ['src/index.ts'],
          }),
          'packages/model/tsconfig.json': JSON.stringify({
            compilerOptions: options,
            files: ['src/index.ts'],
          }),
          'packages/app/src/index.ts': 'export const app = 1;',
          'packages/app/env.d.ts':
            '/** Example: import("nonexistent-documentation-example") */\nimport type { Core } from "../core/src/index"; declare global { var core: Core; }',
          'packages/core/src/index.ts':
            'import type { Model } from "../../model/src/index"; export type Core = Model;',
          'packages/model/src/index.ts':
            'export interface Model { value: string }',
        },
        async (fixture) => {
          const graph = await prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: {
              ...fixture.config.regions,
              checkers: {
                [checker]: { include: ['packages/**/tsconfig.json'] },
              },
            },
          });
          const app = graph.governedSources
            .values()
            .flatMap((units) => units.values())
            .find(
              (project) =>
                project.configPath ===
                fixture.path('packages/app/tsconfig.json'),
            )!;
          expect(app.ownedFileNames).toEqual([
            fixture.path('packages/app/src/index.ts'),
          ]);
          expect(
            graph.dependencyEdges
              .filter((edge) => edge.fromConfigPath === app.configPath)
              .map((edge) => edge.toConfigPath),
          ).toEqual([fixture.path('packages/core/tsconfig.json')]);
          expect(graph.dependencyEdges).toHaveLength(2);
        },
      );
    },
  );

  it('accepts external package aliases without inventing canonical owner conflicts', async () => {
    await withFixture(
      {
        'packages/a/src/index.ts':
          "import { value } from '@example/shared'; export const used = value;",
        'packages/a/tsconfig.json': tsConfig(['src/**/*'], {
          preserveSymlinks: true,
        }),
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.one.json',
        ]),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.two.json',
        ]),
        'packages/shared/package.json': json({
          name: '@example/shared',
          exports: './src/value.ts',
        }),
        'packages/shared/src/value.ts': 'export const value = 1;',
        'packages/shared/tsconfig.one.json': tsConfig(['src/**/*']),
        'packages/shared/tsconfig.two.json': tsConfig(['extra/**/*']),
        'packages/shared/extra/other.ts': 'export const other = 2;',
      },
      async (fixture) => {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/a',
          'packages/shared',
          '@example/shared',
        );
        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} })),
        ).resolves.toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'tsc' })]),
        );
      },
    );
  });

  it.each(['svelte', 'astro', 'vue'] as const)(
    'keeps native missing source requirements separate from %s semantic authority',
    async (family) => {
      const component =
        family === 'vue'
          ? '<template><div /></template>'
          : family === 'astro'
            ? '---\n---\n<div />'
            : '<div />';
      await withFixture(
        {
          'packages/a/src/index.ts':
            "import { value } from '../../b/src/value'; export const used = value;",
          'packages/a/tsconfig.json': tsConfig(['src/**/*']),
          'packages/b/src/value.ts': 'export const value = 1;',
          [`packages/b/src/App.${family}`]: component,
          'packages/b/tsconfig.json': tsConfig([
            'src/**/*.ts',
            `src/**/*.${family}`,
          ]),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();
          const config = fixture.withCheckers({ auto: {} });

          if (family !== 'vue' && workflowMode() !== 'active') {
            const checkers = await resolveGeneratedGraphCheckers(config, {
              importAnalysisContext: analysis.context,
            });
            expect(checkers).toContainEqual(
              expect.objectContaining({
                name: 'tsc',
                include: ['packages/a/tsconfig.json'],
              }),
            );
            await expect(
              prepareGeneratedTsconfigGraph(config, {
                importAnalysisContext: analysis.context,
              }),
            ).rejects.toThrow(
              'Unable to map generated graph import to a declaration project',
            );
          } else {
            const result = await prepareGeneratedTsconfigGraph(config, {
              importAnalysisContext: analysis.context,
            });
            const checker =
              family === 'vue'
                ? 'vue-tsc'
                : family === 'svelte'
                  ? 'svelte-check'
                  : 'astro';
            const fromConfig = fixture.path('packages/a/tsconfig.json');
            const toConfig = fixture.path('packages/b/tsconfig.json');
            const valueFile = fixture.path('packages/b/src/value.ts');
            expect(
              result.ownershipPlan.typeConfigs.get(fromConfig),
            ).toMatchObject({
              semanticAuthority: { kind: 'locked', family: 'typescript' },
              frozenSemanticAuthority: { kind: 'locked', family: 'typescript' },
              finalOwner: checker,
            });
            const dependency = result.ownershipPlan.dependencyFacts.find(
              (fact) =>
                fact.consumerConfigPath === fromConfig &&
                fact.physicalTargetPath === valueFile,
            );
            expect(dependency).toMatchObject({
              referenceRequirement: {
                kind: 'compiler-membership',
                targetFileName: valueFile,
              },
              nativeEvidence: {
                origin: { source: 'typescript-observation' },
              },
            });
            expect(result.dependencyEdges).toMatchObject([
              {
                kind:
                  family === 'vue'
                    ? 'declaration-provider'
                    : 'framework-schedule',
                fromConfigPath: fromConfig,
                fromChecker: checker,
                toConfigPath: toConfig,
                toChecker: checker,
                resolvedFilePath: valueFile,
              },
            ]);
          }
          expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each(['svelte', 'astro'] as const)(
    'preserves %s scheduling for a native missing implementation prerequisite',
    async (family) => {
      await withFixture(
        {
          'packages/a/src/index.ts':
            "import { value } from '../../b/src/value'; export const used = value;",
          [`packages/a/src/App.${family}`]:
            family === 'astro' ? '---\n---\n<div />' : '<div />',
          'packages/a/tsconfig.json': tsConfig([
            'src/**/*.ts',
            `src/**/*.${family}`,
          ]),
          'packages/b/src/value.ts': 'export const value = 1;',
          'packages/b/tsconfig.json': tsConfig(['src/**/*']),
        },
        async (fixture) => {
          const result = await fixture.prepare({ auto: {} });
          expect(
            result.ownershipPlan.dependencyFacts.find(
              (fact) =>
                fact.consumerConfigPath ===
                  fixture.path('packages/a/tsconfig.json') &&
                fact.importRecord.filePath ===
                  fixture.path('packages/a/src/index.ts'),
            ),
          ).toMatchObject({
            typeEvidenceKind: 'unobserved',
            referenceRequirement: { kind: 'compiler-membership' },
          });
          expect(result.dependencyEdges).toMatchObject([
            {
              kind: 'framework-schedule',
              toConfigPath: fixture.path('packages/b/tsconfig.json'),
            },
          ]);
        },
      );
    },
  );

  it('keeps a declaration support companion out of Oxc ownership rescue', async () => {
    await withFixture(
      {
        'packages/a/src/index.ts':
          "import Component from '../../b/src/App.svelte'; export const used = Component;",
        'packages/a/tsconfig.json': tsConfig(['src/**/*'], {
          allowArbitraryExtensions: true,
        }),
        'packages/b/src/App.svelte': '<div />',
        'packages/b/src/App.d.svelte.ts':
          'declare const component: unknown; export default component;',
        'packages/b/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        await expect(
          fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          ),
        ).rejects.toThrow('has no provider with checker tsc');
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it('keeps a leaf with files empty when an extended config supplies the effective include', async () => {
    await withFixture(
      {
        'packages/pkg/base.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          extends: './base.json',
          files: [],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        expect(
          parseProject(fixture.config, generatedConfigPath!).fileNames.map(
            normalizeAbsolutePath,
          ),
        ).toContain(fixture.path('packages/pkg/src/index.ts'));
        expect(
          result.manifest.checkers.tsc?.sourceToDts[
            'packages/pkg/tsconfig.json'
          ],
        ).toBeDefined();
        const generatedConfig = JSON.parse(
          await readFile(generatedConfigPath!, 'utf8'),
        ) as { compilerOptions: Record<string, unknown> };
        expect(
          generatedConfig.compilerOptions.rewriteRelativeImportExtensions,
        ).toBeUndefined();
        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.json',
        ]);
      },
    );
  });

  it('keeps an explicit JSON effective root in auto-checker semantic preparation', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/src/data.json': '{"value":true}\n',
        'packages/pkg/tsconfig.json': filesConfig(['src/data.json'], {
          module: 'ESNext',
          moduleResolution: 'bundler',
          resolveJsonModule: true,
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const configPath = fixture.path('packages/pkg/tsconfig.json');
        const jsonPath = fixture.path('packages/pkg/src/data.json');

        expect(result.sourceToDts.get('tsc')?.get(configPath)).toBeDefined();
        expect(
          result.governedSources.get('tsc')?.get(configPath)?.ownedFileNames,
        ).toContain(jsonPath);
      },
    );
  });

  it('preserves explicitly configured typeRoots in generated declarations', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/custom-types/index.d.ts': 'declare const custom: true;\n',
        'packages/pkg/node_modules/placeholder/index.d.ts': 'export {};\n',
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            typeRoots: ['./custom-types'],
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        if (generatedConfigPath === undefined) return;

        expect(
          parseProject(fixture.config, generatedConfigPath).options.typeRoots,
        ).toEqual([fixture.path('packages/pkg/custom-types')]);
      },
    );
  });

  it('preserves the nearest inherited typeRoots without merging the chain', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/base-a.json': json({
          extends: './base-b.json',
        }),
        'packages/pkg/base-b.json': json({
          compilerOptions: {
            typeRoots: ['./base-b-types'],
          },
          extends: './root.json',
        }),
        'packages/pkg/base-b-types/index.d.ts': 'declare const baseB: true;\n',
        'packages/pkg/node_modules/placeholder/index.d.ts': 'export {};\n',
        'packages/pkg/root-types/index.d.ts': 'declare const root: true;\n',
        'packages/pkg/root.json': json({
          compilerOptions: {
            typeRoots: ['./root-types'],
          },
        }),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          extends: './base-a.json',
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        if (generatedConfigPath === undefined) return;

        expect(
          parseProject(fixture.config, generatedConfigPath).options.typeRoots,
        ).toEqual([fixture.path('packages/pkg/base-b-types')]);
      },
    );
  });

  it('keeps an explicitly empty typeRoots array disabled in generated declarations', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/node_modules/placeholder/index.d.ts': 'export {};\n',
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            typeRoots: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        if (generatedConfigPath === undefined) return;

        expect(
          parseProject(fixture.config, generatedConfigPath).options.typeRoots,
        ).toEqual([]);
      },
    );
  });

  it('orders standard @types roots before bare node_modules fallbacks', async () => {
    await withFixture(
      {
        'node_modules/@types/root/index.d.ts': 'export {};\n',
        'node_modules/root-package/index.d.ts': 'export {};\n',
        'packages/pkg/node_modules/@types/local/index.d.ts': 'export {};\n',
        'packages/pkg/node_modules/vite/client.d.ts': 'export {};\n',
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        if (generatedConfigPath === undefined) return;

        const generatedConfig = JSON.parse(
          await readFile(generatedConfigPath, 'utf8'),
        ) as { compilerOptions: { typeRoots?: string[] } };
        expect(
          generatedConfig.compilerOptions.typeRoots?.map((typeRoot) =>
            normalizeAbsolutePath(
              path.resolve(path.dirname(generatedConfigPath), typeRoot),
            ),
          ),
        ).toEqual([
          fixture.path('packages/pkg/node_modules/@types'),
          fixture.path('packages/pkg/node_modules'),
          fixture.path('node_modules/@types'),
          fixture.path('node_modules'),
        ]);
      },
    );
  });

  it('does not register a truly empty leaf as a generated project', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': examplePackageJson,
        'packages/pkg/tsconfig.json': json({
          files: [],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.json');

        expect(
          result.sourceToDts.get('tsc')?.has(sourceConfigPath) ?? false,
        ).toBe(false);
        expect(
          result.manifest.checkers.tsc?.sourceToDts[
            'packages/pkg/tsconfig.json'
          ],
        ).toBeUndefined();
      },
    );
  });

  it.each([undefined, false, true])(
    'preserves TS extension imports in declarations when rewriting is enabled and allowImportingTsExtensions is %s',
    async (allowImportingTsExtensions) => {
      await withFixture(
        {
          'packages/pkg/package.json': examplePackageJson,
          'packages/pkg/src/index.ts': "export { value } from './value.ts';\n",
          'packages/pkg/src/value.ts': 'export const value = 1;\n',
          'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts'], {
            allowImportingTsExtensions,
            lib: ['es5'],
            noEmit: true,
            rewriteRelativeImportExtensions: true,
          }),
        },
        async (fixture) => {
          const graph = await fixture.prepare();
          const generatedConfig = JSON.parse(
            await readFile(
              path.join(
                fixture.rootDir,
                '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
              ),
              'utf8',
            ),
          ) as {
            compilerOptions: {
              rewriteRelativeImportExtensions?: boolean;
            };
          };

          expect(
            generatedConfig.compilerOptions.rewriteRelativeImportExtensions,
          ).toBe(false);
          await runCheckerBuild(
            fixture.rootDir,
            graph.checkerEntries.get('tsc')!,
          );
          expect(
            await readGeneratedIndexDeclaration(fixture.path('.limina/dts')),
          ).toContain("export { value } from './value.ts';");
        },
      );
    },
  );

  it.each([
    ['Button.d.ts', 'Button.ts'],
    ['Button.d.ts', 'Button.tsx'],
    ['Button.d.mts', 'Button.mts'],
    ['Button.d.cts', 'Button.cts'],
    ['Button.vue.d.ts', 'Button.vue'],
  ])(
    'reverse-maps managed %s output to owned %s source',
    (declarationName, sourceName) => {
      const rootDirectory = path.join(process.cwd(), 'virtual-managed-source');
      const sourceFilePath = path.join(rootDirectory, 'src', sourceName);
      const lookup = createManagedOutputDeclarationLookup([
        {
          checkerName: 'test',
          extensions: ['.ts', '.tsx', '.mts', '.cts', '.vue'],
          outputOptions: {
            outDir: path.join(rootDirectory, 'dist'),
            rootDir: path.join(rootDirectory, 'src'),
          },
          ownedFileNames: [sourceFilePath],
          sourceConfigPath: path.join(rootDirectory, 'tsconfig.json'),
        },
      ]);

      const mappedSourcePath = toPortablePath(
        lookup.resolve(path.join(rootDirectory, 'dist', declarationName))!
          .mappedSourceFilePath,
      );
      expect(mappedSourcePath).toBe(toPortablePath(sourceFilePath));
    },
  );

  it('resolves nested managed outDirs, rejects conflicting matches, and computes stable lazy lookup identity', () => {
    const rootDirectory = path.join(process.cwd(), 'virtual-nested-managed');
    const sharedSource = path.join(rootDirectory, 'src', 'nested', 'mod.ts');
    const otherSource = path.join(rootDirectory, 'other', 'mod.ts');
    const nestedDeclaration = path.join(
      rootDirectory,
      'dist',
      'nested',
      'mod.d.ts',
    );

    const agreeing = createManagedOutputDeclarationLookup([
      {
        checkerName: 'vue-tsc',
        extensions: ['.ts', '.vue'],
        outputOptions: {
          outDir: path.join(rootDirectory, 'dist'),
          rootDir: path.join(rootDirectory, 'src'),
        },
        ownedFileNames: [sharedSource],
        sourceConfigPath: path.join(rootDirectory, 'tsconfig.json'),
      },
      {
        checkerName: 'tsc',
        extensions: ['.ts'],
        outputOptions: {
          outDir: path.join(rootDirectory, 'dist', 'nested'),
          rootDir: path.join(rootDirectory, 'src', 'nested'),
        },
        ownedFileNames: [sharedSource],
        sourceConfigPath: path.join(rootDirectory, 'tsconfig.json'),
      },
    ]);
    const resolved = agreeing.resolve(nestedDeclaration, 'tsc');
    expect(resolved?.checkerNames).toEqual(['tsc', 'vue-tsc']);
    expect(toPortablePath(resolved!.mappedSourceFilePath)).toBe(
      toPortablePath(sharedSource),
    );
    expect(managedOutputLookupIdentity(agreeing)).toBe(
      managedOutputLookupIdentity(agreeing),
    );

    const conflicting = createManagedOutputDeclarationLookup([
      {
        checkerName: 'tsc',
        extensions: ['.ts'],
        outputOptions: {
          outDir: path.join(rootDirectory, 'dist'),
          rootDir: path.join(rootDirectory, 'src'),
        },
        ownedFileNames: [sharedSource],
        sourceConfigPath: path.join(rootDirectory, 'tsconfig.json'),
      },
      {
        checkerName: 'tsgo',
        extensions: ['.ts'],
        outputOptions: {
          outDir: path.join(rootDirectory, 'dist', 'nested'),
          rootDir: path.join(rootDirectory, 'other'),
        },
        ownedFileNames: [otherSource],
        sourceConfigPath: path.join(rootDirectory, 'other', 'tsconfig.json'),
      },
    ]);
    expect(conflicting.resolve(nestedDeclaration, 'tsc')).toBeNull();
    expect(managedOutputLookupIdentity(conflicting)).not.toBe(
      managedOutputLookupIdentity(agreeing),
    );
  });

  it('omits an excluded overlap package from generated graph preparation', async () => {
    await withFixture(
      {
        'packages/app/package.json': json({
          name: '@example/app',
          private: true,
          scripts: {
            build: 'limina build tsconfig.lib.dts.json',
          },
        }),
        'packages/app/pnpm-workspace.yaml': 'packages: []\n',
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': solutionConfig([
          './tsconfig.lib.dts.json',
        ]),
        'packages/app/tsconfig.lib.dts.json': json({
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            module: 'ESNext',
            moduleResolution: 'bundler',
            outDir: './dist',
            rootDir: '.',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: {
              outDir: './dist',
              rootDir: '.',
            },
          },
        }),
      },
      async (fixture) => {
        (fixture.config.regions ??= {}).scope = {
          exclude: [
            {
              include: ['packages/app/**'],
              kind: 'workspace-package',
              reason: 'Nested app workspace is checked separately.',
            },
          ],
        };

        const result = await fixture.prepare();

        expect(JSON.stringify(result.manifest)).not.toContain('packages/app');
        expect(JSON.stringify(result.manifest)).not.toContain('@example/app');
      },
    );
  });

  it('uses auto checkers when regions.checkers is omitted', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: {},
        });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/pkg/tsconfig.json'],
            name: 'tsc',
          },
        ]);
        expect(Object.keys(result.manifest.checkers)).toEqual(['tsc']);
        expect(result.manifest.checkers.tsc?.sourceToDts).toMatchObject({
          'packages/pkg/tsconfig.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
        });
      },
    );
  });

  it('uses tsgo for ordinary auto scopes while keeping Vue scopes on vue-tsc', async () => {
    await withFixture(
      {
        'packages/native/src/index.ts': 'export const value = 1;\n',
        'packages/native/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/vue/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/vue/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*', 'src/**/*.vue'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: { useTsgo: true } });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/native/tsconfig.json'],
            name: 'tsgo',
          },
          {
            include: ['packages/vue/tsconfig.json'],
            name: 'vue-tsc',
          },
        ]);
        expect(Object.keys(result.manifest.checkers)).toEqual([
          'tsgo',
          'vue-tsc',
        ]);
      },
    );
  });

  it('rejects removed root limina metadata in an activated checker source config', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
          limina: 'runtime',
        }),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow(
          'root-level limina metadata is not part of the Limina 0.2.0 tsconfig contract',
        );
      },
    );
  });

  it('does not reject removed metadata in an unactivated tsconfig', async () => {
    await withFixture(
      {
        'packages/active/src/index.ts': 'export const value = 1;\n',
        'packages/active/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/inactive/tsconfig.unused.json': json({
          limina: 'runtime',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/active/tsconfig.json',
        ]);
        expect(JSON.stringify(result.manifest)).not.toContain(
          'tsconfig.unused.json',
        );
      },
    );
  });

  it('accepts current liminaOptions and unrelated root extensions on activated configs', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          customTool: {
            enabled: true,
          },
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: {
              outDir: './dist',
            },
          },
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.json',
        ]);
      },
    );
  });

  const nestedWorkspaceFiles = {
    'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
    'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
    'packages/a/fixture/tsconfig.json': tsConfig(['src/**/*.ts']),
    'packages/a/src/index.ts': 'export const value = 1;\n',
    'packages/a/tsconfig.json': tsConfig(['src/**/*.ts']),
  };

  it('does not let explicit checker discovery select nested region tsconfigs', async () => {
    await withFixture(nestedWorkspaceFiles, async (fixture) => {
      const result = await fixture.prepare({
        tsc: {
          include: ['**/tsconfig.json'],
        },
      });
      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/a/tsconfig.json',
      ]);
    });
  });

  it('does not let auto checker discovery select nested region tsconfig files', async () => {
    await withFixture(nestedWorkspaceFiles, async (fixture) => {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        regions: {},
      });

      expect(result.checkers).toMatchObject([
        {
          include: ['packages/a/tsconfig.json'],
          name: 'tsc',
        },
      ]);
      expect(JSON.stringify(result.manifest)).not.toContain(
        'packages/a/fixture',
      );
    });
  });

  it('resolves region-scoped auto checkers directly for checker-help discovery', async () => {
    await withFixture(
      {
        'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
        'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
        'packages/a/fixture/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
        'packages/a/src/index.ts': 'export const value = 1;\n',
        'packages/a/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const checkers = await resolveGeneratedGraphCheckers({
          ...fixture.config,
          regions: {},
        });
        expect(checkers).toMatchObject([
          {
            include: ['packages/a/tsconfig.json'],
            name: 'tsc',
          },
        ]);
      },
    );
  });

  it('reports cross-region references with boundary details', async () => {
    await withFixture(
      {
        'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
        'packages/a/fixture/tsconfig.lib.json': json({
          include: ['src/**/*.ts'],
        }),
        'packages/a/tsconfig.json': solutionConfig([
          './fixture/tsconfig.lib.json',
        ]),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow(
          /Referenced checker source config is outside activated workspace package regions:[\s\S]*boundary kind: workspace-root[\s\S]*packages\/a\/fixture/u,
        );
      },
    );
  });

  it('reports cross-region references with no matching boundary', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': json({
        name: '@example/a',
        private: true,
      }),
      'packages/a/tsconfig.json': solutionConfig([]),
    });
    const outsideRoot = `${fixture.rootDir}-outside`;

    try {
      const outsideConfigPath = path.join(outsideRoot, 'tsconfig.lib.json');
      await writeText(
        path.join(outsideRoot, 'src/index.ts'),
        'export const outside = 1;\n',
      );
      await writeText(outsideConfigPath, json({ include: ['src/**/*.ts'] }));
      const referenceConfig = solutionConfig([
        path.relative(
          path.join(fixture.rootDir, 'packages/a'),
          outsideConfigPath,
        ),
      ]);
      await writeText(
        path.join(fixture.rootDir, 'packages/a/tsconfig.json'),
        referenceConfig,
      );
      await expect(fixture.prepare()).rejects.toThrow(
        /Referenced checker source config is outside activated workspace package regions:[\s\S]*not owned by any current-run activated workspace package/u,
      );
    } finally {
      await rm(outsideRoot, { force: true, recursive: true });
      await fixture.cleanup();
    }
  });

  it('rejects generated graph imports across governance boundaries', async () => {
    await withFixture(
      {
        'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
        'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
        'packages/a/src/index.ts':
          "import { nested } from '../fixture/src/index';\nexport const value = nested;\n",
        'packages/a/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: {},
          }),
        ).rejects.toThrow('Generated graph import crosses governance boundary');
      },
    );
  });

  it('routes Vue auto scopes to vue-tsc', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.vue']),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const result = await fixture.prepare(
          { auto: {} },
          { importAnalysisContext: analysis.context },
        );

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/app/tsconfig.json'],
            name: 'vue-tsc',
          },
        ]);
        expect(Object.keys(result.manifest.checkers)).toEqual(['vue-tsc']);
        expect(result.manifest.checkers['vue-tsc']?.sourceToDts).toMatchObject({
          'packages/app/tsconfig.json':
            '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json',
        });
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    'unknown',
    'asset',
    'ambient',
    'noResolve',
    'augmentation',
  ] as const)(
    'respects compiler input proof for custom framework aliases: %s',
    async (mode) => {
      const hasCustomProfile = mode !== 'asset';
      const declaration =
        mode === 'ambient'
          ? 'declare module "@example/custom" { export const value: number; } declare const value: typeof import("@example/custom");'
          : mode === 'augmentation'
            ? 'export {}; declare module "@example/custom" { interface Added {} }'
            : undefined;
      await withFixture(
        {
          'packages/app/src/index.ts':
            declaration === undefined
              ? "import Component from '@example/custom'; export const value = Component;"
              : 'export const anchor = 1;',
          ...(declaration !== undefined && {
            'packages/app/src/ambient.d.ts': declaration,
          }),
          'packages/app/tsconfig.json': tsConfig(['src/**/*'], {
            preserveSymlinks: true,
            ...(mode === 'noResolve' && { noResolve: true }),
          }),
          'packages/custom/package.json': json({
            name: '@example/custom',
            type: 'module',
            exports: { '.': './src/App.md' },
          }),
          'packages/custom/src/index.ts': 'export const value = 1;',
          'packages/custom/src/App.md':
            '<script setup lang="ts">const value = 1;</script>',
          'packages/custom/tsconfig.json': json({
            compilerOptions: STANDARD_COMPILER_OPTIONS,
            include: ['src/**/*'],
            ...(hasCustomProfile && {
              vueCompilerOptions: { extensions: ['.vue', '.md'] },
            }),
          }),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();

          await linkWorkspacePackage(
            fixture.rootDir,
            'packages/app',
            'packages/custom',
            '@example/custom',
          );
          const result = fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          );
          if (mode === 'unknown')
            await expect(result).rejects.toThrow(
              'Pending supplemental target qualification unavailable',
            );
          else {
            const graph = await result;
            expect(graph.dependencyEdges).toEqual([]);
            expect(
              graph.checkers.find((checker) => checker.name === 'tsc')?.include,
            ).toContain('packages/app/tsconfig.json');
          }
          if (mode === 'unknown' || mode === 'asset')
            expect(
              analysis.resolveSupplementalImport.mock.results.some(
                (result) =>
                  result.value?.target ===
                  fixture.path(
                    'packages/app/node_modules/@example/custom/src/App.md',
                  ),
              ),
            ).toBe(true);
        },
      );
    },
  );

  it('selects Vue from configured custom extensions with or without matching files', async () => {
    await withFixture(
      {
        'packages/custom/src/App.md':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/custom/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*'],
          vueCompilerOptions: { extensions: ['.vue', '.md'] },
        }),
        'packages/hint/src/index.ts': 'export const value = 1;\n',
        'packages/hint/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*'],
          vueCompilerOptions: { extensions: ['.vue', '.md'] },
        }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const result = await fixture.prepare(
          { auto: {} },
          { importAnalysisContext: analysis.context },
        );
        const customConfigPath = fixture.path('packages/custom/tsconfig.json');
        const hintConfigPath = fixture.path('packages/hint/tsconfig.json');

        expect(result.checkers).toMatchObject([
          {
            include: [
              'packages/custom/tsconfig.json',
              'packages/hint/tsconfig.json',
            ],
            name: 'vue-tsc',
          },
        ]);
        expect(
          result.governedSources.get('vue-tsc')?.get(customConfigPath)
            ?.declarationFileNames,
        ).toEqual([fixture.path('packages/custom/src/App.md')]);
        expect(result.governedSources.get('vue-tsc')?.has(hintConfigPath)).toBe(
          true,
        );
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it('uses the owning leaf package root for framework imports in auto scopes', async () => {
    await withFixture(
      {
        'packages/app/package.json': json({
          dependencies: {
            ...readAstroTestToolchain(requireFromTest).dependencies,
          },
          name: '@fixture/app',
          private: true,
        }),
        'packages/app/src/Page.astro':
          '---\nimport value from "./value";\nvoid value;\n---\n',
        'packages/app/src/value.ts': `export default 1;
`,
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.astro']),
      },
      async (fixture) => {
        await linkAstroToolchain(path.join(fixture.rootDir, 'packages/app'));
        const result = await fixture.prepare({ auto: {} });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/app/tsconfig.json'],
            name: 'astro',
          },
        ]);
      },
      { astroToolchain: false },
    );
  });

  it.each([false, true])(
    'promotes TypeScript auto consumers that import Vue auto scopes: ambiguous=%s',
    async (ambiguous) => {
      await withFixture(
        {
          'packages/app/src/index.ts':
            "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
          'packages/app/tsconfig.json': tsConfig([
            'src/**/*.ts',
            ...(ambiguous ? ['src/**/*.astro', 'src/**/*.svelte'] : []),
          ]),
          'packages/theme/src/Theme.vue':
            '<script setup lang="ts">const value = 1;</script>\n',
          'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
          'packages/theme/tsconfig.json': tsConfig([
            'src/**/*',
            'src/**/*.vue',
          ]),
        },
        async (fixture) => {
          const caches = createProjectDependencyCaches();

          const result = await fixture.prepare(
            { auto: {} },
            { projectDependencyCaches: caches },
          );

          expect(result.checkers).toMatchObject([
            {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
              name: 'vue-tsc',
            },
          ]);
          expect(Object.keys(result.manifest.checkers)).toEqual(['vue-tsc']);
          expect(result.manifest.dependencyEdges).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                cacheReuse: 'reusable',
                fromChecker: 'vue-tsc',
                kind: 'declaration-provider',
                toChecker: 'vue-tsc',
              }),
            ]),
          );
          expect(
            result.manifest.checkers['vue-tsc']?.sourceToDts,
          ).toMatchObject({
            'packages/app/tsconfig.json':
              '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json',
            'packages/theme/tsconfig.json':
              '.limina/tsconfig/checkers/vue-tsc/projects/packages/theme/tsconfig.dts.json',
          });
          const appState = result.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          );
          expect(
            result.ownershipPlan.coloringInputs?.seeds.get(
              fixture.path('packages/app/tsconfig.json'),
            )?.localOwner,
          ).toEqual({ kind: 'pending' });
          expect(readFrameworkInferenceAmbiguities(caches)).toEqual(
            ambiguous
              ? [
                  {
                    sourceConfigPath: fixture.path(
                      'packages/app/tsconfig.json',
                    ),
                    checkers: ['astro', 'svelte-check'],
                  },
                ]
              : [],
          );
          expect(appState).toMatchObject({
            finalOwner: 'vue-tsc',
            frozenSemanticAuthority: {
              family: 'typescript',
              kind: 'locked',
            },
            semanticAuthority: {
              family: 'typescript',
              kind: 'locked',
            },
          });
        },
      );
    },
  );

  it.each([
    {
      ownership: 'Auto',
      checkers: { auto: {} },
      roots: ['packages/app/src/index.ts'],
      providers: ['packages/theme/tsconfig.json'],
      references: ['../theme/tsconfig.dts.json'],
    },
    {
      ownership: 'named Vue',
      checkers: {
        auto: {},
        'vue-tsc': { include: ['packages/app/tsconfig.json'] },
      },
      roots: ['packages/app/src/Widget.vue', 'packages/app/src/index.ts'],
      providers: ['packages/lib/tsconfig.json', 'packages/theme/tsconfig.json'],
      references: ['../lib/tsconfig.dts.json', '../theme/tsconfig.dts.json'],
    },
  ])(
    'uses roots selected before Vue build ownership for $ownership',
    async ({ checkers, roots, providers, references }) => {
      const compilerOptions = {
        ...STANDARD_COMPILER_OPTIONS,
        noLib: true,
      };
      await withFixture(
        {
          'packages/app/src/Widget.vue':
            '<script setup lang="ts">import { lib } from "../../lib/src/index.js"; void lib;</script>',
          'packages/app/src/index.ts':
            'export { theme } from "../../theme/src/index.js";',
          'packages/app/tsconfig.json': json({
            compilerOptions,
            include: ['src/**/*'],
          }),
          'packages/lib/src/index.ts': 'export const lib = 1;',
          'packages/lib/tsconfig.json': json({
            compilerOptions,
            include: ['src/**/*.ts'],
          }),
          'packages/theme/src/Theme.vue': '<template>Theme</template>',
          'packages/theme/src/index.ts': 'export const theme = 1;',
          'packages/theme/tsconfig.json': json({
            compilerOptions,
            include: ['src/**/*', 'src/**/*.vue'],
          }),
        },
        async (fixture) => {
          const appConfig = 'packages/app/tsconfig.json';
          const declaration =
            '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json';
          const result = await prepareGeneratedTsconfigGraph({
            ...fixture.config,
            regions: { ...fixture.config.regions, checkers },
          });

          expect(
            result.manifest.checkers['vue-tsc']?.sourceToDts[appConfig],
          ).toBe(declaration);
          const declarationPath = fixture.path(declaration);
          const generatedConfig: unknown = JSON.parse(
            await readFile(declarationPath, 'utf8'),
          );
          expect(generatedConfig).toMatchObject({
            files: toPortableRelativePaths(
              path.dirname(declarationPath),
              roots.map((file) => fixture.path(file)),
            ),
            include: [],
            references: references.map((target) => ({ path: target })),
          });
          expect(
            result.manifest.dependencyEdges
              .filter((edge) => edge.fromConfig === appConfig)
              .map(({ kind, toConfig }) => ({ kind, toConfig }))
              .sort((left, right) =>
                compareCodeUnits(left.toConfig, right.toConfig),
              ),
          ).toEqual(
            providers.map((toConfig) => ({
              kind: 'declaration-provider',
              toConfig,
            })),
          );
        },
      );
    },
  );

  it('preserves a selected leaf and its implicit reference when inherited inputs freeze to no roots', async () => {
    await withFixture(
      {
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/base.json': json({
          include: ['src/**/*'],
        }),
        'packages/app/tsconfig.lib.json': json({
          extends: './base.json',
          liminaOptions: {
            implicitRefs: [{ path: '../theme', reason: 'Theme declarations' }],
          },
        }),
        'packages/app/src/Widget.vue':
          '<script setup lang="ts">import { lib } from "../../lib/src/index.js"; void lib;</script>',
        'packages/lib/tsconfig.json': json({ include: ['src/**/*.ts'] }),
        'packages/lib/src/index.ts': 'export const lib = 1;',
        'packages/theme/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.vue'],
        }),
        'packages/theme/src/Theme.vue': '<template>Theme</template>',
      },
      async (fixture) => {
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: { ...fixture.config.regions, checkers: { auto: {} } },
        });
        const leaf = graph.sourceToDts
          .get('vue-tsc')
          ?.get(fixture.path('packages/app/tsconfig.lib.json'));
        expect(leaf).toBeDefined();
        expect(JSON.parse(await readFile(leaf!, 'utf8'))).toMatchObject({
          files: [],
          include: [],
          references: [{ path: '../theme/tsconfig.dts.json' }],
        });
      },
    );
  });

  it('promotes TypeScript auto consumers transitively through dependency chains', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { sharedValue } from '../../shared/src/index';\nexport const value = sharedValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/shared/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const sharedValue = themeValue;\n",
        'packages/shared/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme/src/Theme.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.vue']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });

        expect(result.checkers).toMatchObject([
          {
            include: [
              'packages/app/tsconfig.json',
              'packages/shared/tsconfig.json',
              'packages/theme/tsconfig.json',
            ],
            name: 'vue-tsc',
          },
        ]);
        expect(Object.keys(result.manifest.checkers)).toEqual(['vue-tsc']);
        expect(result.manifest.dependencyEdges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              cacheReuse: 'reusable',
              fromChecker: 'vue-tsc',
              kind: 'declaration-provider',
              toChecker: 'vue-tsc',
            }),
          ]),
        );
        for (const projectPath of ['packages/app', 'packages/shared']) {
          const state = result.ownershipPlan.typeConfigs.get(
            fixture.path(projectPath, 'tsconfig.json'),
          );
          expect(state).toMatchObject({
            finalOwner: 'vue-tsc',
            frozenSemanticAuthority: {
              family: 'typescript',
              kind: 'locked',
            },
            semanticAuthority: {
              family: 'typescript',
              kind: 'locked',
            },
          });
        }
      },
    );
  });

  it('keeps an explicit solution closure authoritative during dependency analysis', async () => {
    await withFixture(
      {
        'packages/svelte/src/Page.svelte': '<h1>Svelte</h1>\n',
        'packages/svelte/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
        'packages/domain/src/client.ts':
          "import '../../svelte/src/Page.svelte';\nexport const client = true;\n",
        'packages/domain/src/server.ts': 'export const server = true;\n',
        'packages/domain/tsconfig.client.json': tsConfig(['src/client.ts']),
        'packages/domain/tsconfig.json': solutionConfig([
          './tsconfig.client.json',
          './tsconfig.server.json',
        ]),
        'packages/domain/tsconfig.server.json': tsConfig(['src/server.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          'svelte-check': {
            include: ['packages/domain/tsconfig.json'],
          },
        });
        expect(result.manifest.ownership.configs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              config: 'packages/domain/tsconfig.client.json',
              owner: 'svelte-check',
            }),
            expect.objectContaining({
              config: 'packages/domain/tsconfig.server.json',
              owner: 'svelte-check',
            }),
          ]),
        );
      },
    );
  });

  it('locks an explicit owner through nested default solutions to a named terminal config', async () => {
    await withFixture(
      {
        'packages/app/tsconfig.json': solutionConfig(['../lib/tsconfig.json']),
        'packages/lib/src/page.astro': '<h1>Astro</h1>\n',
        'packages/lib/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/lib/tsconfig.lib.json': json({
          include: ['src/**/*', 'src/**/*.astro'],
        }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const result = await fixture.prepare(
          {
            astro: {
              include: ['packages/app/tsconfig.json'],
            },
          },
          { importAnalysisContext: analysis.context },
        );

        expect(result.manifest.ownership.configs).toContainEqual(
          expect.objectContaining({
            config: 'packages/lib/tsconfig.lib.json',
            owner: 'astro',
          }),
        );
        expect(result.manifest.checkers.astro?.sourceToDts).toBeUndefined();
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it('keeps the Native owner when importing two framework families', async () => {
    await withFixture(
      {
        'packages/astro/src/Page.astro': '<h1>Astro</h1>\n',
        'packages/astro/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.astro'],
        }),
        'packages/consumer/src/index.ts': [
          "import '../../svelte/src/App.svelte';",
          "import '../../astro/src/Page.astro';",
          'export const value = true;',
          '',
        ].join('\n'),
        'packages/consumer/tsconfig.json': tsConfig(['src/**/*.ts'], {
          noResolve: true,
        }),
        'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/svelte/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} })),
        ).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'tsc',
              include: ['packages/consumer/tsconfig.json'],
            }),
          ]),
        );
      },
    );
  });

  it('keeps the Native owner in reverse framework import order', async () => {
    await withFixture(
      {
        'packages/astro/src/Page.astro': '<h1>Astro</h1>\n',
        'packages/astro/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.astro'],
        }),
        'packages/consumer/src/index.ts': [
          "import '../../astro/src/Page.astro';",
          "import '../../svelte/src/App.svelte';",
          'export const value = true;',
          '',
        ].join('\n'),
        'packages/consumer/tsconfig.json': tsConfig(['src/**/*.ts'], {
          noResolve: true,
        }),
        'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/svelte/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} }), {
            importAnalysisContext: analysis.context,
          }),
        ).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'tsc',
              include: ['packages/consumer/tsconfig.json'],
            }),
          ]),
        );
        expect(
          analysis.resolveSupplementalImport.mock.calls.map(
            ([request]) => request.specifier,
          ),
        ).toEqual(
          expect.arrayContaining([
            '../../astro/src/Page.astro',
            '../../svelte/src/App.svelte',
          ]),
        );
      },
    );
  });

  it('projects nested shared solutions into independent checker roots and retains empty containers', async () => {
    await withFixture(
      {
        'packages/a/tsconfig.json': json({
          include: [],
          references: [
            { path: '../b' },
            { path: '../d/tsconfig.lib.json' },
            { path: '../e' },
            { path: '../b' },
          ],
        }),
        'packages/b/tsconfig.json': json({
          include: [],
          references: [{ path: '../c/tsconfig.lib.json' }],
        }),
        'packages/s/tsconfig.json': json({
          include: [],
          references: [{ path: '../c/tsconfig.lib.json' }],
        }),
        'packages/e/tsconfig.json': json({ include: [], references: [] }),
        'packages/c/tsconfig.lib.json': json({
          include: ['src/**/*', 'src/**/*.vue'],
        }),
        'packages/c/src/App.vue':
          '<script setup lang="ts">const value = 1;</script><template>{{value}}</template>',
        'packages/d/tsconfig.lib.json': json({ include: ['src/**/*.ts'] }),
        'packages/d/src/index.ts': 'export const value = 1;',
      },
      async (fixture) => {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: { checkers: { auto: {} } },
        });
        expect(
          result.ownershipPlan.solutions.get(
            fixture.path('packages/a/tsconfig.json'),
          )?.sourceConfigPaths,
        ).toEqual([
          fixture.path('packages/c/tsconfig.lib.json'),
          fixture.path('packages/d/tsconfig.lib.json'),
        ]);
        expect(result.manifest.ownership.solutions).toContainEqual({
          config: 'packages/e/tsconfig.json',
          sources: [],
          checkers: [],
        });
        for (const [checker, source] of [
          ['tsc', 'd'],
          ['vue-tsc', 'c'],
        ] as const) {
          const entry = result.checkerEntries.get(checker)!;
          const references = JSON.parse(
            result.generatedFiles.get(entry)!,
          ).references;
          expect(references).toHaveLength(1);
          expect(references[0].path).toContain(
            `packages/${source}/tsconfig.lib.dts.json`,
          );
          expect(result.governedSources.get(checker)?.size).toBe(1);
          expect(
            result.sourceToBuild
              .get(checker)
              ?.has(fixture.path('packages/a/tsconfig.json')),
          ).toBe(true);
        }
        expect(result.dependencyEdges).toEqual([]);
      },
    );
  });

  it('retains an entirely empty selected solution without a checker owner or build entry', async () => {
    await withFixture(
      {
        'packages/empty/tsconfig.json': json({ include: [], references: [] }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        expect(result.manifest.ownership.solutions).toEqual([
          {
            config: 'packages/empty/tsconfig.json',
            sources: [],
            checkers: [],
            declaredChecker: 'tsc',
          },
        ]);
        expect(result.checkerEntries.size).toBe(0);
        expect(result.governedSources.size).toBe(0);
      },
    );
  });

  it('isolates framework ownership across overlapping solutions with a shared source', async () => {
    await withFixture(
      {
        'packages/a/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/a/tsconfig.lib.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
        'packages/b/src/index.ts': 'export const value = true;\n',
        'packages/b/tsconfig.lib.json': json({ include: ['src/**/*.ts'] }),
        'packages/s1/tsconfig.json': solutionConfig([
          '../a/tsconfig.lib.json',
          '../shared/tsconfig.lib.json',
        ]),
        'packages/s2/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
          '../b/tsconfig.lib.json',
        ]),
        'packages/shared/src/index.ts': 'export const shared = true;\n',
        'packages/shared/tsconfig.lib.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        expect(result.manifest.ownership.configs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              config: 'packages/b/tsconfig.lib.json',
              owner: 'tsc',
            }),
            expect.objectContaining({
              config: 'packages/shared/tsconfig.lib.json',
              owner: 'tsc',
            }),
          ]),
        );
        expect(
          new Set(
            result.manifest.ownership.solutions.flatMap(
              ({ checkers }) => checkers,
            ),
          ),
        ).toEqual(new Set(['svelte-check', 'tsc']));
      },
    );
  });

  it('uses one vue-tsc owner across a Vue declaration component', async () => {
    await withFixture(
      {
        'packages/provider/src/index.ts': 'export const value = true;\n',
        'packages/provider/tsconfig.json': json({ include: ['src/**/*.ts'] }),
        'packages/vue/src/App.vue': [
          '<script setup lang="ts">',
          "import { value } from '../../provider/src/index';",
          'void value;',
          '</script>',
          '',
        ].join('\n'),
        'packages/vue/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.vue'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        expect(result.checkers).toMatchObject([
          {
            include: [
              'packages/provider/tsconfig.json',
              'packages/vue/tsconfig.json',
            ],
            name: 'vue-tsc',
          },
        ]);
        const providerState = result.ownershipPlan.typeConfigs.get(
          fixture.path('packages/provider/tsconfig.json'),
        );
        const vueState = result.ownershipPlan.typeConfigs.get(
          fixture.path('packages/vue/tsconfig.json'),
        );
        expect(providerState).toMatchObject({
          finalOwner: 'vue-tsc',
          frozenSemanticAuthority: {
            family: 'typescript',
            kind: 'locked',
          },
          semanticAuthority: {
            family: 'typescript',
            kind: 'locked',
          },
        });
        expect(vueState).toMatchObject({
          finalOwner: 'vue-tsc',
          frozenSemanticAuthority: { family: 'vue', kind: 'locked' },
          semanticAuthority: { family: 'vue', kind: 'locked' },
        });
      },
    );
  });

  it('keeps a resolved framework source relation despite an ambient module declaration', async () => {
    await withFixture(
      {
        'packages/consumer/src/framework.d.ts': `declare module '*.svelte' { const component: unknown; export default component; }
`,
        'packages/consumer/src/index.ts':
          "import Component from '../../svelte/src/App.svelte';\nexport const value = Component;\n",
        'packages/consumer/tsconfig.json': json({ include: ['src/**/*'] }),
        'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/svelte/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const checkers = await resolveGeneratedGraphCheckers(
          fixture.withCheckers({ auto: {} }),
          { importAnalysisContext: analysis.context },
        );
        expect(checkers).toMatchObject([
          { include: ['packages/svelte/tsconfig.json'], name: 'svelte-check' },
          { include: ['packages/consumer/tsconfig.json'], name: 'tsc' },
        ]);
        expect(analysis.resolveSupplementalImport).toHaveBeenCalledWith(
          expect.objectContaining({
            specifier: '../../svelte/src/App.svelte',
            importer: fixture.path('packages/consumer/src/index.ts'),
          }),
        );
      },
    );
  });

  it('respects a physical declaration support input as a framework domain boundary', async () => {
    await withFixture(
      {
        'packages/consumer/src/index.ts':
          "import Component from '../../svelte/src/App.svelte';\nexport const value = Component;\n",
        'packages/consumer/tsconfig.json': tsConfig(['src/**/*.ts'], {
          allowArbitraryExtensions: true,
        }),
        'packages/svelte/src/App.d.svelte.ts': `declare const component: unknown;
export default component;
`,
        'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/svelte/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        await expect(
          fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          ),
        ).rejects.toThrow('has no provider with checker tsc');
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    {
      checker: 'astro',
      extension: 'astro',
    },
    {
      checker: 'svelte-check',
      extension: 'svelte',
    },
  ] as const)(
    'keeps an explicit $checker owner without manufacturing raw framework target evidence',
    async ({ checker, extension }) => {
      await withFixture(
        {
          'packages/consumer/src/index.ts': `import '../../provider/src/Component.${extension}';\nexport const value = true;\n`,
          'packages/consumer/tsconfig.json': json({
            include: ['src/**/*.ts'],
          }),
          [`packages/provider/src/Component.${extension}`]:
            '<h1>Framework</h1>\n',
          'packages/provider/tsconfig.json': json({ include: ['src/**/*'] }),
        },
        async (fixture) => {
          const result = await fixture.prepare({
            [checker]: {
              include: ['packages/consumer/tsconfig.json'],
            },
          });
          expect(result.manifest.ownership.configs).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                config: 'packages/consumer/tsconfig.json',
                owner: checker,
              }),
            ]),
          );
          expect(
            result.ownershipPlan.dependencyFacts.filter(
              (fact) =>
                fact.consumerConfigPath ===
                fixture.path('packages/consumer/tsconfig.json'),
            ),
          ).toEqual([]);
          expect(result.dependencyEdges).toEqual([]);
        },
      );
    },
  );

  it.each([
    {
      checker: 'vue-tsc',
      extension: 'svelte',
    },
    {
      checker: 'astro',
      extension: 'svelte',
    },
    {
      checker: 'svelte-check',
      extension: 'astro',
    },
  ] as const)(
    'does not use dependency requirements to recolor an explicit $checker consumer',
    async ({ checker, extension }) => {
      await withFixture(
        {
          'packages/consumer/src/index.ts': `import '../../provider/src/Component.${extension}';\nexport const value = true;\n`,
          'packages/consumer/tsconfig.json': json({
            include: ['src/**/*.ts'],
          }),
          [`packages/provider/src/Component.${extension}`]:
            '<h1>Framework</h1>\n',
          'packages/provider/tsconfig.json': json({ include: ['src/**/*'] }),
        },
        async (fixture) => {
          const checkers = await resolveGeneratedGraphCheckers(
            fixture.withCheckers({
              [checker]: {
                include: ['packages/consumer/tsconfig.json'],
              },
            }),
          );
          expect(checkers).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                include: ['packages/consumer/tsconfig.json'],
                name: checker,
              }),
            ]),
          );
        },
      );
    },
  );

  it('reports unknown qualification for a framework file excluded from its nearby config', async () => {
    await withFixture(
      {
        'packages/consumer/src/index.ts':
          "import '../../svelte/misc/Test.svelte';\nexport const value = true;\n",
        'packages/consumer/tsconfig.json': json({ include: ['src/**/*.ts'] }),
        'packages/svelte/misc/Test.svelte': '<h1>Excluded</h1>\n',
        'packages/svelte/src/App.svelte': '<h1>Included</h1>\n',
        'packages/svelte/tsconfig.json': json({
          exclude: ['misc/**/*'],
          include: ['src/**/*', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} })),
        ).rejects.toThrow(
          /Pending supplemental target qualification unavailable:.*\(uncovered\)/u,
        );
      },
    );
  });

  it('rejects a physical framework target with multiple actual memberships', async () => {
    await withFixture(
      {
        'packages/consumer/src/index.ts':
          "import '../../shared/src/App.svelte';\nexport const value = true;\n",
        'packages/consumer/tsconfig.json': json({ include: ['src/**/*.ts'] }),
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.one.json',
        ]),
        'packages/shared/src/App.svelte': '<h1>Shared</h1>\n',
        'packages/shared/tsconfig.one.json': json({
          include: ['src/**/*.svelte'],
        }),
        'packages/shared/tsconfig.two.json': json({
          include: ['src/**/*.svelte'],
        }),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.two.json',
        ]),
      },
      async (fixture) => {
        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} })),
        ).rejects.toThrow(
          'Pending framework target has ambiguous effective membership',
        );
      },
    );
  });

  it('keeps TypeScript-only auto scopes under tsc', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { sharedValue } from '../../shared/src/index';\nexport const value = sharedValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/shared/src/index.ts': 'export const sharedValue = 1;\n',
        'packages/shared/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const result = await fixture.prepare(
          { auto: {} },
          { importAnalysisContext: analysis.context },
        );

        expect(result.checkers).toMatchObject([
          {
            include: [
              'packages/app/tsconfig.json',
              'packages/shared/tsconfig.json',
            ],
            name: 'tsc',
          },
        ]);
        expect(Object.keys(result.manifest.checkers)).toEqual(['tsc']);
        expect(result.manifest.dependencyEdges).toMatchObject([
          {
            cacheReuse: 'reusable',
            fromChecker: 'tsc',
            kind: 'declaration-provider',
            toChecker: 'tsc',
          },
        ]);
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it('keeps a query specifier out of Oxc ownership discovery without calling it a resource', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import './theme.css?inline';\nexport const value = true;\n",
        'packages/app/src/theme.css': ':root { color: red; }\n',
        'packages/app/tsconfig.json': json({ include: ['src/**/*.ts'] }),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} }), {
            importAnalysisContext: analysis.context,
          }),
        ).resolves.toMatchObject([
          { include: ['packages/app/tsconfig.json'], name: 'tsc' },
        ]);
        expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    { ambient: true, specifier: '../../b/src/foo.ts?raw' },
    { ambient: false, specifier: '../../b/src/foo.ts?unknown' },
    { ambient: false, specifier: '../../b/src/foo.ts#fragment' },
  ])(
    'accepts only the checker result for $specifier (ambient=$ambient) and never recovers foo.ts',
    async ({ ambient, specifier }) => {
      await withFixture(
        {
          'packages/a/src/index.ts': `import raw from '${specifier}';\nexport const value = raw;\n`,
          ...(ambient && {
            'packages/a/src/env.d.ts': `declare module '*?raw' { const value: string; export default value; }
`,
          }),
          'packages/a/tsconfig.json': tsConfig(['src/**/*']),
          // The physical base file exists and is governed by another project.
          'packages/b/src/foo.ts': 'export const value = 1;\n',
          'packages/b/tsconfig.json': tsConfig(['src/**/*.ts']),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();

          const result = await fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          );
          const requests = result.dependencyAnalysis?.nativeEvidence
            ?.map(observed)
            .flatMap(({ snapshot }) => snapshot.requests);
          expect(requests).toContainEqual(
            expect.objectContaining({
              specifier,
            }),
          );
          expect(result.dependencyEdges).toEqual([]);
          expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each(
    ['svelte', 'vue', 'astro'].flatMap((extension) =>
      ['?x', `#part/../Widget.${extension}`].map((suffix) => ({
        extension,
        suffix,
      })),
    ),
  )(
    'does not rescue a $extension component with $suffix through Oxc or the filesystem',
    async ({ extension, suffix }) => {
      await withFixture(
        {
          'packages/consumer/src/index.ts': `import Widget from '../../provider/src/Widget.${extension}${suffix}';\nexport const value = Widget;\n`,
          'packages/consumer/tsconfig.json': tsConfig(['src/**/*.ts']),
          [`packages/provider/src/Widget.${extension}`]: '<div />',
          'packages/provider/tsconfig.json': tsConfig(['src/**/*']),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();

          const result = await fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          );
          expect(
            result.ownershipPlan.typeConfigs.get(
              fixture.path('packages/consumer/tsconfig.json'),
            )?.finalOwner,
          ).toBe('tsc');
          const requests = result.dependencyAnalysis?.nativeEvidence
            ?.map(observed)
            .flatMap(({ snapshot }) => snapshot.requests);
          expect(requests).toContainEqual(
            expect.objectContaining({
              specifier: `../../provider/src/Widget.${extension}${suffix}`,
            }),
          );
          expect(result.dependencyEdges).toEqual([]);
          expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each(['../../b/src/theme.css', 'theme.css?raw', 'theme.css#fragment'])(
    'keeps a checker-proven compiler relation for %s regardless of runtime classification',
    async (specifier) => {
      await withFixture(
        {
          // TypeScript resolves every request to theme.css.ts. Runtime inspection
          // sees either a missing plain resource or unsupported query semantics.
          'packages/a/src/index.ts': `import { theme } from '${specifier}';\nexport const value = theme;\n`,
          'packages/a/tsconfig.json': tsConfig(['src/**/*.ts'], {
            paths: { [specifier]: ['../b/src/theme.css.ts'] },
          }),
          'packages/b/src/theme.css.ts': 'export const theme = "dark";\n',
          'packages/b/tsconfig.json': tsConfig(['src/**/*.ts']),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();

          const result = await fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          );
          expect(
            result.ownershipPlan.dependencyFacts.find(
              (fact) =>
                fact.consumerConfigPath ===
                fixture.path('packages/a/tsconfig.json'),
            ),
          ).toMatchObject({
            physicalTargetPath: fixture.path('packages/b/src/theme.css.ts'),
            physicalTargetProvenance: 'checker-source',
            referenceRequirement: {
              kind: 'compiler-membership',
              targetFileName: fixture.path('packages/b/src/theme.css.ts'),
            },
          });
          expect(result.dependencyEdges).toMatchObject([
            {
              fromConfigPath: fixture.path('packages/a/tsconfig.json'),
              kind: 'declaration-provider',
              toConfigPath: fixture.path('packages/b/tsconfig.json'),
            },
          ]);
          expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
        },
      );
    },
  );

  it('rejects an Oxc ordinary TypeScript target as framework ownership evidence', async () => {
    await withFixture(
      {
        'packages/consumer/src/index.ts':
          "import './not-resolved-by-typescript';\nexport const value = true;\n",
        'packages/consumer/tsconfig.json': json({ include: ['src/**/*.ts'] }),
        'packages/vue/src/App.vue': [
          '<script setup lang="ts">',
          "import { ordinary } from './ordinary';",
          'void ordinary;',
          '</script>',
          '<template><div /></template>',
        ].join('\n'),
        'packages/vue/src/ordinary.ts': 'export const ordinary = true;\n',
        'packages/vue/tsconfig.json': json({
          include: ['src/**/*', 'src/**/*.vue'],
        }),
      },
      async (fixture) => {
        const base = createImportAnalysisContext();
        const ordinaryTarget = fixture.path('packages/vue/src/ordinary.ts');
        const resolveOxcImport = vi.fn(
          (request: SupplementalResolutionRequest) => ({
            state: 'resolved' as const,
            target: ordinaryTarget,
            requestId: request.requestId,
            contextId: request.contextId,
            profile: 'test-ordinary-target',
            resolver: 'test-ordinary-target',
          }),
        );

        await expect(
          resolveGeneratedGraphCheckers(fixture.withCheckers({ auto: {} }), {
            importAnalysisContext: {
              ...base,
              resolveSupplementalImport: resolveOxcImport,
            },
          }),
        ).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              include: ['packages/consumer/tsconfig.json'],
              name: 'tsc',
            }),
            expect.objectContaining({
              include: ['packages/vue/tsconfig.json'],
              name: 'vue-tsc',
            }),
          ]),
        );
        expect(resolveOxcImport).toHaveBeenCalledTimes(1);
      },
    );
  });

  it('classifies solution-style auto scopes from referenced leaves', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/tsconfig.lib.json': tsConfig([
          'src/**/*',
          'src/**/*.vue',
        ]),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/app/tsconfig.json'],
            name: 'vue-tsc',
          },
        ]);
        expect(result.manifest.checkers['vue-tsc']?.sourceToDts).toMatchObject({
          'packages/app/tsconfig.lib.json':
            '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.lib.dts.json',
        });
      },
    );
  });

  it('classifies an empty include solution from its checker-resolved file set', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': json({
          include: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/app/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/app/tsconfig.lib.json',
        ]);
      },
    );
  });

  it('reports missing, non-tsconfig, and out-of-region solution membership targets', async () => {
    const leaf = filesConfig(['src/index.ts'], { noLib: true, types: [] });
    await withFixture(
      {
        '.limina/artifacts/tsconfig.dts.json': leaf,
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './missing',
          './project.json',
          '../../.limina/artifacts/tsconfig.dts.json',
        ]),
        'packages/app/tsconfig.lib.json': leaf,
        'packages/app/project.json': leaf,
      },
      async (fixture) => {
        const expectedIssues = [
          expect.objectContaining({
            code: 'LIMINA_GRAPH_PREPARE_FAILED',
            filePath: 'packages/app/tsconfig.json',
            title: expect.stringContaining(
              'packages/app/missing/tsconfig.json',
            ),
          }),
          expect.objectContaining({
            code: 'LIMINA_GRAPH_PREPARE_FAILED',
            filePath: 'packages/app/tsconfig.json',
            title: expect.stringContaining('packages/app/project.json'),
          }),
          expect.objectContaining({
            code: 'LIMINA_GRAPH_PREPARE_FAILED',
            detailLines: expect.arrayContaining([
              expect.stringContaining('.limina/artifacts/tsconfig.dts.json'),
            ]),
            title:
              'Referenced checker source config is outside activated workspace package regions',
          }),
        ];

        await expect(fixture.prepare({ auto: {} })).rejects.toMatchObject({
          issues: expect.arrayContaining(expectedIssues),
        });
        expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
      },
    );
  });

  it('governs user-authored named source leaves using build, dts, base, and check suffixes', async () => {
    const leaf = (file: string) =>
      filesConfig([file], {
        ...STANDARD_COMPILER_OPTIONS,
        noLib: true,
        types: [],
      });
    await withFixture(
      {
        'packages/app/src/build.ts': 'export const build = 1;\n',
        'packages/app/src/dts.ts': 'export const dts = 2;\n',
        'packages/app/src/base.ts': 'export const base = 3;\n',
        'packages/app/src/check.ts': 'export const check = 4;\n',
        'packages/app/tsconfig.build.json': leaf('src/build.ts'),
        'packages/app/tsconfig.dts.json': leaf('src/dts.ts'),
        'packages/app/tsconfig.base.json': leaf('src/base.ts'),
        'packages/app/tsconfig.check.json': leaf('src/check.ts'),
        'packages/app/tsconfig.json': solutionConfig([
          './tsconfig.build.json',
          './tsconfig.dts.json',
          './tsconfig.base.json',
          './tsconfig.check.json',
        ]),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const tscSources = result.sourceToDts.get('tsc');
        expect(
          [...(tscSources?.keys() ?? [])]
            .map((item) => toRelativePath(fixture.rootDir, item))
            .sort(compareCodeUnits),
        ).toEqual([
          'packages/app/tsconfig.base.json',
          'packages/app/tsconfig.build.json',
          'packages/app/tsconfig.check.json',
          'packages/app/tsconfig.dts.json',
        ]);
        const buildDtsPath = tscSources?.get(
          fixture.path('packages/app/tsconfig.build.json'),
        );
        const dtsDtsPath = tscSources?.get(
          fixture.path('packages/app/tsconfig.dts.json'),
        );
        expect(toRelativePath(fixture.rootDir, buildDtsPath!)).toBe(
          '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.build.dts.json',
        );
        expect(toRelativePath(fixture.rootDir, dtsDtsPath!)).toBe(
          '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.dts.json',
        );
      },
    );
  });

  it('rejects a named TypeScript solution reached through a default entry', async () => {
    await withFixture(
      {
        'packages/app/tsconfig.json': solutionConfig([
          './tsconfig.solution.json',
        ]),
        'packages/app/tsconfig.solution.json': solutionConfig([
          './tsconfig.lib.json',
        ]),
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(fixture.prepare({ auto: {} })).rejects.toThrow(
          'Source typecheck config declares project references',
        );
      },
    );
  });

  it('deduplicates source project-reference problems when a leaf is reached both directly and via a solution', async () => {
    await withFixture(
      {
        'packages/app/tsconfig.json': solutionConfig(['./leaf']),
        'packages/app/leaf/src/index.ts': 'export const value = 1;\n',
        'packages/app/leaf/tsconfig.json': json({
          compilerOptions: { ...STANDARD_COMPILER_OPTIONS, noLib: true },
          include: ['src/**/*.ts'],
          references: [],
        }),
      },
      async (fixture) => {
        let caught: unknown;
        try {
          await fixture.prepare({ auto: {} });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(LiminaStructuredError);
        const issues = (caught as LiminaStructuredError).issues;
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({
          code: 'LIMINA_GRAPH_PREPARE_FAILED',
          filePath: 'packages/app/leaf/tsconfig.json',
          title: 'Source typecheck config declares project references',
        });
      },
    );
  });

  it('respects auto checker exclude for discovered entries', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/playground/src/index.ts': 'export const value = 1;\n',
        'packages/playground/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          auto: { exclude: ['packages/playground/tsconfig.json'] },
        });

        expect(result.checkers).toMatchObject([
          {
            exclude: [],
            include: ['packages/app/tsconfig.json'],
            name: 'tsc',
          },
        ]);
        expect(result.manifest.checkers.tsc?.sourceToDts).toEqual({
          'packages/app/tsconfig.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json',
        });
      },
    );
  });

  it('does not apply auto checker entry exclude to solution references', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/tsconfig.test.json': tsConfig(['test/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          auto: { exclude: ['packages/pkg/tsconfig.test.json'] },
        });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.lib.json',
          'packages/pkg/tsconfig.test.json',
        ]);
        expect(result.manifest.checkers.tsc?.sourceToDts).toEqual({
          'packages/pkg/tsconfig.lib.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
          'packages/pkg/tsconfig.test.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.test.dts.json',
        });
      },
    );
  });

  it('keeps auto scopes whose referenced leaves match entry exclude', async () => {
    await withFixture(
      {
        'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.test.json']),
        'packages/pkg/tsconfig.test.json': tsConfig(['test/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          auto: { exclude: ['packages/pkg/tsconfig.test.json'] },
        });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/pkg/tsconfig.json'],
            name: 'tsc',
          },
        ]);
        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.test.json',
        ]);
      },
    );
  });

  it('does not exclude test configs in auto mode by default', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/tsconfig.test.json': tsConfig(['test/**/*.ts']),
      },
      async (fixture) => {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: {},
        });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.lib.json',
          'packages/pkg/tsconfig.test.json',
        ]);
      },
    );
  });

  it.each(['astro', 'svelte'] as const)(
    'assigns pure .%s auto scopes to one framework owner',
    async (family) => {
      await withFixture(
        {
          [`packages/app/src/App.${family}`]:
            '<script lang="ts">const value = 1;</script>\n',
          'packages/app/tsconfig.json': tsConfig([`src/**/*.${family}`]),
        },
        async (fixture) => {
          const analysis = createSpiedImportAnalysis();

          const result = await fixture.prepare(
            { auto: {} },
            { importAnalysisContext: analysis.context },
          );
          const sourceConfigPath = fixture.path('packages/app/tsconfig.json');

          const checkerName = family === 'astro' ? 'astro' : 'svelte-check';
          expect(result.checkers).toMatchObject([{ name: checkerName }]);
          expect(
            result.governedSources.get(checkerName)?.get(sourceConfigPath),
          ).toMatchObject({
            buildProjection: { kind: 'framework-checker' },
            frameworkCapabilities: [{ family, sourceConfigPath }],
            primaryCheckerName: checkerName,
          });
          expect(result.sourceToDts.get(checkerName)?.size ?? 0).toBe(0);
          expect(result.sourceToBuild.get(checkerName)?.size ?? 0).toBe(0);
          expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
        },
      );
    },
  );

  it('retains inherited Astro-file coverage under Native ownership', async () => {
    await withFixture(
      {
        'packages/app/base.json': tsConfig(['src/**/*.astro']),
        'packages/app/src/App.astro':
          '<script lang="ts">const value = 1;</script>\n',
        'packages/app/tsconfig.json': json({
          extends: './base.json',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/app/tsconfig.json');
        const component = fixture.path('packages/app/src/App.astro');

        expect(
          result.ownershipPlan.typeConfigs.get(sourceConfigPath),
        ).toMatchObject({
          finalOwner: 'tsc',
          frozenSemanticAuthority: { family: 'typescript', kind: 'locked' },
        });
        expect(
          result.governedSources.get('astro')?.has(sourceConfigPath) ?? false,
        ).toBe(false);
        expect(
          result.governedSources.get('tsc')?.get(sourceConfigPath)
            ?.ownedFileNames ?? [],
        ).not.toContain(component);
        expect(
          result.sourceConfigCoverage?.configurations.find(
            ({ configId }) => configId === sourceConfigPath,
          ),
        ).toMatchObject({
          state: 'enumerated',
          members: expect.arrayContaining([
            {
              lexicalPath: component,
              physical: expect.objectContaining({ state: 'verified' }),
            },
          ]),
        });
      },
    );
  });

  it('uses Native ownership when Astro hints exist only in an inherited config', async () => {
    await withFixture(
      {
        'packages/app/base.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            plugins: [{ name: '@astrojs/ts-plugin' }],
            strict: true,
            target: 'ES2023',
            types: ['astro/client'],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': json({
          extends: './base.json',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });

        expect(result.checkers).toMatchObject([
          {
            include: ['packages/app/tsconfig.json'],
            name: 'tsc',
          },
        ]);
      },
    );
  });

  it('reports a missing generated extends during resolved config discovery', async () => {
    await withFixture(
      {
        'packages/app/tsconfig.json': json({
          extends: './.astro/tsconfigs/strict.json',
        }),
      },
      async (fixture) => {
        let thrown: unknown;
        try {
          await fixture.prepare({ auto: {} });
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(LiminaStructuredError);
        expect(String(thrown)).toContain('.astro/tsconfigs/strict.json');
        expect((thrown as LiminaStructuredError).issues).toMatchObject([
          {
            code: 'LIMINA_GRAPH_PREPARE_FAILED',
          },
        ]);
      },
    );
  });
});
