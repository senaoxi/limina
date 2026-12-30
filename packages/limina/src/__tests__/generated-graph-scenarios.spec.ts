import type { ResolvedLiminaConfig } from '#config/runner';
import {
  createImportAnalysisContext,
  parseProject,
} from '#core/import-graph/context';
import { normalizeAbsolutePath } from '#utils/path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { LiminaStructuredError } from '../check-reporting/errors';
import { projectSupplementalPrerequisite } from '../core/build-graph/compilation-prerequisite';
import { readFrameworkInferenceAmbiguities } from '../core/build-graph/core-collection-run';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { createProjectDependencyCaches } from '../core/project-dependencies/runner';
import { resolveGeneratedGraphCheckers } from './helpers/checker-resolution';
import { solutionConfig } from './helpers/fixture-config';
import { stringifyConfig as json, writeText } from './helpers/fixture-files';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import {
  createFixture,
  createSpiedImportAnalysis,
  execFileAsync,
  generatedBuildConfigs,
  linkWorkspacePackage,
  readAppReferences,
  STANDARD_COMPILER_OPTIONS,
  tsConfig,
  withFixture,
} from './helpers/generated-graph-fixture';
import { observeNativeIssuance } from './helpers/issued-observation';
import { toPortablePath } from './helpers/path';

const observed = observeNativeIssuance();

describe('prepareGeneratedTsconfigGraph scenarios', () => {
  it('routes mixed TypeScript and Svelte roots through svelte-check only', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/src/App.svelte':
          '<script lang="ts">const value = 1;</script>\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/app/tsconfig.json');

        expect(
          result.governedSources.get('svelte-check')?.get(sourceConfigPath),
        ).toMatchObject({
          buildProjection: { kind: 'framework-checker' },
          frameworkCapabilities: [{ family: 'svelte', sourceConfigPath }],
          primaryCheckerName: 'svelte-check',
        });
        expect(result.sourceToDts.get('svelte-check')?.size ?? 0).toBe(0);
      },
    );
  });

  it.each([
    ['astro', 'svelte'],
    ['vue', 'astro'],
    ['vue', 'svelte'],
    ['vue', 'astro', 'svelte'],
  ] as const)(
    'keeps multiple framework root families under Native semantic authority: %s',
    async (...files) => {
      const sourceFiles = Object.fromEntries(
        files.map((extension) => [
          `packages/app/src/App.${extension}`,
          extension === 'vue'
            ? '<script setup lang="ts">const value = 1;</script>\n'
            : '<script lang="ts">const value = 1;</script>\n',
        ]),
      );
      await withFixture(
        {
          ...sourceFiles,
          'packages/app/tsconfig.json': tsConfig(['src/**/*']),
        },
        async (fixture) => {
          const graph = await fixture.prepare({ auto: {} });
          expect(
            graph.ownershipPlan.typeConfigs.get(
              fixture.path('packages/app/tsconfig.json'),
            ),
          ).toMatchObject({
            finalOwner: 'tsc',
            frozenSemanticAuthority: { family: 'typescript' },
          });
        },
      );
    },
  );

  it.each(['astro', 'svelte'] as const)(
    'indexes pure .%s source ownership independently from declaration artifacts',
    async (family) => {
      const sourcePath = `packages/app/src/App.${family}`;
      await withFixture(
        {
          [sourcePath]: '<script lang="ts">const value = 1;</script>\n',
          'packages/app/tsconfig.json': tsConfig([`src/**/*.${family}`]),
        },
        async (fixture) => {
          const result = await fixture.prepare({ auto: {} });
          const sourceConfigPath = fixture.path('packages/app/tsconfig.json');
          const checkerName = family === 'astro' ? 'astro' : 'svelte-check';
          const unit = result.governedSources
            .get(checkerName)
            ?.get(sourceConfigPath);

          expect(unit).toMatchObject({
            buildProjection: { kind: 'framework-checker' },
            configPath: sourceConfigPath,
            declarationFileNames: [],
            frameworkCapabilities: [
              {
                family,
                sourceConfigPath,
              },
            ],
            primaryCheckerName: checkerName,
          });
          expect(unit?.ownedFileNames).toEqual([fixture.path(sourcePath)]);
          expect(
            result.sourceToDts.get(checkerName)?.has(sourceConfigPath) ?? false,
          ).toBe(false);
          expect(
            result.sourceToBuild.get(checkerName)?.has(sourceConfigPath) ??
              false,
          ).toBe(false);
          expect(result.manifest.targets.framework).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                checker: checkerName,
                config: 'packages/app/tsconfig.json',
              }),
            ]),
          );
          expect(
            existsSync(
              path.join(
                fixture.rootDir,
                `.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json`,
              ),
            ),
          ).toBe(false);
        },
      );
    },
  );

  it.each([
    {
      checkerName: 'tsc',
      family: 'astro',
      nativeExtension: 'ts',
    },
    {
      checkerName: 'vue-tsc',
      family: 'astro',
      nativeExtension: 'vue',
    },
  ] as const)(
    'keeps explicit $checkerName ownership when .$family is outside its observation domain',
    async ({ checkerName, family, nativeExtension }) => {
      await withFixture(
        {
          [`packages/app/src/App.${family}`]: '<h1>Framework</h1>\n',
          [`packages/app/src/native.${nativeExtension}`]:
            nativeExtension === 'vue'
              ? '<script setup lang="ts">const value = 1;</script>\n'
              : 'export const value = 1;\n',
          'packages/app/tsconfig.json': tsConfig(['src/**/*']),
        },
        async (fixture) => {
          fixture.config.regions = {
            checkers: {
              [checkerName]: {
                include: ['packages/**/tsconfig.json'],
              },
            },
          };

          const result = await fixture.prepare();
          expect(result.manifest.ownership.configs).toEqual([
            expect.objectContaining({
              config: 'packages/app/tsconfig.json',
              owner: checkerName,
            }),
          ]);
        },
      );
    },
  );

  it('reports combined Astro and Svelte roots without a semantic conflict', async () => {
    await withFixture(
      {
        'packages/app/src/App.astro': '<h1>Astro</h1>\n',
        'packages/app/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*']),
      },
      async (fixture) => {
        const graph = await fixture.prepare({ auto: {} });
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          ),
        ).toMatchObject({
          finalOwner: 'tsc',
          semanticAuthority: { family: 'typescript' },
        });
      },
    );
  });

  it('fails closed when a framework source config declares application outputs', async () => {
    await withFixture(
      {
        'packages/app/src/App.astro': '<h1>Astro</h1>\n',
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*', 'src/**/*.astro'],
          liminaOptions: { outputs: {} },
        }),
      },
      async (fixture) => {
        await expect(fixture.prepare({ auto: {} })).rejects.toThrow(
          'Limina only projects TypeScript declaration builds',
        );
      },
    );
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('records all cross-config imports from an Astro owner as scheduling edges', async () => {
    await withFixture(
      {
        'packages/a/src/App.astro': [
          '---',
          "import '../../c/src/index.ts';",
          "import '../../d/src/Widget.astro';",
          "import { getCollection } from 'astro:content';",
          "import './theme.css?inline';",
          "import hero from './hero.png?url';",
          'void [getCollection, hero];',
          '---',
          '<h1>Framework</h1>',
          '',
        ].join('\n'),
        'packages/a/src/index.ts':
          "import { value } from '../../b/src/index.ts';\nexport { value };\n",
        'packages/a/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.astro']),
        'packages/b/src/index.ts': 'export const value = 1;\n',
        'packages/b/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/c/src/index.ts': 'export const scheduled = 1;\n',
        'packages/c/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/d/src/Widget.astro': '<h2>Widget</h2>\n',
        'packages/d/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.astro']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const sourceConfigPath = fixture.path('packages/a/tsconfig.json');
        const bConfigPath = fixture.path('packages/b/tsconfig.json');
        const cConfigPath = fixture.path('packages/c/tsconfig.json');
        const dConfigPath = fixture.path('packages/d/tsconfig.json');
        const unit = result.governedSources.get('astro')?.get(sourceConfigPath);

        expect(unit?.buildProjection.kind).toBe('framework-checker');
        expect([...unit!.declarationReferences]).toEqual([]);
        expect(result.dependencyEdges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              fromConfigPath: sourceConfigPath,
              kind: 'framework-schedule',
              toConfigPath: bConfigPath,
            }),
            expect.objectContaining({
              fromConfigPath: sourceConfigPath,
              kind: 'framework-schedule',
              toConfigPath: cConfigPath,
            }),
            expect.objectContaining({
              fromConfigPath: sourceConfigPath,
              kind: 'framework-schedule',
              toConfigPath: dConfigPath,
            }),
          ]),
        );
        const importedSpecifiers = result.dependencyEdges.map(
          ({ importedSpecifier }) => importedSpecifier,
        );
        expect(importedSpecifiers).not.toContain('astro:content');
        expect(importedSpecifiers).not.toContain('./theme.css?inline');
        expect(importedSpecifiers).not.toContain('./hero.png?url');
      },
    );
  });

  // These text-only and boolean-export projects omit default libraries: their
  // contract is framework routing, while repeated library discovery pushed one
  // combined explicit/automatic case past 120s on Windows CI.
  function createAstroRoutingFixture() {
    const compilerOptions = { ...STANDARD_COMPILER_OPTIONS, noLib: true };
    return createFixture({
      'packages/a/src/App.astro': [
        '---',
        "import '../../astro-target/src/Widget.astro';",
        "import '../../svelte-target/src/Widget.svelte';",
        "import VueWidget from '../../vue-target/src/Widget.vue';",
        "import { direct } from '../../ts-target/src/index.ts';",
        'void [VueWidget, direct];',
        '---',
        '<h1>Astro owner</h1>',
        '',
      ].join('\n'),
      'packages/a/src/index.ts': 'export const app = true;\n',
      'packages/a/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*', 'src/**/*.astro'],
      }),
      'packages/astro-target/src/Widget.astro': '<h2>Astro</h2>\n',
      'packages/astro-target/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*', 'src/**/*.astro'],
      }),
      'packages/svelte-target/src/Widget.svelte': '<h2>Svelte</h2>\n',
      'packages/svelte-target/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
      'packages/vue-target/src/Widget.vue': [
        '<script setup lang="ts">',
        "import { nested } from '../../vue-provider/src/index.ts';",
        'void nested;',
        '</script>',
        '<template><div /></template>',
        '',
      ].join('\n'),
      'packages/vue-target/src/index.ts': 'export const widget = true;\n',
      'packages/vue-target/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*', 'src/**/*.vue'],
      }),
      'packages/vue-provider/src/index.ts': 'export const nested = true;\n',
      'packages/vue-provider/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*.ts'],
      }),
      'packages/ts-target/src/index.ts': 'export const direct = true;\n',
      'packages/ts-target/tsconfig.json': json({
        compilerOptions,
        include: ['src/**/*.ts'],
      }),
    });
  }

  function astroRoutingExpectations(rootDirectory: string) {
    const configPath = (packageName: string) =>
      normalizeAbsolutePath(
        path.join(rootDirectory, 'packages', packageName, 'tsconfig.json'),
      );
    const aConfigPath = configPath('a');
    const vueConfigPath = configPath('vue-target');

    return {
      aConfigPath,
      relations: expect.arrayContaining([
        expect.objectContaining({
          file: expect.stringContaining('packages/a/src/App.astro:'),
          fromConfigPath: aConfigPath,
          importedSpecifier: '../../astro-target/src/Widget.astro',
          kind: 'framework-schedule',
          toConfigPath: configPath('astro-target'),
        }),
        expect.objectContaining({
          file: expect.stringContaining('packages/a/src/App.astro:'),
          fromConfigPath: aConfigPath,
          importedSpecifier: '../../svelte-target/src/Widget.svelte',
          kind: 'framework-schedule',
          toConfigPath: configPath('svelte-target'),
        }),
        expect.objectContaining({
          file: expect.stringContaining('packages/a/src/App.astro:'),
          fromConfigPath: aConfigPath,
          importedSpecifier: '../../vue-target/src/Widget.vue',
          kind: 'framework-schedule',
          toConfigPath: vueConfigPath,
        }),
        expect.objectContaining({
          file: expect.stringContaining('packages/a/src/App.astro:'),
          fromConfigPath: aConfigPath,
          importedSpecifier: '../../ts-target/src/index.ts',
          kind: 'framework-schedule',
          toConfigPath: configPath('ts-target'),
        }),
        expect.objectContaining({
          file: expect.stringContaining('packages/vue-target/src/Widget.vue:'),
          fromConfigPath: vueConfigPath,
          importedSpecifier: '../../vue-provider/src/index.ts',
          kind: 'declaration-provider',
          toConfigPath: configPath('vue-provider'),
        }),
      ]),
    };
  }

  it('keeps explicit Astro source authority while routing Astro, Svelte, Vue, and TypeScript targets through their owning policies', async () => {
    const fixture = await createAstroRoutingFixture();

    try {
      const result = await fixture.prepare({
        auto: {},
        astro: { include: ['packages/a/tsconfig.json'] },
      });
      const { aConfigPath, relations } = astroRoutingExpectations(
        fixture.rootDir,
      );

      expect(result.dependencyEdges).toEqual(relations);
      expect(result.ownershipPlan.typeConfigs.get(aConfigPath)).toMatchObject({
        frozenSemanticAuthority: { family: 'astro' },
        finalOwner: 'astro',
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('infers Astro config authority without ambiguity while routing Astro, Svelte, Vue, and TypeScript targets through their owning policies', async () => {
    const fixture = await createAstroRoutingFixture();

    try {
      const caches = createProjectDependencyCaches();
      const automatic = await fixture.prepare(
        { auto: {} },
        { projectDependencyCaches: caches },
      );
      const { aConfigPath, relations } = astroRoutingExpectations(
        fixture.rootDir,
      );

      expect(
        automatic.ownershipPlan.typeConfigs.get(aConfigPath),
      ).toMatchObject({
        frozenSemanticAuthority: { family: 'astro', source: 'config' },
        finalOwner: 'astro',
      });
      expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
      expect(automatic.dependencyEdges).toEqual(relations);
    } finally {
      await fixture.cleanup();
    }
  });

  it('deduplicates one Astro execution failure without reporting a governance violation', async () => {
    await withFixture(
      {
        'packages/app/src/App.astro': "---\nimport './target.ts';\n---\n",
        'packages/app/src/Page.astro': "---\nimport './target.ts';\n---\n",
        'packages/app/src/target.ts': 'export {};\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.astro']),
      },
      async (fixture) => {
        const importAnalysis = createImportAnalysisContext();

        let thrown: unknown;
        try {
          await fixture.prepare(
            { auto: {} },
            { importAnalysisContext: importAnalysis },
          );
        } catch (error) {
          thrown = error;
        }

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(LiminaStructuredError);
        expect(String(thrown)).toContain(
          'Missing Astro semantic toolchain dependency',
        );
        const analysis = (
          thrown as Error & { analysis: DependencyAnalysisResult }
        ).analysis;
        expect(analysis.outcome).toMatchObject({
          execution: 'partial',
          governance: { state: 'unavailable', diagnostics: [] },
          buildAdmission: { state: 'unavailable' },
        });
        const nativeCompanion = analysis.nativeEvidence
          ?.map(observed)
          .find(({ snapshot }) =>
            snapshot.contexts.some(
              (context) =>
                context.inputs.config ===
                  fixture.path('packages/app/tsconfig.json') &&
                context.authority.phase === 'locked',
            ),
          );
        expect(nativeCompanion?.snapshot.completeness).toContainEqual(
          expect.objectContaining({
            entryId: fixture.path('packages/app/src/target.ts'),
            state: 'observed',
          }),
        );
        expect(
          analysis.nativeEvidence
            ?.map(observed)
            .flatMap((entry) => entry.snapshot.failures)
            .filter((failure) =>
              failure.detail.includes(
                'Missing Astro semantic toolchain dependency',
              ),
            ),
        ).toHaveLength(1);
      },
      { astroToolchain: false },
    );
  });

  it('records Svelte imports of TypeScript providers and schedules component imports without treating resources or virtual modules as projects', async () => {
    await withFixture(
      {
        'packages/a/src/App.svelte': [
          '<script lang="ts">',
          "import Widget from '../../b/src/Widget.svelte';",
          "import { value } from '../../c/src/index.ts';",
          "import '$app/environment';",
          "import './theme.css?inline';",
          'void [Widget, value];',
          '</script>',
          '',
        ].join('\n'),
        'packages/a/src/index.ts': 'export const app = true;\n',
        'packages/a/src/framework-modules.d.ts': [
          "declare module '$app/environment';",
          "declare module '*.css?inline';",
          '',
        ].join('\n'),
        'packages/a/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
        'packages/b/src/Widget.svelte': [
          '<script lang="ts">',
          "import { value } from '../../c/src/index.ts';",
          'void value;',
          '</script>',
          '<h1>Widget</h1>',
          '',
        ].join('\n'),
        'packages/b/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
        'packages/c/src/index.ts': 'export const value = 1;\n',
        'packages/c/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        const aConfigPath = fixture.path('packages/a/tsconfig.json');
        const bConfigPath = fixture.path('packages/b/tsconfig.json');
        const cConfigPath = fixture.path('packages/c/tsconfig.json');
        const source = result.governedSources
          .get('svelte-check')
          ?.get(aConfigPath);

        expect(source?.buildProjection.kind).toBe('framework-checker');
        expect(result.ownershipPlan.dependencyFacts).toContainEqual(
          expect.objectContaining({
            consumerConfigPath: aConfigPath,
            importRecord: expect.objectContaining({
              specifier: '../../b/src/Widget.svelte',
            }),
            typeEvidenceKind: 'unobserved',
            referenceRequirement: {
              kind: 'source-semantic',
              targetFileName: fixture.path('packages/b/src/Widget.svelte'),
            },
          }),
        );
        expect(result.dependencyEdges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              importedSpecifier: '../../c/src/index.ts',
              kind: 'framework-schedule',
              toConfigPath: cConfigPath,
            }),
            expect.objectContaining({
              importedSpecifier: '../../b/src/Widget.svelte',
              kind: 'framework-schedule',
              toConfigPath: bConfigPath,
            }),
            expect.objectContaining({
              fromConfigPath: bConfigPath,
              importedSpecifier: '../../c/src/index.ts',
              kind: 'framework-schedule',
              toConfigPath: cConfigPath,
            }),
          ]),
        );
        expect(result.sourceToBuild.get('svelte-check')?.size ?? 0).toBe(0);
        expect(result.sourceToDts.get('svelte-check')?.size ?? 0).toBe(0);
      },
    );
  });

  it('fails closed for unresolved local and generated-alias Svelte imports', async () => {
    await withFixture(
      {
        'packages/app/src/App.svelte': [
          '<script>',
          "import './missing.ts';",
          "import '$lib/missing';",
          '</script>',
          '',
        ].join('\n'),
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        await expect(fixture.prepare({ auto: {} })).rejects.toThrow(
          /Unable to resolve framework source import:[\s\S]*\.\/missing\.ts[\s\S]*\$lib\/missing/u,
        );
      },
    );
  });

  it('skips explicit workspace and alias resource subpaths while failing closed on unresolved workspace modules', async () => {
    await withFixture(
      {
        'packages/ui/package.json': JSON.stringify({
          name: '@workspace/ui',
          type: 'module',
          exports: {
            './style.css': './dist/style.css',
          },
        }),
        'packages/ui/src/index.ts': 'export const ui = true;\n',
        'packages/ui/tsconfig.json': tsConfig(['src/**/*']),
        'packages/app/src/App.svelte': [
          '<script lang="ts">',
          "import '@workspace/ui/style.css';",
          "import '$lib/theme.css';",
          '</script>',
          '<p>ok</p>',
          '',
        ].join('\n'),
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        expect(
          result.governedSources
            .get('svelte-check')
            ?.has(fixture.path('packages/app/tsconfig.json')),
        ).toBe(true);
      },
    );

    await withFixture(
      {
        'packages/ui/package.json': JSON.stringify({
          name: '@workspace/ui',
          type: 'module',
        }),
        'packages/ui/src/index.ts': 'export const ui = true;\n',
        'packages/ui/tsconfig.json': tsConfig(['src/**/*']),
        'packages/app/src/App.svelte': [
          '<script lang="ts">',
          "import '@workspace/ui/missing.svelte';",
          "import '@workspace/ui/missing';",
          '</script>',
          '',
        ].join('\n'),
        'packages/app/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        await expect(fixture.prepare({ auto: {} })).rejects.toThrow(
          /Unable to resolve framework source import:[\s\S]*@workspace\/ui\/missing\.svelte[\s\S]*@workspace\/ui\/missing/u,
        );
      },
    );
  });

  it.each([
    {
      expected: 'Unable to load the Svelte semantic toolchain',
      file: '<h1>Missing compiler</h1>\n',
      svelteCompiler: false,
      svelteTransform: true,
    },
    {
      expected: 'package: svelte2tsx',
      file: '<h1>Missing transform</h1>\n',
      svelteCompiler: true,
      svelteTransform: false,
    },
    {
      expected: 'Svelte semantic service-script materialization failed',
      file: '<syntax-error>\n',
      svelteCompiler: true,
      svelteTransform: true,
    },
  ])(
    'retains independent evidence and separates Svelte execution failures from governance',
    async ({ expected, file, svelteCompiler, svelteTransform }) => {
      await withFixture(
        {
          'packages/healthy/src/index.ts': 'import "./value"; export {};\n',
          'packages/healthy/src/value.ts': 'export const value = 1;\n',
          'packages/healthy/tsconfig.json': tsConfig(['src/**/*']),
          'packages/app/src/App.svelte': file,
          'packages/app/tsconfig.json': tsConfig([
            'src/**/*',
            'src/**/*.svelte',
          ]),
        },
        async (fixture) => {
          let thrown: unknown;
          try {
            await fixture.prepare({ auto: {} });
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(Error);
          expect(thrown).not.toBeInstanceOf(LiminaStructuredError);
          expect(String(thrown)).toContain(expected);
          const analysis = (thrown as { analysis: DependencyAnalysisResult })
            .analysis;
          expect(analysis.outcome).toMatchObject({
            execution: 'partial',
            governance: { state: 'unavailable', diagnostics: [] },
            buildAdmission: { state: 'unavailable' },
          });
          expect(
            analysis.nativeEvidence
              ?.map(observed)
              .flatMap((entry) => entry.snapshot.requests),
          ).toContainEqual(expect.objectContaining({ specifier: './value' }));
          expect(
            analysis.nativeEvidence
              ?.map(observed)
              .flatMap((entry) => entry.snapshot.failures),
          ).toContainEqual(
            expect.objectContaining({
              detail: expect.stringContaining(expected),
              affected: expect.objectContaining({ kind: 'contexts' }),
            }),
          );
        },
        { svelteCompiler, svelteTransform },
      );
    },
  );

  it.each([
    { noResolve: false, script: 'ts', allowJs: false },
    { noResolve: true, script: 'ts', allowJs: false },
    { noResolve: false, script: 'js', allowJs: false },
    { noResolve: false, script: 'js', allowJs: true },
  ])(
    'reports a Native consumer import of a governed Vue target without loading its script ($script, noResolve=$noResolve, allowJs=$allowJs)',
    async ({ noResolve, script, allowJs }) => {
      await withFixture(
        {
          'packages/a/src/index.ts':
            "import { model } from '../../b/src/model'; import Button from '../../c/src/Button.vue'; export const result = { model, Button };",
          'packages/a/tsconfig.json': tsConfig(['src/**/*.ts'], {
            noResolve,
            allowJs,
          }),
          'packages/b/src/model.ts': 'export const model = 1;',
          'packages/b/tsconfig.json': tsConfig(['src/**/*.ts']),
          'packages/c/src/Button.vue': `<script setup lang="${script}">const label = "hello";</script><template>{{ label }}</template>`,
          'packages/c/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.vue'], {
            allowJs: true,
          }),
        },
        async (fixture) => {
          const caches = createProjectDependencyCaches();
          const imports = createSpiedImportAnalysis();

          const preparation = fixture.prepare(
            { auto: {} },
            {
              projectDependencyCaches: caches,
              importAnalysisContext: imports.context,
            },
          );
          if (!noResolve) {
            await expect(preparation).rejects.toThrow(
              'framework-semantic-authority-required',
            );
            expect(
              caches.supplementalAssessments?.[0]?.context.authority,
            ).toMatchObject({ phase: 'locked', family: 'typescript' });
            return;
          }
          const result = await preparation;
          const pending = result.ownershipPlan.dependencyFacts?.find((fact) =>
            fact.importRecord.specifier.endsWith('Button.vue'),
          );
          expect(pending?.nativeEvidence?.obligation?.existence.state).toBe(
            'absent',
          );
          expect(pending?.supplementalDiscovery?.state).toBe('resolved');
          expect(
            imports.resolveSupplementalImport.mock.calls.some(([request]) =>
              request.specifier.endsWith('/model'),
            ),
          ).toBe(false);
          const inventory = caches.typeScriptSemanticFactsCache
            .values()
            .find((context) =>
              context.nativeEvidence?.contexts.some(
                (entry) =>
                  entry.authority.phase === 'locked' &&
                  entry.inputs.config ===
                    fixture.path('packages/a/tsconfig.json'),
              ),
            )?.nativeInventory;
          expect(inventory?.members).toContain(
            fixture.path('packages/a/src/index.ts'),
          );
          expect(inventory!.members).not.toContain(
            fixture.path('packages/c/src/Button.vue'),
          );
          const locked =
            result.dependencyAnalysis!.supplementalAssessments![0]!;
          expect(locked.context.id).toBe(
            pending?.supplementalAssessment?.context.id,
          );
          expect(
            projectSupplementalPrerequisite(
              locked,
              result.dependencyAnalysis!.candidate!,
            ),
          ).toBeDefined();
          expect(
            projectSupplementalPrerequisite(
              structuredClone(locked),
              result.dependencyAnalysis!.candidate!,
            ),
          ).toBeUndefined();

          expect(
            pending?.supplementalAssessment?.obligation.existence,
            JSON.stringify(pending?.supplementalAssessment?.obligation),
          ).toMatchObject({
            state: 'absent',
          });
          const snapshot = result.dependencyAnalysis?.nativeEvidence
            ?.map(observed)
            .map((item) => item.snapshot)
            .find((value) =>
              value.contexts.some(
                (context) =>
                  context.authority.phase === 'locked' &&
                  context.inputs.config ===
                    fixture.path('packages/a/tsconfig.json'),
              ),
            );
          expect(
            snapshot?.resolutions.find(
              (value) => value.requestId === pending?.nativeEvidence?.requestId,
            ),
          ).toMatchObject({ state: 'unresolved', target: null });
          expect(
            result.dependencyEdges.some(
              (edge) =>
                edge.fromConfigPath ===
                  fixture.path('packages/a/tsconfig.json') &&
                edge.toConfigPath === fixture.path('packages/c/tsconfig.json'),
            ),
          ).toBe(false);
        },
      );
    },
  );

  it('keeps a Native Svelte importer under its configured semantics without admitting a physical target as an edge', async () => {
    await withFixture(
      {
        'packages/a/src/index.ts':
          "import '../../b/src/App.svelte';\nexport const value = 1;\n",
        'packages/a/tsconfig.json': tsConfig(['src/**/*.ts'], {
          noResolve: true,
        }),
        'packages/b/src/App.svelte': '<h1>Svelte</h1>\n',
        'packages/b/tsconfig.json': tsConfig(['src/**/*', 'src/**/*.svelte']),
      },
      async (fixture) => {
        const analysis = createSpiedImportAnalysis();

        const result = await fixture.prepare(
          { auto: {} },
          { importAnalysisContext: analysis.context },
        );
        expect(result.checkers).toMatchObject([
          { include: ['packages/b/tsconfig.json'], name: 'svelte-check' },
          { include: ['packages/a/tsconfig.json'], name: 'tsc' },
        ]);
        expect(result.dependencyEdges).toEqual([]);
        expect(analysis.resolveSupplementalImport).toHaveBeenCalledTimes(1);
      },
    );
  });

  it('writes a manifest and generated declaration leaf for source configs', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourcePath = 'packages/pkg/tsconfig.lib.json';
        const dtsPath =
          '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json';

        expect(toPortablePath(result.manifestPath)).toBe(
          toPortablePath(path.join(fixture.rootDir, '.limina/manifest.json')),
        );
        expect(result.manifest.checkers.tsc?.sourceToDts).toMatchObject({
          [sourcePath]: dtsPath,
        });
        expect(result.manifest.checkers.tsc?.dtsToSource).toMatchObject({
          [dtsPath]: sourcePath,
        });

        const generatedConfig = JSON.parse(
          await readFile(path.join(fixture.rootDir, dtsPath), 'utf8'),
        ) as {
          compilerOptions: Record<string, unknown>;
          extends: string[];
          files: string[];
          include: unknown[];
          liminaOptions: Record<string, unknown>;
        };

        expect(generatedConfig.compilerOptions.composite).toBe(true);
        expect(generatedConfig.compilerOptions.emitDeclarationOnly).toBe(true);
        const relativeSourceConfig = path.relative(
          path.dirname(path.join(fixture.rootDir, dtsPath)),
          path.join(fixture.rootDir, sourcePath),
        );
        const expectedSourceConfigReference =
          toPortablePath(relativeSourceConfig);
        expect(generatedConfig.extends).toEqual([
          expectedSourceConfigReference,
        ]);
        const relativeRootFile = path.relative(
          path.dirname(path.join(fixture.rootDir, dtsPath)),
          path.join(fixture.rootDir, 'packages/pkg/src/index.ts'),
        );
        const expectedRootFile = toPortablePath(relativeRootFile);
        expect(generatedConfig.files).toEqual([expectedRootFile]);
        expect(generatedConfig.include).toEqual([]);
        expect(generatedConfig.liminaOptions).toMatchObject({
          checker: 'tsc',
          generated: true,
        });
        expect(generatedConfig.liminaOptions.sourceConfig).toContain(
          'packages/pkg/tsconfig.lib.json',
        );
      },
    );
  });

  it('keeps the direct outDir and overrides declarationDir in generated declaration projects', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: {
            declarationDir: './legacy-declarations',
            outDir: './legacy-output',
          },
        }),
        'packages/pkg/tsconfig.mid.json': json({
          extends: './tsconfig.base.json',
          compilerOptions: {
            declarationDir: './mid-declarations',
          },
        }),
        'packages/pkg/tsconfig.json': json({
          extends: './tsconfig.mid.json',
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          extends: './tsconfig.mid.json',
          compilerOptions: {
            ...STANDARD_COMPILER_OPTIONS,
            declarationDir: './leaf-declarations',
            outDir: './leaf-output',
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.lib.json');
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(generatedConfigPath).toBeDefined();
        const parsed = parseProject(fixture.config, generatedConfigPath!);
        const generatedRoot = fixture.path(
          '.limina/dts/checkers/tsc/packages/pkg/tsconfig.lib.json',
        );

        expect(parsed.options.outDir).toBe(
          fixture.path('packages/pkg/leaf-output'),
        );
        expect(parsed.options.declarationDir).toBe(generatedRoot);
      },
    );
  });

  it('emits the managed declaration root for a leaf direct declarationDir', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            declarationDir: './legacy-declarations',
            outDir: './legacy-output',
            ...STANDARD_COMPILER_OPTIONS,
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

        const parsed = parseProject(fixture.config, generatedConfigPath!);
        const generatedRoot = fixture.path(
          '.limina/dts/checkers/tsc/packages/pkg/tsconfig.json',
        );
        expect(parsed.options.outDir).toBe(
          fixture.path('packages/pkg/legacy-output'),
        );
        expect(parsed.options.declarationDir).toBe(generatedRoot);
      },
    );
  });

  it('keeps the source expansion of inherited outDir while replacing declarationDir', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: {
            declarationDir: './legacy-declarations',
            outDir: '${configDir}/legacy-output',
          },
        }),
        'packages/pkg/tsconfig.json': json({
          extends: './tsconfig.base.json',
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(fixture.path('packages/pkg/tsconfig.json'));
        expect(generatedConfigPath).toBeDefined();
        const parsed = parseProject(fixture.config, generatedConfigPath!);
        expect(parsed.options.outDir).toBe(
          fixture.path('packages/pkg/legacy-output'),
        );
        expect(parsed.options.declarationDir).toBe(
          fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
        );
      },
    );
  });

  it('emits the managed declaration root for multi-level inherited declarationDir', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: { declarationDir: './legacy-declarations' },
        }),
        'packages/pkg/tsconfig.mid.json': json({
          extends: './tsconfig.base.json',
        }),
        'packages/pkg/tsconfig.json': json({
          extends: './tsconfig.mid.json',
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(fixture.path('packages/pkg/tsconfig.json'));
        expect(generatedConfigPath).toBeDefined();
        const parsed = parseProject(fixture.config, generatedConfigPath!);
        expect(parsed.options.outDir).toBeUndefined();
        expect(parsed.options.declarationDir).toBe(
          fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
        );
      },
    );
  });

  it('writes managed declarations when source configs inherit declarationDir', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: { declarationDir: './legacy-declarations' },
        }),
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': json({
          extends: './tsconfig.base.json',
          compilerOptions: {
            ...STANDARD_COMPILER_OPTIONS,
            lib: ['es5'],
            outDir: './legacy-output',
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const generatedConfigPath = result.sourceToDts
          .get('tsc')
          ?.get(fixture.path('packages/pkg/tsconfig.lib.json'));
        expect(generatedConfigPath).toBeDefined();

        await execFileAsync(
          process.execPath,
          [
            fileURLToPath(
              new URL('../../node_modules/typescript/bin/tsc', import.meta.url),
            ),
            '-b',
            '--pretty',
            'false',
            generatedConfigPath!,
          ],
          { cwd: fixture.rootDir },
        );

        const managedDeclaration = path.join(
          fixture.rootDir,
          '.limina/dts/checkers/tsc/packages/pkg/tsconfig.lib.json/index.d.ts',
        );
        expect(existsSync(managedDeclaration)).toBe(true);
        expect(
          existsSync(
            path.join(
              fixture.rootDir,
              'packages/pkg/legacy-declarations/src/index.d.ts',
            ),
          ),
        ).toBe(false);
      },
    );
  });

  const outputTsconfig = json({
    liminaOptions: {
      outputs: {},
    },
    compilerOptions: STANDARD_COMPILER_OPTIONS,
    include: ['src/**/*.ts'],
  });
  const outputSolutionFiles = {
    'packages/pkg/src/index.ts': 'export const value = 1;\n',
    'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'packages/pkg/tsconfig.lib.json': outputTsconfig,
  };

  function knipPackageFiles(scripts: Record<string, string>) {
    return {
      'package.json': json({
        name: '@example/root',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        scripts,
        type: 'module',
      }),
    };
  }

  it('generates per-package Knip tsconfig entries from static package build scripts', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'limina build tsconfig.json',
        }),
        ...outputSolutionFiles,
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const generatedPath = '.limina/knip/packages/pkg/tsconfig.knip.json';
        const generatedConfig = JSON.parse(
          await readFile(path.join(fixture.rootDir, generatedPath), 'utf8'),
        ) as {
          files?: unknown[];
          include?: unknown;
          references?: { path: string }[];
        };

        expect(generatedConfig.files).toEqual([]);
        expect(generatedConfig.include).toBeUndefined();
        expect(generatedConfig.references).toEqual([
          {
            path: '../../../tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
          },
          { path: '../../../../packages/pkg/tsconfig.lib.json' },
        ]);
        expect(result.manifest.knip.packages).toEqual([
          {
            configPath: generatedPath,
            packageDirectory: 'packages/pkg',
            packageJsonPath: 'packages/pkg/package.json',
            packageName: '@example/pkg',
            references: [
              '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
              'packages/pkg/tsconfig.lib.json',
            ],
            scripts: [
              {
                command: 'limina build tsconfig.json',
                configPath: 'packages/pkg/tsconfig.json',
                mode: 'managed',
                name: 'build',
              },
            ],
          },
        ]);
        expect(
          toPortablePath(result.generatedKnipConfigs[0]?.configPath ?? ''),
        ).toBe(toPortablePath(path.join(fixture.rootDir, generatedPath)));
      },
      { source: { knip: true } },
    );
  });

  it('resolves implicit and directory build targets from the script package', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'limina build',
          directory: 'pnpm exec limina build "." --verbose',
          leaf: 'pnpm limina build tsconfig.lib.json',
        }),
        ...outputSolutionFiles,
      },
      async (fixture) => {
        const { knip } = (await fixture.prepare()).manifest;
        expect(knip.diagnostics).toEqual([]);
        expect(
          knip.packages[0]?.scripts.map((script) => script.configPath),
        ).toEqual([
          'packages/pkg/tsconfig.json',
          'packages/pkg/tsconfig.json',
          'packages/pkg/tsconfig.lib.json',
        ]);
        expect(knip.packages[0]?.references).toEqual([
          '.limina/tsconfig/checkers/tsc/outputs/projects/packages/pkg/tsconfig.lib.output.json',
          '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
          'packages/pkg/tsconfig.lib.json',
        ]);
      },
      { source: { knip: { workspaces: {} } } },
    );
  });

  it('never inherits a parent build target when the package has no tsconfig.json', async () => {
    await withFixture(
      {
        ...knipPackageFiles({ build: 'limina build' }),
        'tsconfig.json': outputTsconfig,
        'src/index.ts': 'export const value = 1;\n',
      },
      async (fixture) => {
        const { knip } = (await fixture.prepare({ auto: {} })).manifest;
        expect(knip.diagnostics).toMatchObject([
          { reason: expect.stringContaining('packages/pkg/tsconfig.json') },
        ]);
        expect(knip.packages.map((entry) => entry.packageDirectory)).toEqual([
          '.',
        ]);
      },
      { source: { knip: true } },
    );
  });

  it.each([false, true])(
    'keeps source references and admits only single-checker outputs (Vue output=%s)',
    async (vueOutput) => {
      await withFixture(
        {
          ...knipPackageFiles({ build: 'limina build tsconfig.json' }),
          ...outputSolutionFiles,
          'packages/pkg/tsconfig.json': solutionConfig([
            './tsconfig.lib.json',
            './tsconfig.ui.json',
          ]),
          'packages/pkg/tsconfig.ui.json': json({
            compilerOptions: STANDARD_COMPILER_OPTIONS,
            files: ['ui/index.ts'],
            vueCompilerOptions: {},
            ...(vueOutput && {
              liminaOptions: {
                outputs: { rootDir: './ui', outDir: './dist-ui' },
              },
            }),
          }),
          'packages/pkg/ui/index.ts': 'export const label = "hello";\n',
        },
        async (fixture) => {
          const { knip } = (await fixture.prepare({ auto: {} })).manifest;
          const sources = [
            'packages/pkg/tsconfig.lib.json',
            'packages/pkg/tsconfig.ui.json',
          ];
          if (vueOutput) {
            expect(knip.diagnostics).toMatchObject([
              {
                scriptName: 'build',
                reason: expect.stringContaining('vue-tsc'),
              },
            ]);
            expect(knip.packages).toMatchObject([
              { references: sources, scripts: [] },
            ]);
          } else {
            expect(knip.diagnostics).toEqual([]);
            expect(knip.packages).toMatchObject([
              {
                references: [
                  '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
                  ...sources,
                ],
                scripts: [{ name: 'build' }],
              },
            ]);
          }
        },
        { source: { knip: true } },
      );
    },
  );

  it('ignores global checker build package scripts without Knip config sources', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          typecheck: 'limina checker build',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.knip.packages).toEqual([]);
        expect(result.manifest.knip.diagnostics).toEqual([]);
      },
    );
  });

  it.each([
    { name: 'omitted', source: undefined },
    { name: 'false', source: { knip: false } },
  ])('does not prepare Knip metadata when $name', async ({ source }) => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'limina build tsconfig.json',
        }),
        ...outputSolutionFiles,
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.generatedKnipConfigs).toEqual([]);
        expect(result.generatedKnipDiagnostics).toEqual([]);
        expect(result.manifest.knip).toEqual({
          diagnostics: [],
          packages: [],
        });
        expect(
          existsSync(
            path.join(
              fixture.rootDir,
              '.limina/knip/packages/pkg/tsconfig.knip.json',
            ),
          ),
        ).toBe(false);
      },
      source === undefined ? {} : { source },
    );
  });

  it('removes previously owned Knip files after disabling the feature', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'limina build tsconfig.json',
        }),
        ...outputSolutionFiles,
      },
      async (fixture) => {
        const generatedPath = path.join(
          fixture.rootDir,
          '.limina/knip/packages/pkg/tsconfig.knip.json',
        );

        await fixture.prepare();
        expect(existsSync(generatedPath)).toBe(true);

        fixture.config.source = { knip: false };
        const result = await fixture.prepare();
        expect(result.manifest.knip).toEqual({
          diagnostics: [],
          packages: [],
        });
        expect(existsSync(generatedPath)).toBe(false);
        expect(result.manifest.ownedArtifacts).not.toContain(
          '.limina/knip/packages/pkg/tsconfig.knip.json',
        );
      },
      { source: { knip: true } },
    );
  });

  it('records diagnostics for dynamic package build scripts without generating Knip configs', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'limina build $CONFIG',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.knip.packages).toEqual([]);
        expect(result.manifest.knip.diagnostics).toEqual([
          expect.objectContaining({
            command: 'limina build $CONFIG',
            packageJsonPath: 'packages/pkg/package.json',
            packageName: '@example/pkg',
            scriptName: 'build',
          }),
        ]);
        expect(result.manifest.knip.diagnostics[0]?.reason).toContain(
          'static limina build scripts',
        );
      },
      { source: { knip: true } },
    );
  });

  it('records diagnostics for unsupported package build scripts without generating Knip configs', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          build: 'pnpm run limina build tsconfig.json',
          'build:checker': 'limina build tsconfig.json --checker tsgo',
          'build:empty': 'limina build ""',
          'build:multiple': 'limina build tsconfig.json tsconfig.lib.json',
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.knip.packages).toEqual([]);
        expect(result.manifest.knip.diagnostics).toEqual([
          expect.objectContaining({
            command: 'pnpm run limina build tsconfig.json',
            packageName: '@example/pkg',
            scriptName: 'build',
          }),
          expect.objectContaining({
            command: 'limina build tsconfig.json --checker tsgo',
            packageName: '@example/pkg',
            reason: expect.stringContaining('--checker'),
            scriptName: 'build:checker',
          }),
          expect.objectContaining({
            scriptName: 'build:empty',
            reason: expect.stringContaining('non-empty'),
          }),
          expect.objectContaining({
            scriptName: 'build:multiple',
            reason: expect.stringContaining('at most one'),
          }),
        ]);
        expect(result.manifest.knip.diagnostics[0]?.reason).toContain(
          'direct limina build',
        );
      },
      { source: { knip: true } },
    );
  });

  it('reports migration steps for removed build flags without adding output references', async () => {
    await withFixture(
      {
        ...knipPackageFiles({
          preset: 'limina build tsconfig.json --preset=tsc',
          raw: 'limina build tsconfig.json --raw --preset tsc',
          short: 'limina build -w',
          watch: 'limina build tsconfig.json --watch',
        }),
        ...outputSolutionFiles,
      },
      async (fixture) => {
        const { knip } = (await fixture.prepare()).manifest;
        expect(knip.diagnostics).toMatchObject([
          {
            scriptName: 'preset',
            reason: expect.stringContaining('regions.checkers'),
          },
          { scriptName: 'raw', reason: expect.stringContaining('directly') },
          { scriptName: 'short', reason: expect.stringContaining('--watch') },
          { scriptName: 'watch', reason: expect.stringContaining('--watch') },
        ]);
        expect(knip.packages).toMatchObject([
          { references: ['packages/pkg/tsconfig.lib.json'], scripts: [] },
        ]);
      },
      { source: { knip: true } },
    );
  });

  it('generates explicit output project configs with inherited explicit source target', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: {
            target: 'ES2022',
          },
        }),
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': json({
          extends: './tsconfig.base.json',
          liminaOptions: {
            outputs: {
              outDir: './dist',
              rootDir: './src',
            },
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourcePath = 'packages/pkg/tsconfig.lib.json';
        const outputPath =
          '.limina/tsconfig/checkers/tsc/outputs/projects/packages/pkg/tsconfig.lib.output.json';
        const outputConfigPath = path.join(fixture.rootDir, outputPath);
        const outputConfig = JSON.parse(
          await readFile(outputConfigPath, 'utf8'),
        ) as {
          compilerOptions: Record<string, unknown>;
          extends: string[];
          files: string[];
          include: unknown[];
          liminaOptions: Record<string, unknown>;
          references?: { path: string }[];
        };

        expect(result.manifest.version).toBe(7);
        expect(result.manifest.checkers.tsc?.configToOutputBuild).toMatchObject(
          {
            [sourcePath]: {
              kind: 'project',
              path: outputPath,
            },
          },
        );
        const relativeToOutput = (filePath: string) =>
          toPortablePath(
            path.relative(
              path.dirname(outputConfigPath),
              path.join(fixture.rootDir, filePath),
            ),
          );
        const expectedOutputDirectory = relativeToOutput('packages/pkg/dist');
        expect(outputConfig.compilerOptions).toMatchObject({
          composite: true,
          declaration: true,
          declarationMap: false,
          declarationDir: expectedOutputDirectory,
          emitDeclarationOnly: false,
          incremental: true,
          noEmit: false,
          outDir: expectedOutputDirectory,
          rootDir: relativeToOutput('packages/pkg/src'),
          target: 'ES2022',
          tsBuildInfoFile: relativeToOutput(
            '.limina/tsbuildinfo/build/packages/pkg/tsconfig.lib.json.tsbuildinfo',
          ),
        });
        expect(outputConfig.compilerOptions.declarationDir).toBe(
          outputConfig.compilerOptions.outDir,
        );
        expect(outputConfig.extends).toEqual([relativeToOutput(sourcePath)]);
        expect(outputConfig.files).toEqual([
          relativeToOutput('packages/pkg/src/index.ts'),
        ]);
        expect(outputConfig.include).toEqual([]);
        expect(outputConfig.references).toEqual([]);
        expect(outputConfig.liminaOptions.sourceConfig).toBe(
          relativeToOutput(sourcePath),
        );
      },
    );
  });

  it('keeps generated project root files fixed to the generation snapshot', async () => {
    await withFixture(outputSolutionFiles, async (fixture) => {
      await fixture.prepare();
      await writeText(
        path.join(fixture.rootDir, 'packages/pkg/src/late.ts'),
        'export const late = true;\n',
      );

      const sourceConfigPath = path.join(
        fixture.rootDir,
        'packages/pkg/tsconfig.lib.json',
      );
      const dtsConfigPath = path.join(
        fixture.rootDir,
        '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
      );
      const outputConfigPath = path.join(
        fixture.rootDir,
        '.limina/tsconfig/checkers/tsc/outputs/projects/packages/pkg/tsconfig.lib.output.json',
      );
      const toFixturePaths = (fileNames: string[]): string[] =>
        fileNames
          .map((fileName) =>
            toPortablePath(path.relative(fixture.rootDir, fileName)),
          )
          .sort((left, right) => Number(left > right) - Number(left < right));

      expect(
        toFixturePaths(
          parseProject(fixture.config, sourceConfigPath).fileNames,
        ),
      ).toEqual(['packages/pkg/src/index.ts', 'packages/pkg/src/late.ts']);
      expect(
        toFixturePaths(parseProject(fixture.config, dtsConfigPath).fileNames),
      ).toEqual(['packages/pkg/src/index.ts']);
      expect(
        toFixturePaths(
          parseProject(fixture.config, outputConfigPath).fileNames,
        ),
      ).toEqual(['packages/pkg/src/index.ts']);
    });
  });

  it('rejects user-managed output build info files', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: {
            outputs: {
              tsBuildInfoFile: './dist/.tsbuildinfo',
            },
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow(
          'liminaOptions.outputs.tsBuildInfoFile',
        );
        await expect(fixture.prepare()).rejects.toThrow(
          'outputs only supports target, rootDir, outDir, and declarationMap',
        );
      },
    );
  });

  it.each([false, true])(
    'builds with inherited mapRoot and outputs.declarationMap=%s',
    async (declarationMap) => {
      const mapRoot = 'https://example.invalid/maps/';
      await withFixture(
        {
          'packages/pkg/src/index.ts': 'export const value = 1;\n',
          'packages/pkg/tsconfig.base.json': json({
            compilerOptions: {
              ...STANDARD_COMPILER_OPTIONS,
              lib: ['es5'],
              declaration: true,
              declarationMap: true,
              mapRoot,
            },
          }),
          'packages/pkg/tsconfig.json': json({
            extends: './tsconfig.base.json',
            liminaOptions: { outputs: { declarationMap, rootDir: './src' } },
            include: ['src/**/*.ts'],
          }),
        },
        async (fixture) => {
          const source = fixture.path('packages/pkg/tsconfig.json');
          const graph = await fixture.prepare();
          const configs = generatedBuildConfigs(graph, source);
          const diagnostics: number[] = [];
          const host = ts.createSolutionBuilderHost(
            ts.sys,
            undefined,
            (error) => {
              diagnostics.push(error.code);
            },
          );
          const status = ts
            .createSolutionBuilder(host, configs, { force: true })
            .build();
          expect(diagnostics).toEqual([]);
          expect(status).toBe(ts.ExitStatus.Success);
          expect(
            configs.map((configPath) => {
              const { options } = parseProject(fixture.config, configPath);
              return {
                declarationMap: options.declarationMap,
                mapRoot: options.mapRoot,
              };
            }),
          ).toEqual([
            { declarationMap: false, mapRoot: undefined },
            { declarationMap, mapRoot: declarationMap ? mapRoot : undefined },
          ]);
          expect(
            existsSync(fixture.path('packages/pkg/dist/index.d.ts.map')),
          ).toBe(declarationMap);
        },
      );
    },
  );

  it('exposes output declaration copy contexts without persisting them in the manifest', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/src/vite-env.d.ts':
          '/// <reference types="vite/client" />\n',
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: {
            outputs: {
              outDir: './dist',
              rootDir: './src',
            },
          },
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts', 'src/**/*.d.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const sourceConfigPath = fixture.path('packages/pkg/tsconfig.lib.json');
        const copyContexts = result.outputDeclarationCopies
          .get('tsc')
          ?.get(sourceConfigPath);

        expect(copyContexts).toHaveLength(1);
        expect(copyContexts?.[0]).toMatchObject({
          outDir: fixture.path('packages/pkg/dist'),
          rootDir: fixture.path('packages/pkg/src'),
          sourceConfigPath,
        });
        expect(
          copyContexts?.[0]?.fileNames.map((fileName) =>
            toPortablePath(path.relative(fixture.rootDir, fileName)),
          ),
        ).toContain('packages/pkg/src/vite-env.d.ts');
        expect(JSON.stringify(result.manifest)).not.toContain(
          'outputDeclarationCopies',
        );
      },
    );
  });

  it('generates flattened output solution configs for output-enabled leaves', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'packages/pkg/tsconfig.lib.json': outputTsconfig,
        'packages/pkg/tsconfig.test.json': json({
          liminaOptions: {
            outputs: {},
          },
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['test/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const solutionPath =
          '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json';
        const solutionConfig = JSON.parse(
          await readFile(path.join(fixture.rootDir, solutionPath), 'utf8'),
        ) as {
          references: { path: string }[];
        };

        expect(result.manifest.checkers.tsc?.configToOutputBuild).toMatchObject(
          {
            'packages/pkg/tsconfig.json': {
              kind: 'solution',
              path: solutionPath,
            },
          },
        );
        expect(solutionConfig.references).toEqual([
          {
            path: '../../../projects/packages/pkg/tsconfig.lib.output.json',
          },
          {
            path: '../../../projects/packages/pkg/tsconfig.test.output.json',
          },
        ]);
        expect(JSON.stringify(solutionConfig)).not.toContain('.dts.json');
      },
    );
  });

  it('rejects multiple output build owners for shared output source configs', async () => {
    await withFixture(
      {
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/shared/src/index.ts': 'export const value = 1;\n',
        'packages/shared/tsconfig.lib.json': outputTsconfig,
      },
      async (fixture) => {
        let thrown: unknown;

        try {
          await fixture.prepare({
            tsgo: {
              include: ['packages/one/tsconfig.json'],
            },
            tsc: {
              include: ['packages/two/tsconfig.json'],
            },
          });
        } catch (error) {
          thrown = error;
        }

        expect(String(thrown)).toContain('Checker ownership conflict');
        expect(String(thrown)).toContain('packages/shared/tsconfig.lib.json');
        expect(String(thrown)).toContain('checker: tsc');
        expect(String(thrown)).toContain('checker: tsgo');
      },
    );
  });

  it('rejects output build owner collisions independent of checker engine', async () => {
    await withFixture(
      {
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/shared/src/index.ts': 'export const value = 1;\n',
        'packages/shared/tsconfig.lib.json': outputTsconfig,
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/one/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/two/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('rejects invalid output options and outputs on solution configs', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          files: [],
          liminaOptions: {
            outputs: {},
          },
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: {
            outputs: {
              declarationMap: 'true',
              unexpected: 'value',
            },
          },
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow(
          'liminaOptions.outputs is only allowed on ordinary source leaf configs',
        );
        await expect(fixture.prepare()).rejects.toThrow(
          'liminaOptions.outputs.unexpected',
        );
        await expect(fixture.prepare()).rejects.toThrow(
          'liminaOptions.outputs.declarationMap',
        );
      },
    );
  });

  it('rejects output-enabled managed project references without dependency outputs', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { coreValue } from '../../core/src/index';\nexport const value = coreValue;\n",
        'packages/app/tsconfig.json': outputTsconfig,
        'packages/core/src/index.ts': 'export const coreValue = 1;\n',
        'packages/core/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/core/tsconfig.json',
              ],
            },
          }),
        ).rejects.toThrow(
          'Missing Limina output options for referenced source project',
        );
      },
    );
  });

  it('requires outputs on policy providers of an output-enabled consumer', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { coreValue } from '../../core/src/index';\nexport const value = coreValue;\n",
        'packages/app/tsconfig.json': outputTsconfig,
        'packages/core/src/index.d.ts':
          'export declare const coreValue: number;\n',
        'packages/core/tsconfig.json': tsConfig(['src/**/*.d.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/core/tsconfig.json',
              ],
            },
          }),
        ).rejects.toThrow(
          'Missing Limina output options for referenced source project',
        );
      },
    );
  });

  it('rejects checker include patterns that match non-entry tsconfig files', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/**/tsconfig*.json'],
            },
          }),
        ).rejects.toThrow('Checker include matched non-entry tsconfig files');
      },
    );
  });

  it('ignores isolated non-standard tsconfig files that no entry references', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/tsconfig.build.json': json({
          include: ['src/**/*.ts'],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.checkers.tsc?.sourceToDts).toEqual({
          'packages/pkg/tsconfig.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
        });
      },
    );
  });

  it('treats selected typecheck tsconfig.json files as declaration leaves', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          tsc: {
            include: ['packages/pkg/tsconfig.json'],
          },
        });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.json',
        ]);
        expect(result.manifest.checkers.tsc?.sourceToDts).toMatchObject({
          'packages/pkg/tsconfig.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
        });
        expect(result.manifest.checkers.tsc?.sourceToBuild).toMatchObject({
          'packages/pkg/tsconfig.json': {
            kind: 'project',
            path: '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
          },
        });
      },
    );
  });

  it('expands selected solution tsconfig references into generated declaration leaves', async () => {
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
        'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          tsc: {
            include: ['tsconfig.json'],
          },
        });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.lib.json',
          'packages/pkg/tsconfig.test.json',
        ]);

        const buildConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/tsconfig.build.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(buildConfig.references).toEqual([
          {
            path: './projects/packages/pkg/tsconfig.lib.dts.json',
          },
          {
            path: './projects/packages/pkg/tsconfig.test.dts.json',
          },
        ]);

        const rootSolutionConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/solutions/tsconfig.build.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(rootSolutionConfig.references).toEqual([
          {
            path: '../projects/packages/pkg/tsconfig.lib.dts.json',
          },
          {
            path: '../projects/packages/pkg/tsconfig.test.dts.json',
          },
        ]);

        const packageSolutionConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/solutions/packages/pkg/tsconfig.build.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(packageSolutionConfig.references).toEqual([
          {
            path: '../../../projects/packages/pkg/tsconfig.lib.dts.json',
          },
          {
            path: '../../../projects/packages/pkg/tsconfig.test.dts.json',
          },
        ]);
        expect(result.manifest.checkers.tsc?.sourceToDts).toMatchObject({
          'packages/pkg/tsconfig.lib.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
          'packages/pkg/tsconfig.test.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.test.dts.json',
        });
        expect(result.manifest.checkers.tsc?.sourceToBuild).toMatchObject({
          'tsconfig.json': {
            kind: 'solution',
            path: '.limina/tsconfig/checkers/tsc/solutions/tsconfig.build.json',
          },
          'packages/pkg/tsconfig.json': {
            kind: 'solution',
            path: '.limina/tsconfig/checkers/tsc/solutions/packages/pkg/tsconfig.build.json',
          },
          'packages/pkg/tsconfig.lib.json': {
            kind: 'project',
            path: '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
          },
        });
      },
    );
  });

  it('does not apply checker entry exclude to solution references', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/vue/index.ts': 'export const vueValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './vue/tsconfig.json',
        ]),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/vue/tsconfig.json': tsConfig(['*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          tsc: {
            include: ['packages/pkg/tsconfig.json'],
            exclude: ['packages/pkg/vue/tsconfig.json'],
          },
        });

        expect(result.manifest.checkers.tsc?.roots).toEqual([
          'packages/pkg/tsconfig.lib.json',
          'packages/pkg/vue/tsconfig.json',
        ]);
        expect(result.manifest.checkers.tsc?.sourceToDts).toEqual({
          'packages/pkg/tsconfig.lib.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
          'packages/pkg/vue/tsconfig.json':
            '.limina/tsconfig/checkers/tsc/projects/packages/pkg/vue/tsconfig.dts.json',
        });
      },
    );
  });

  it('rejects source tsconfig.json entries that still declare project references', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
            },
          }),
        ).rejects.toThrow(
          'Source typecheck config declares project references',
        );
      },
    );
  });

  it('uses Vue checker files when deciding whether a default config is a solution', async () => {
    await withFixture(
      {
        'packages/pkg/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/pkg/tsconfig.json': json({
          include: ['src/**/*'],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.vue']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            'vue-tsc': {
              include: ['packages/pkg/tsconfig.json'],
            },
          }),
        ).rejects.toThrow(
          'Source typecheck config declares project references',
        );
      },
    );
  });

  it('rejects overlapping checker entry configs', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/pkg/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('preserves overlapping explicit sources and rejects different native checker engines', async () => {
    await withFixture(
      {
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/shared/src/index.ts': 'export const value = 1;\n',
        'packages/shared/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const shared = await fixture.prepare({
          tsc: {
            include: [
              'packages/one/tsconfig.json',
              'packages/two/tsconfig.json',
            ],
          },
        });
        const source = fixture.path('packages/shared/tsconfig.lib.json');
        expect(shared.governedSources.get('tsc')?.size).toBe(1);
        expect(
          shared.ownershipPlan.typeConfigs
            .get(source)
            ?.evidence.filter((entry) => entry.source === 'explicit')
            .map((entry) => entry.configPath)
            .sort((left, right) => left.localeCompare(right)),
        ).toEqual([
          fixture.path('packages/one/tsconfig.json'),
          fixture.path('packages/two/tsconfig.json'),
        ]);
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/one/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/two/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('packages/shared/tsconfig.lib.json');
      },
    );
  });

  it('rejects different-preset primary owners that share a solution-expanded leaf', async () => {
    await withFixture(
      {
        'packages/one/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/two/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/shared/src/index.ts': 'export const value = 1;\n',
        'packages/shared/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/two/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/one/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('keeps a wildcard-only config under Native semantics when a Vue root is added', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue': '<template><div /></template>\n',
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*']),
      },
      async (fixture) => {
        const result = await fixture.prepare({ auto: {} });
        expect(result.manifest.ownership.configs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              config: 'packages/app/tsconfig.json',
              owner: 'tsc',
            }),
          ]),
        );
      },
    );
  });

  it('rejects cross-preset capability overlap on one source config', async () => {
    await withFixture(
      {
        'packages/ts/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/vue/tsconfig.json': solutionConfig([
          '../shared/tsconfig.lib.json',
        ]),
        'packages/shared/src/App.vue': '<template><div /></template>\n',
        'packages/shared/src/index.ts': 'export const value = 1;\n',
        'packages/shared/tsconfig.lib.json': tsConfig(['src/**/*']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/ts/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/vue/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('ignores VitePress fenced imports while retaining real generated references', async () => {
    await withFixture(
      {
        'packages/app/package.json': json({
          name: '@fixture/app',
          private: true,
        }),
        'packages/app/src/Page.md': [
          '# Page',
          '',
          '```vue',
          "<script setup>import '../../missing/src/value';</script>",
          '```',
          '',
          '<script setup lang="ts">',
          "import { value } from '../../shared/src/value';",
          'void value;',
          '</script>',
          '',
        ].join('\n'),
        'packages/app/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*'],
          vueCompilerOptions: { vitePressExtensions: ['.md'] },
        }),
        'packages/shared/package.json': json({
          name: '@fixture/shared',
          private: true,
        }),
        'packages/shared/src/value.ts': 'export const value = true;\n',
        'packages/shared/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          'vue-tsc': { include: ['packages/app/tsconfig.json'] },
        });

        expect(
          result.manifest.dependencyEdges.map((edge) => ({
            fromChecker: edge.fromChecker,
            importedSpecifier: edge.importedSpecifier,
            toChecker: edge.toChecker,
          })),
        ).toEqual([
          {
            fromChecker: 'vue-tsc',
            importedSpecifier: '../../shared/src/value',
            toChecker: 'vue-tsc',
          },
        ]);
        expect(await readAppReferences(fixture.rootDir, 'vue-tsc')).toEqual([
          {
            path: '../shared/tsconfig.dts.json',
          },
        ]);
      },
    );
  });

  it('retains denied Native relations between incompatible checker components', async () => {
    const projectConfig = () =>
      json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      });
    const imports = Array.from(
      { length: 8 },
      (_, index) =>
        `import type { Value as V${index} } from '../../theme/src/index';\nexport type T${index} = V${index};`,
    ).join('\n');
    await withFixture(
      {
        'packages/app/src/index.ts': imports,
        'packages/app/tsconfig.json': projectConfig(),
        'packages/other/src/index.ts': imports,
        'packages/other/tsconfig.json': projectConfig(),
        'packages/theme/src/index.ts': 'export interface Value { x: string }',
        'packages/theme/tsconfig.json': projectConfig(),
      },
      async (fixture) => {
        const selectedConfig: ResolvedLiminaConfig = {
          ...fixture.config,
          regions: {
            scope: fixture.config.regions?.scope,
            checkers: {
              tsc: { include: ['packages/app/tsconfig.json'] },
              tsgo: {
                include: [
                  'packages/other/tsconfig.json',
                  'packages/theme/tsconfig.json',
                ],
              },
            },
          },
          graph: {
            rules: [
              {
                from: 'packages/app/tsconfig.json',
                deny: {
                  refs: [
                    {
                      path: 'packages/theme/tsconfig.json',
                      reason: 'separate component',
                    },
                  ],
                },
              },
            ],
          },
        };

        await expect(
          resolveGeneratedGraphCheckers(selectedConfig),
        ).rejects.toThrow('Build checker ownership conflict');

        await expect(
          resolveGeneratedGraphCheckers({
            ...selectedConfig,
            graph: { rules: [] },
          }),
        ).rejects.toThrow('Build checker ownership conflict');
      },
    );
  });

  it('rejects different build checker identities in one import component', async () => {
    await withFixture(
      {
        'packages/app-entry/tsconfig.json': json({
          include: [],
          references: [{ path: '../app' }],
        }),
        'packages/theme-entry/tsconfig.json': json({
          include: [],
          references: [{ path: '../theme' }],
        }),
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const preparation = fixture.prepare({
          tsc: {
            include: ['packages/app-entry/tsconfig.json'],
          },
          tsgo: {
            include: ['packages/theme-entry/tsconfig.json'],
          },
        });
        await expect(preparation).rejects.toThrow(
          'Build checker ownership conflict',
        );
        await expect(preparation).rejects.toThrow(
          'origin: explicit at packages/app-entry/tsconfig.json',
        );
        await expect(preparation).rejects.toThrow(
          'origin: explicit at packages/theme-entry/tsconfig.json',
        );
      },
    );
  });

  it('rejects duplicate primary providers before provider selection', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme-ts/tsconfig.json': solutionConfig([
          '../theme/tsconfig.lib.json',
        ]),
        'packages/theme-vue/tsconfig.json': solutionConfig([
          '../theme/tsconfig.lib.json',
        ]),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/theme-ts/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme-vue/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('rejects an explicitly tsc-owned consumer of an untyped vue-tsc source', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(
          fixture.prepare({
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme/tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Build checker ownership conflict');
      },
    );
  });

  it('rejects a provider reached through conflicting inherited checker paths', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme-one/tsconfig.json': solutionConfig([
          '../theme/tsconfig.lib.json',
        ]),
        'packages/theme-two/tsconfig.json': solutionConfig([
          '../theme/tsconfig.lib.json',
        ]),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        let thrown: unknown;

        try {
          await fixture.prepare({
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/theme-one/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme-two/tsconfig.json'],
            },
          });
        } catch (error) {
          thrown = error;
        }

        expect(String(thrown)).toContain('Checker ownership conflict');
        expect(String(thrown)).toContain('tsgo');
        expect(String(thrown)).toContain('vue-tsc');
        expect(thrown).toBeInstanceOf(LiminaStructuredError);

        const issue = (thrown as LiminaStructuredError).issues.find(
          (item) => item.title === 'Checker ownership conflict',
        );

        expect(issue).toMatchObject({
          title: 'Checker ownership conflict',
        });
        expect(
          existsSync(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/app/projects/packages/app/tsconfig.dts.json',
            ),
          ),
        ).toBe(false);
      },
    );
  });

  it('does not infer declaration references or provider edges from require.resolve imports', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "export const themePath = require.resolve('../../theme/src/theme');\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          tsc: {
            include: ['packages/app/tsconfig.json'],
          },
          'vue-tsc': {
            include: ['packages/theme/tsconfig.json'],
          },
        });

        expect(result.manifest.dependencyEdges).toEqual([]);
        expect(result.dependencyEdges).toEqual([]);
        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it.each(['ts', 'tsx'] as const)(
    'writes same-checker declaration references for static %s imports',
    async (extension) => {
      await withFixture(
        {
          [`packages/app/src/index.${extension}`]:
            "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
          'packages/app/tsconfig.json': tsConfig([`src/**/*.${extension}`]),
          'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
          'packages/theme/tsconfig.json': tsConfig(['src/**/*.ts']),
        },
        async (fixture) => {
          await fixture.prepare({
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
            },
          });

          const generatedConfig = JSON.parse(
            await readFile(
              path.join(
                fixture.rootDir,
                '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json',
              ),
              'utf8',
            ),
          ) as {
            references: { path: string }[];
          };

          expect(generatedConfig.references).toEqual([
            {
              path: '../theme/tsconfig.dts.json',
            },
          ]);
        },
      );
    },
  );

  it('writes a policy reference for a uniquely covered TypeScript declaration', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/index';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/theme/src/index.d.ts':
          'export declare const themeValue: number;\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.d.ts']),
      },
      async (fixture) => {
        await fixture.prepare({
          tsc: {
            include: [
              'packages/app/tsconfig.json',
              'packages/theme/tsconfig.json',
            ],
          },
        });

        const generatedConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(generatedConfig.references).toEqual([
          { path: '../theme/tsconfig.dts.json' },
        ]);
      },
    );
  });

  function linkProvider(rootDirectory: string) {
    return linkWorkspacePackage(
      rootDirectory,
      'packages/app',
      'packages/provider',
      '@example/provider',
    );
  }

  function providerCheckers() {
    return {
      tsc: {
        include: [
          'packages/app/tsconfig.json',
          'packages/provider/tsconfig.json',
        ],
      },
    };
  }

  it.each([false, true])(
    'projects governed workspace source through node_modules when preserveSymlinks=false and keeps preserveSymlinks=true uncovered (preserveSymlinks=%s)',
    async (preserveSymlinks) => {
      await withFixture(
        {
          'packages/app/package.json': json({
            name: '@example/app',
            private: true,
            type: 'module',
          }),
          'packages/app/src/index.ts': [
            "import { providerValue } from '@example/provider';",
            "import virtualValue from 'virtual-foreign';",
            'void providerValue;',
            'void virtualValue;',
            '',
          ].join('\n'),
          'packages/app/tsconfig.json': tsConfig(['src/**/*.ts'], {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            preserveSymlinks,
          }),
          'packages/provider/package.json': json({
            exports: { '.': './src/index.ts' },
            name: '@example/provider',
            type: 'module',
          }),
          'packages/provider/src/env.d.ts': [
            "declare module 'virtual-foreign' {",
            '  const value: true;',
            '  export default value;',
            '}',
            '',
          ].join('\n'),
          'packages/provider/src/index.ts': [
            '/// <reference path="./env.d.ts" />',
            'export const providerValue = 1;',
            '',
          ].join('\n'),
          'packages/provider/tsconfig.json': tsConfig(['src/**/*.ts'], {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
          }),
        },
        async (fixture) => {
          await linkProvider(fixture.rootDir);
          const result = await fixture.prepare(providerCheckers());
          const appConfigPath = fixture.path('packages/app/tsconfig.json');
          const providerConfigPath = fixture.path(
            'packages/provider/tsconfig.json',
          );
          const providerSourcePath = fixture.path(
            'packages/provider/src/index.ts',
          );
          const facts = result.ownershipPlan.dependencyFacts.filter(
            (fact) => fact.consumerConfigPath === appConfigPath,
          );

          expect(
            facts.find(
              (fact) => fact.importRecord.specifier === '@example/provider',
            ),
          ).toMatchObject(
            preserveSymlinks
              ? {
                  physicalTargetProvenance: null,
                  typeEvidenceKind: 'unobserved',
                  referenceRequirement: null,
                  nativeEvidence: {
                    obligation: { existence: { state: 'absent' } },
                  },
                }
              : {
                  physicalTargetProvenance: 'checker-source',
                  typeEvidenceKind: 'unobserved',
                  referenceRequirement: {
                    kind: 'compiler-membership',
                    targetFileName: providerSourcePath,
                  },
                  nativeEvidence: {
                    obligation: { existence: { state: 'present' } },
                  },
                },
          );
          expect(
            result.dependencyEdges.map((edge) => [
              edge.fromConfigPath,
              edge.toConfigPath,
            ]),
          ).toEqual(
            preserveSymlinks ? [] : [[appConfigPath, providerConfigPath]],
          );
          expect(
            facts.filter(
              (fact) => fact.importRecord.specifier === 'virtual-foreign',
            ),
          ).toEqual([]);
        },
      );
    },
  );

  function managedOutputConfig(sourceRoot = 'src') {
    return json({
      compilerOptions: STANDARD_COMPILER_OPTIONS,
      include: [`${sourceRoot}/**/*.ts`],
      liminaOptions: { outputs: { rootDir: sourceRoot, outDir: 'dist' } },
    });
  }

  const providerConsumer = {
    'packages/app/src/index.ts':
      "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
    'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
  };
  const publishedProvider = {
    'packages/provider/dist/index.d.ts':
      'export declare const providerValue: number;\n',
    'packages/provider/dist/index.js': 'export const providerValue = 1;\n',
    'packages/provider/package.json': json({
      exports: {
        '.': {
          types: './dist/index.d.ts',
          default: './dist/index.js',
        },
      },
      name: '@example/provider',
      type: 'module',
    }),
  };
  const managedProvider = {
    ...publishedProvider,
    'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
    'packages/provider/tsconfig.json': managedOutputConfig(),
  };

  it('keeps same-checker managed output declarations as artifact boundaries', async () => {
    await withFixture(
      {
        ...providerConsumer,
        ...managedProvider,
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        const result = await fixture.prepare(providerCheckers());

        expect(result.manifest.dependencyEdges).toEqual([]);
        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it('keeps Vue managed output declarations as artifact boundaries', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue':
          '<script setup lang="ts">\nimport Button from \'@example/theme\';\nvoid Button;\n</script>\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*.vue']),
        'packages/theme/dist/Button.js': `export default {};
`,
        'packages/theme/dist/Button.vue.d.ts': `declare const Button: unknown;
export default Button;
`,
        'packages/theme/package.json': json({
          exports: {
            '.': {
              default: './dist/Button.js',
              types: './dist/Button.vue.d.ts',
            },
          },
          name: '@example/theme',
          type: 'module',
        }),
        'packages/theme/src/Button.vue':
          '<script setup lang="ts">const label = "Button";</script>\n',
        'packages/theme/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.vue'],
          liminaOptions: {
            outputs: {
              outDir: 'dist',
              rootDir: 'src',
            },
          },
        }),
      },
      async (fixture) => {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/app',
          'packages/theme',
          '@example/theme',
        );

        const result = await fixture.prepare({
          'vue-tsc': {
            include: [
              'packages/app/tsconfig.json',
              'packages/theme/tsconfig.json',
            ],
          },
        });

        expect(result.manifest.dependencyEdges).toEqual([]);
        await expect(
          readAppReferences(fixture.rootDir, 'vue-tsc'),
        ).resolves.toEqual([]);
      },
    );
  });

  it('does not schedule output builds for existing managed declarations', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
        'packages/app/tsconfig.json': managedOutputConfig(),
        ...managedProvider,
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        const result = await fixture.prepare(providerCheckers());

        const outputConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/outputs/projects/packages/app/tsconfig.output.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(result.manifest.dependencyEdges).toEqual([]);
        expect(outputConfig.references).toEqual([]);
      },
    );
  });

  it('keeps unowned declarations under outDir as declaration boundaries', async () => {
    await withFixture(
      {
        ...providerConsumer,
        ...publishedProvider,
        'packages/provider/src/other.ts': 'export const otherValue = 1;\n',
        'packages/provider/tsconfig.json': managedOutputConfig(),
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        await fixture.prepare(providerCheckers());

        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it('references source-owned package declarations without requiring output emission', async () => {
    await withFixture(
      {
        ...providerConsumer,
        'packages/provider/package.json': json({
          exports: {
            '.': {
              types: './src/index.d.ts',
            },
          },
          name: '@example/provider',
          type: 'module',
        }),
        'packages/provider/src/index.d.ts':
          'export declare const providerValue: number;\n',
        'packages/provider/tsconfig.json': tsConfig(['src/**/*.d.ts']),
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        await fixture.prepare(providerCheckers());

        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([
          { path: '../provider/tsconfig.dts.json' },
        ]);
      },
    );
  });

  it('keeps ambiguous managed output declarations as declaration boundaries', async () => {
    await withFixture(
      {
        ...providerConsumer,
        ...publishedProvider,
        'packages/provider/src-a/index.ts': 'export const providerValue = 1;\n',
        'packages/provider/src-b/index.ts': 'export const providerValue = 1;\n',
        'packages/provider/tsconfig.a.json': managedOutputConfig('src-a'),
        'packages/provider/tsconfig.b.json': managedOutputConfig('src-b'),
        'packages/provider/tsconfig.json': solutionConfig([
          './tsconfig.a.json',
          './tsconfig.b.json',
        ]),
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        await fixture.prepare(providerCheckers());

        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it('keeps denied managed output declarations as artifact boundaries', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
        'packages/app/tsconfig.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
        }),
        ...managedProvider,
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          regions: {
            scope: fixture.config.regions?.scope,
            checkers: providerCheckers(),
          },
          graph: {
            rules: [
              {
                from: 'packages/app/tsconfig.json',
                deny: {
                  refs: [
                    {
                      path: 'packages/provider/tsconfig.json',
                      reason: 'blocked',
                    },
                  ],
                },
              },
            ],
          },
        });

        expect(result.manifest.dependencyEdges).toEqual([]);
        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it('allows cross-checker consumption of an existing managed declaration', async () => {
    await withFixture(
      {
        ...providerConsumer,
        ...managedProvider,
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        const result = await fixture.prepare({
          tsc: {
            include: ['packages/app/tsconfig.json'],
          },
          tsgo: {
            include: ['packages/provider/tsconfig.json'],
          },
        });

        expect(result.manifest.ownership.configs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              config: 'packages/app/tsconfig.json',
              owner: 'tsc',
            }),
            expect.objectContaining({
              config: 'packages/provider/tsconfig.json',
              owner: 'tsgo',
            }),
          ]),
        );
        expect(result.manifest.dependencyEdges).toEqual([]);
        await expect(readAppReferences(fixture.rootDir)).resolves.toEqual([]);
      },
    );
  });

  it('rejects a solution constraint that conflicts with an explicitly owned output leaf', async () => {
    await withFixture(
      {
        ...providerConsumer,
        ...managedProvider,
        'tsconfig.json': solutionConfig(['./packages/provider/tsconfig.json']),
      },
      async (fixture) => {
        await linkProvider(fixture.rootDir);

        await expect(
          fixture.prepare({
            ...providerCheckers(),
            'vue-tsc': {
              include: ['tsconfig.json'],
            },
          }),
        ).rejects.toThrow('Checker ownership conflict');
      },
    );
  });

  it('writes references for Vue source providers governed by vue-tsc', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue':
          '<script setup lang="ts">\nimport Theme from \'../../theme/src/Theme.vue\';\nvoid Theme;\n</script>\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*.vue']),
        'packages/theme/src/Theme.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.vue']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          'vue-tsc': {
            include: [
              'packages/app/tsconfig.json',
              'packages/theme/tsconfig.json',
            ],
          },
        });

        expect(result.manifest.dependencyEdges).toMatchObject([
          {
            cacheReuse: 'reusable',
            fromChecker: 'vue-tsc',
            kind: 'declaration-provider',
            toChecker: 'vue-tsc',
          },
        ]);

        const generatedConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(generatedConfig.references).toEqual([
          {
            path: '../theme/tsconfig.dts.json',
          },
        ]);
      },
    );
  });

  it('keeps physical and missing resource modules out of the Vue provider graph', async () => {
    await withFixture(
      {
        'packages/app/src/App.vue': [
          '<script setup lang="ts">',
          "import Theme from '../../theme/src/Theme.vue';",
          "import './style.css';",
          "import './icon.svg';",
          "import './data.yaml';",
          "import './readme.txt';",
          "import './missing.css';",
          'void Theme;',
          '</script>',
          '',
        ].join('\n'),
        'packages/app/src/data.yaml': 'value: true\n',
        'packages/app/src/icon.svg': '<svg />\n',
        'packages/app/src/readme.txt': 'resource\n',
        'packages/app/src/style.css': '.root {}\n',
        'packages/app/tsconfig.json': tsConfig(['src/**/*.vue']),
        'packages/theme/src/Theme.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.vue']),
      },
      async (fixture) => {
        const result = await fixture.prepare({
          'vue-tsc': {
            include: [
              'packages/app/tsconfig.json',
              'packages/theme/tsconfig.json',
            ],
          },
        });

        expect(result.manifest.dependencyEdges).toMatchObject([
          {
            cacheReuse: 'reusable',
            fromChecker: 'vue-tsc',
            kind: 'declaration-provider',
            toChecker: 'vue-tsc',
          },
        ]);
        expect(await readAppReferences(fixture.rootDir, 'vue-tsc')).toEqual([
          {
            path: '../theme/tsconfig.dts.json',
          },
        ]);
      },
    );
  });

  it('references the context of a cross-project hand-written arbitrary-extension declaration', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import className from '../../theme/src/button.css';\nexport const value = className;\n",
        'packages/app/tsconfig.json': tsConfig(['src/**/*.ts'], {
          allowArbitraryExtensions: true,
        }),
        'packages/theme/src/button.css': '.button {}\n',
        'packages/theme/src/button.d.css.ts': `declare const className: string;
export default className;
`,
        'packages/theme/tsconfig.json': tsConfig(['src/**/*.ts'], {
          allowArbitraryExtensions: true,
        }),
      },
      async (fixture) => {
        const result = await fixture.prepare();

        expect(result.manifest.dependencyEdges).toMatchObject([
          {
            kind: 'declaration-provider',
            toConfig: 'packages/theme/tsconfig.json',
          },
        ]);
        expect(await readAppReferences(fixture.rootDir)).toEqual([
          { path: '../theme/tsconfig.dts.json' },
        ]);
      },
    );
  });

  it.each(['tsc', 'tsgo'] as const)(
    'keeps an explicit %s semantic miss final without calling Oxc',
    async (checkerName) => {
      await withFixture(
        {
          'packages/app/src/index.ts':
            "import Theme from '../../theme/src/Theme.vue';\nexport const value = Theme;\n",
          'packages/app/tsconfig.json': tsConfig(['src/**/*.ts']),
          'packages/theme/src/Theme.vue':
            '<script setup lang="ts">const value = 1;</script>\n',
          'packages/theme/tsconfig.json': tsConfig(['src/**/*.vue']),
        },
        async (fixture) => {
          const importAnalysis = createImportAnalysisContext();
          const resolveOxcImport = vi.fn(importAnalysis.resolveOxcImport);

          const result = await fixture.prepare(
            {
              [checkerName]: {
                include: ['packages/app/tsconfig.json'],
              },
            },
            {
              importAnalysisContext: {
                ...importAnalysis,
                resolveOxcImport,
              },
            },
          );
          expect(resolveOxcImport).not.toHaveBeenCalled();
          expect(result.manifest.dependencyEdges).toEqual([]);
        },
      );
    },
  );

  it.each([1, 2, 3, 4])(
    'uses manifest v%s as an ownership ledger while removing stale generated files',
    async (manifestVersion) => {
      await withFixture(
        {
          '.limina/manifest.json': json({
            generatedBy: 'limina',
            ownedArtifacts: [
              'tsconfig/checkers/tsc/projects/stale/tsconfig.dts.json',
              'manifest.json',
            ],
            version: manifestVersion,
          }),
          '.limina/tsconfig/checkers/tsc/projects/stale/tsconfig.dts.json':
            '{}\n',
          'packages/pkg/src/index.ts': 'export const value = 1;\n',
          'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
        },
        async (fixture) => {
          await fixture.prepare();

          expect(
            existsSync(
              path.join(
                fixture.rootDir,
                '.limina/tsconfig/checkers/tsc/projects/stale/tsconfig.dts.json',
              ),
            ),
          ).toBe(false);
          const manifest = JSON.parse(
            await readFile(
              path.join(fixture.rootDir, '.limina/manifest.json'),
              'utf8',
            ),
          ) as { version: number };
          expect(manifest.version).toBe(7);
        },
      );
    },
  );

  it.each([
    {
      manifest: '{',
      name: 'malformed JSON',
    },
    {
      manifest: json({
        generatedBy: 'limina',
        ownedArtifacts: ['manifest.json'],
        version: 8,
      }),
      name: 'a future version',
    },
  ])('rejects an existing manifest with $name', async ({ manifest }) => {
    await withFixture(
      {
        '.limina/manifest.json': manifest,
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow();
      },
    );
  });

  it('writes implicit references as generated declaration references', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/tsconfig.lib.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../core/tsconfig.lib.json',
                reason: 'Loaded by a generated route manifest.',
              },
              {
                path: '../core/tsconfig.lib.json',
                reason: 'Duplicate dynamic source edge.',
              },
            ],
          },
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
        }),
        'packages/core/src/index.ts': 'export const coreValue = 1;\n',
        'packages/core/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/core/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await fixture.prepare();

        const generatedConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.lib.dts.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(generatedConfig.references).toEqual([
          {
            path: '../core/tsconfig.lib.dts.json',
          },
        ]);
      },
    );
  });

  it('deduplicates implicit references that static imports also prove', async () => {
    await withFixture(
      {
        'packages/pkg/node.ts': 'export const nodeValue = 1;\n',
        'packages/pkg/runtime.ts':
          "import { nodeValue } from './node';\nexport const runtimeValue = nodeValue;\n",
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.node.json',
          './tsconfig.runtime.json',
        ]),
        'packages/pkg/tsconfig.node.json': tsConfig(['node.ts']),
        'packages/pkg/tsconfig.runtime.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: './tsconfig.node.json',
                reason: 'Also loaded dynamically by the runtime manifest.',
              },
            ],
          },
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['runtime.ts'],
        }),
      },
      async (fixture) => {
        await fixture.prepare();

        const generatedConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.runtime.dts.json',
            ),
            'utf8',
          ),
        ) as {
          references: { path: string }[];
        };

        expect(generatedConfig.references).toEqual([
          {
            path: './tsconfig.node.dts.json',
          },
        ]);
      },
    );
  });

  const invalidImplicitReferenceCases: {
    expected: string;
    files: Record<string, string>;
    name: string;
  }[] = [
    {
      expected: 'implicitRefs must be an array',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: true,
          },
          include: ['src/**/*.ts'],
        }),
      },
      name: 'non-array implicitRefs',
    },
    {
      expected: 'implicitRefs reason is required',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../core/tsconfig.json',
                reason: '',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/core/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      name: 'empty reason',
    },
    {
      expected:
        'implicitRefs path must point to an existing ordinary source tsconfig',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../missing/tsconfig.json',
                reason: 'Loaded dynamically.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
      },
      name: 'missing target',
    },
    {
      expected: 'implicitRefs must not reference the declaring tsconfig',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: './tsconfig.json',
                reason: 'Self references are not valid.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
      },
      name: 'self reference',
    },
    {
      expected: 'implicitRefs path must point to a tsconfig*.json file',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../core/project.json',
                reason: 'Loaded dynamically.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/core/project.json': json({
          files: [],
        }),
      },
      name: 'non-tsconfig target',
    },
    {
      expected:
        'Unable to map Limina implicit reference to a generated declaration project',
      files: {
        '.limina/tsconfig/checkers/tsc/projects/packages/core/tsconfig.dts.json':
          json({
            files: [],
          }),
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../../.limina/tsconfig/checkers/tsc/projects/packages/core/tsconfig.dts.json',
                reason: 'Loaded dynamically.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
      },
      name: 'out-of-region generated target',
    },
    {
      expected:
        'implicitRefs must point to an ordinary source tsconfig selected by the same checker.include set',
      files: {
        'external/src/index.ts': 'export const value = 1;\n',
        'external/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../../external/tsconfig.json',
                reason: 'Loaded dynamically.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
      },
      name: 'unselected target',
    },
  ];

  it.each(invalidImplicitReferenceCases)(
    'rejects invalid implicit references: $name',
    async (caseValue) => {
      await withFixture(
        {
          'packages/app/src/index.ts': 'export const value = 1;\n',
          'packages/core/src/index.ts': 'export const coreValue = 1;\n',
          ...caseValue.files,
        },
        async (fixture) => {
          const config =
            caseValue.name === 'unselected target'
              ? fixture.withCheckers({
                  auto: { exclude: ['external/tsconfig.json'] },
                  tsc: { include: ['packages/**/tsconfig.json'] },
                })
              : fixture.config;
          await expect(prepareGeneratedTsconfigGraph(config)).rejects.toThrow(
            caseValue.expected,
          );
        },
      );
    },
  );

  it('rejects hand-maintained references in selected source configs', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/tsconfig.lib.json': json({
          compilerOptions: STANDARD_COMPILER_OPTIONS,
          include: ['src/**/*.ts'],
          references: [
            {
              path: '../core/tsconfig.lib.json',
            },
          ],
        }),
        'packages/core/src/index.ts': 'export const coreValue = 1;\n',
        'packages/core/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/core/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(fixture.prepare()).rejects.toThrow(
          'Source typecheck config declares project references',
        );
      },
    );
  });
});
