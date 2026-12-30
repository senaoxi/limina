import { loadConfig } from '#config/loader';
import { prepareProducerBuildPlan } from '#core/build-graph/runner';
import { parseProject } from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as generatedConfigs from '../core/build-graph/generated-configs';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import { VueSemanticContextManager } from '../core/vue-semantic/context';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { LiminaPreflightManager } from '../preflight/manager';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { createCheckerTarget } from '../typecheck/targets';
import {
  conditionalProviders,
  conditionalReferenceFiles,
  type ConditionalReferenceMode,
  expectConditionalReferenceEdges,
} from './helpers/conditional-reference-fixture';
import { solutionConfig } from './helpers/fixture-config';
import { stringifyConfig as json, writeText } from './helpers/fixture-files';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import {
  buildGeneratedProject,
  bundlerOptions,
  createFixture,
  directGeneratedReferences,
  edgePairs,
  execFileAsync,
  filesConfig,
  generatedBuildConfigs,
  generatedDeclaration,
  linkAstroToolchain,
  linkInstalledPackage,
  linkWorkspacePackage,
  parseGeneratedProject,
  readGeneratedIndexDeclaration,
  requireFromTest,
  runCheckerBuild,
  STANDARD_COMPILER_OPTIONS,
  tsConfig,
  withFixture,
} from './helpers/generated-graph-fixture';
import { observeNativeIssuance } from './helpers/issued-observation';
import { createFixturePathResolver, toPortablePath } from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const observed = observeNativeIssuance();

function checkTypeScriptInputs(
  configPath: string,
  expectedInputs: readonly string[],
): void {
  const project = parseGeneratedProject(configPath, { noEmit: true });
  const host = ts.createCompilerHost(project.options);
  const program = ts.createProgram({
    host,
    rootNames: project.fileNames,
    options: project.options,
    projectReferences: project.projectReferences,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(ts.formatDiagnostics(diagnostics, host)).toBe('');
  for (const input of expectedInputs) {
    expect(program.getSourceFile(input), input).toBeDefined();
  }
}

const promotionCompilerOptions = {
  module: 'ESNext',
  moduleResolution: 'Bundler',
  noLib: true,
  strict: true,
  types: [],
};

const astroPromotionProvider = {
  'packages/astro/package.json': json({
    name: '@fixture/astro',
    private: true,
    types: './src/theme.ts',
    dependencies: readAstroTestToolchain(requireFromTest).dependencies,
  }),
  'packages/astro/src/theme.ts': 'export const theme = 1;',
  'packages/astro/src/Page.astro': '<p>Astro</p>',
  'packages/astro/tsconfig.json': json({
    compilerOptions: promotionCompilerOptions,
    include: ['src/**/*.ts', 'src/**/*.astro'],
  }),
};

async function createAstroPromotionFixture(
  source: string,
  compilerOptions: Record<string, unknown> = {},
): ReturnType<typeof createFixture> {
  const fixture = await createFixture({
    ...astroPromotionProvider,
    'packages/app/src/index.ts': source,
    'packages/app/tsconfig.json': json({
      compilerOptions: { ...promotionCompilerOptions, ...compilerOptions },
      include: ['src/**/*.ts'],
    }),
  });
  fixture.config.regions!.checkers = { auto: {} };
  return fixture;
}

describe('framework promotion in graph preparation', () => {
  it('refuses an excluded declaration even after promoting its TypeScript consumer', async () => {
    const fixture = await createAstroPromotionFixture(
      "export { theme } from '../../astro/src/theme';\nexport type { Secret } from '../../outside/secret';",
    );
    try {
      await writeText(
        fixture.path('packages/outside/package.json'),
        json({ name: 'outside' }),
      );
      await writeText(
        fixture.path('packages/outside/secret.d.ts'),
        'export type Secret = string;',
      );
      fixture.config.regions!.scope = {
        exclude: [
          {
            kind: 'workspace-package',
            include: ['packages/outside'],
            reason: 'Separate governance',
          },
        ],
      };
      await expect(fixture.prepare()).rejects.toThrow(
        /Generated graph import crosses governance boundary[\s\S]*packages\/app\/src\/index\.ts/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('retains an unresolved declaration choice for a promoted TypeScript consumer', async () => {
    await withFixture(
      {
        ...astroPromotionProvider,
        'packages/app/src/index.ts':
          "export {theme} from '../../astro/src/theme';\nexport type {Shared} from '../../astro/src/shared';",
        'packages/app/tsconfig.json': filesConfig(
          ['src/index.ts'],
          promotionCompilerOptions,
        ),
        'packages/astro/src/shared.d.ts': 'export type Shared = string;',
        'packages/astro/src/Other.astro': '<p>Other</p>',
        'packages/astro/tsconfig.json': solutionConfig([
          './tsconfig.first.json',
          './tsconfig.other.json',
        ]),
        'packages/astro/tsconfig.first.json': json({
          compilerOptions: promotionCompilerOptions,
          include: ['src/Page.astro', 'src/shared.d.ts', 'src/theme.ts'],
        }),
        'packages/astro/tsconfig.other.json': json({
          compilerOptions: promotionCompilerOptions,
          include: ['src/Other.astro', 'src/shared.d.ts'],
        }),
      },
      async (fixture) => {
        fixture.config.regions!.checkers = {
          astro: { include: ['packages/astro/tsconfig.json'] },
        };

        await expect(fixture.prepare()).rejects.toThrow(
          /packages\/app\/tsconfig\.json: .*packages\/astro\/src\/shared\.d\.ts: Choose a declaration context/u,
        );
      },
    );
  });

  it('refuses a lost supplemental request even after a native import selected the same provider', async () => {
    const fixture = await createAstroPromotionFixture(
      "export { theme } from '../../astro/src/theme';\nexport { default as Page } from '../../astro/src/Page.astro';",
    );
    const manager = new LiminaPreflightManager({ config: fixture.config });
    try {
      const { ownershipPlan } = await manager.ensureOwnershipProjection();
      expect(
        ownershipPlan.typeConfigs.get(
          fixture.path('packages/app/tsconfig.json'),
        )?.finalOwner,
      ).toBe('astro');
      const assessments =
        manager.providers.projectDependencies.supplementalAssessments!;
      expect(assessments.shift()?.obligation.existence.state).toBe('unknown');
      await expect(
        manager.ensureGeneratedArtifactsMaterialized(),
      ).rejects.toThrow(/completeness|incomplete/iu);
      expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(false);
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('requires the issued noResolve supplement when authorizing its consumer', async () => {
    const fixture = await createAstroPromotionFixture(
      "export { default as Page } from '../../astro/src/Page.astro';",
      { noResolve: true },
    );
    const manager = new LiminaPreflightManager({ config: fixture.config });
    try {
      const { graph } = await manager.ensureGeneratedArtifactsMaterialized();
      const source = fixture.path('packages/app/tsconfig.json');
      const target = createCheckerTarget({
        checker: graph.checkers.find((item) => item.name === 'tsc')!,
        configPath: graph.sourceToDts.get('tsc')!.get(source)!,
        executionKind: 'build',
        projectRootDir: fixture.rootDir,
      });
      const admission = new ExecutionAdmission(manager, graph, [target]);
      const launch = vi.fn(() => Promise.resolve(true));
      const run = () =>
        admission.withAuthorizedTarget(target, 'launch', launch);
      const analysis = graph.dependencyAnalysis!;
      const assessments = analysis.supplementalAssessments!;
      expect(assessments).toMatchObject([
        { obligation: { existence: { state: 'absent' } } },
      ]);
      await expect(run()).resolves.toMatchObject({ state: 'executed' });
      analysis.supplementalAssessments = assessments.map((item) => ({
        ...item,
      }));
      await expect(run()).resolves.toMatchObject({
        state: 'refused',
        rejection: { decision: 'unavailable' },
      });
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('schedules a qualified Astro input with frozen TypeScript semantics', async () => {
    const fixture = await createAstroPromotionFixture(
      "import { theme } from '../../astro/src/theme'; export const value = theme;",
    );
    try {
      const graph = await fixture.prepare();
      expect(
        graph.ownershipPlan.typeConfigs.get(
          fixture.path('packages/app/tsconfig.json'),
        ),
      ).toMatchObject({
        finalOwner: 'astro',
        frozenSemanticAuthority: { family: 'typescript', source: 'baseline' },
      });
      expect(graph.manifest.dependencyEdges).toEqual([
        expect.objectContaining({
          kind: 'framework-schedule',
          fromChecker: 'astro',
          fromConfig: 'packages/app/tsconfig.json',
          toChecker: 'astro',
          toConfig: 'packages/astro/tsconfig.json',
          resolvedFile: 'packages/astro/src/theme.ts',
        }),
      ]);
      expect(graph.sourceToDts.get('astro')?.size ?? 0).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not suppress a configured type input with noResolve or invent its provider mapping', async () => {
    const fixture = await createAstroPromotionFixture('export {};', {
      noResolve: true,
      types: ['../astro'],
    });
    try {
      let failure: unknown;
      try {
        await fixture.prepare();
      } catch (error) {
        failure = error;
      }
      expect(failure).toHaveProperty(
        'message',
        expect.stringContaining(
          'Local types implementation input requires declared source membership or a qualified provider reference',
        ),
      );
      const { analysis } = failure as { analysis: DependencyAnalysisResult };
      const config = fixture.path('packages/app/tsconfig.json');
      const snapshot = analysis.nativeEvidence
        ?.map(observed)
        .find(({ snapshot }) =>
          snapshot.contexts.some((context) => context.inputs.config === config),
        )?.snapshot;
      const request = snapshot?.requests.find(
        (entry) => entry.specifier === '../astro',
      );
      expect(request).toMatchObject({
        channel: 'type-directive',
        sourceFile: null,
        entry: { kind: 'config', field: 'types[0]' },
      });
      const target = fixture.path('packages/astro/src/theme.ts');
      expect(snapshot?.resolutions).toContainEqual(
        expect.objectContaining({
          requestId: request?.id,
          state: 'resolved',
          target: expect.objectContaining({
            lexicalPath: target,
          }),
        }),
      );
      expect(snapshot?.obligations).toContainEqual(
        expect.objectContaining({
          requestIds: [request?.id],
          existence: { state: 'present', proof: expect.anything() },
          targetConfigId: null,
        }),
      );
      expect(analysis.candidate?.schedules).toEqual([]);
      expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a same-provider component request unavailable after a qualified TS import colors its consumer', async () => {
    const fixture = await createAstroPromotionFixture(
      "export { theme } from '../../astro/src/theme';\nexport { default as Page } from '../../astro/src/Page.astro';",
    );
    try {
      const preparation = fixture.prepare();
      await expect(preparation).rejects.toThrow(
        'framework-semantic-authority-required',
      );
      const obligation = expect.objectContaining({
        existence: expect.objectContaining({ state: 'unknown' }),
      });
      await expect(preparation).rejects.toMatchObject({
        analysis: {
          candidate: {
            references: [],
            schedules: [
              {
                from: fixture.path('packages/app/tsconfig.json'),
                to: fixture.path('packages/astro/tsconfig.json'),
              },
            ],
          },
          supplementalAssessments: [
            expect.objectContaining({
              occurrence: expect.objectContaining({
                line: 2,
                specifier: '../../astro/src/Page.astro',
              }),
              obligation,
            }),
          ],
          outcome: { buildAdmission: { state: 'unavailable' } },
        },
      });
      expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports both qualified source requests and their exact framework anchors', async () => {
    await withFixture(
      {
        ...astroPromotionProvider,
        'packages/app/src/index.ts': [
          "export { token } from '../../svelte/src/token';",
          "export { theme } from '../../astro/src/theme';",
        ].join('\n'),
        'packages/app/tsconfig.json': json({
          compilerOptions: promotionCompilerOptions,
          include: ['src/**/*.ts'],
        }),
        'packages/svelte/src/token.ts': 'export const token = 2;',
        'packages/svelte/src/Page.svelte': '<p>Svelte</p>',
        'packages/svelte/tsconfig.json': json({
          compilerOptions: promotionCompilerOptions,
          include: ['src/**/*.ts', 'src/**/*.svelte'],
        }),
      },
      async (fixture) => {
        fixture.config.regions!.checkers = { auto: {} };

        await expect(fixture.prepare()).rejects.toThrow(
          /Framework checker promotion conflict:[\s\S]+checker: astro[\s\S]+packages\/app\/src\/index\.ts:2 imports \.\.\/\.\.\/astro\/src\/theme[\s\S]+checker: svelte-check[\s\S]+packages\/app\/src\/index\.ts:1 imports \.\.\/\.\.\/svelte\/src\/token/u,
        );
      },
    );
  });

  it.each([
    {
      name: 'compiler import',
      source: "export { value } from '../../app/src/index';",
      liminaOptions: {},
      obligation: 'packages/build/src/index.ts:1 imports ../../app/src/index',
    },
    {
      name: 'implicit reference',
      source: 'export const unrelated = 0;',
      liminaOptions: {
        implicitRefs: [
          { path: '../app/tsconfig.json', reason: 'needs app declarations' },
        ],
      },
      obligation: 'liminaOptions.implicitRefs ../app/tsconfig.json',
    },
    {
      name: 'selected declaration context',
      source: "export type { ThemeSchema } from '../../app/src/schema';",
      liminaOptions: {},
      obligation:
        'selected declaration context for packages/app/src/schema.d.ts',
    },
    {
      name: 'compiler import while the promoted provider has an unavailable component',
      source: "export { value } from '../../app/src/index';",
      liminaOptions: {},
      obligation: 'packages/build/src/index.ts:1 imports ../../app/src/index',
      component:
        "export { default as Page } from '../../astro/src/Page.astro';",
    },
  ])(
    'rejects a build checker $name in the producer plan before filtering Astro projects',
    async ({ source, liminaOptions, obligation, component }) => {
      await withFixture(
        {
          ...astroPromotionProvider,
          'packages/app/src/schema.d.ts':
            'export interface ThemeSchema { value: number }',
          'packages/app/src/index.ts': [
            "export { theme as value } from '../../astro/src/theme';",
            component ?? '',
          ].join('\n'),
          'packages/app/tsconfig.json': json({
            compilerOptions: promotionCompilerOptions,
            include: ['src/**/*.ts'],
          }),
          'packages/build/src/index.ts': source,
          'packages/build/tsconfig.json': json({
            compilerOptions: promotionCompilerOptions,
            include: ['src/**/*.ts'],
            liminaOptions,
          }),
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            auto: {},
            tsc: { include: ['packages/build/tsconfig.json'] },
          };

          const artifactNamespace = createLiminaArtifactNamespace({
            generation: 0,
            rootDir: fixture.rootDir,
          });
          const plan = prepareProducerBuildPlan(fixture.config, {
            artifactNamespace,
          });
          await expect(plan).rejects.toThrow(
            'Build checker cannot reference a project promoted to a non-build checker',
          );
          await expect(plan).rejects.toThrow(obligation);
          const unavailable = expect.objectContaining({
            occurrence: expect.objectContaining({
              specifier: '../../astro/src/Page.astro',
            }),
            obligation: expect.objectContaining({
              existence: expect.objectContaining({ state: 'unknown' }),
            }),
          });
          await expect(plan).rejects.toMatchObject({
            analysis: {
              outcome: { buildAdmission: { state: 'denied' } },
              supplementalAssessments:
                component === undefined ? [] : [unavailable],
            },
          });
          expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
        },
      );
    },
  );

  it('projects only the buildable members of a mixed auto solution after promotion', async () => {
    await withFixture(
      {
        ...astroPromotionProvider,
        'packages/app/tsconfig.json': solutionConfig([
          './tsconfig.primary.json',
          './tsconfig.secondary.json',
        ]),
        'packages/app/tsconfig.primary.json': filesConfig(
          ['src/primary.ts'],
          promotionCompilerOptions,
        ),
        'packages/app/tsconfig.secondary.json': filesConfig(
          ['src/secondary.ts'],
          promotionCompilerOptions,
        ),
        'packages/app/src/primary.ts':
          "export { theme } from '../../astro/src/theme';",
        'packages/app/src/secondary.ts': 'export const value = 0;',
      },
      async (fixture) => {
        fixture.config.regions!.checkers = { auto: {} };

        const graph = await fixture.prepare();
        const app = fixture.path('packages/app/tsconfig.primary.json');
        const secondaryConfig = fixture.path(
          'packages/app/tsconfig.secondary.json',
        );
        expect(graph.ownershipPlan.typeConfigs.get(app)?.finalOwner).toBe(
          'astro',
        );
        expect(graph.sourceToDts.get('tsc')?.has(secondaryConfig)).toBe(true);
        expect(graph.sourceToBuild.get('tsc')?.has(app)).toBe(false);
      },
    );
  });

  it.each([
    {
      field: 'outputs',
      liminaOptions: { outputs: {} },
    },
    {
      field: 'implicitRefs',
      liminaOptions: {
        implicitRefs: [
          { path: '../astro/tsconfig.json', reason: 'requires theme' },
        ],
      },
    },
  ])(
    'rejects liminaOptions.$field on a project promoted to a non-build checker',
    async ({ field, liminaOptions }) => {
      await withFixture(
        {
          ...astroPromotionProvider,
          'packages/app/src/index.ts':
            "export { theme } from '../../astro/src/theme';",
          'packages/app/tsconfig.json': json({
            compilerOptions: promotionCompilerOptions,
            files: ['src/index.ts'],
            liminaOptions,
          }),
        },
        async (fixture) => {
          fixture.config.regions!.checkers = { auto: {} };

          await expect(fixture.prepare()).rejects.toThrow(
            `Promoted framework checker cannot retain liminaOptions.${field}`,
          );
        },
      );
    },
  );
});

describe('reference graph repair compiler differentials', () => {
  it.each([
    { label: 'require', modes: ['require'] },
    { label: 'import', modes: ['import'] },
    { label: 'require then import', modes: ['require', 'import'] },
    { label: 'import then require', modes: ['import', 'require'] },
  ] satisfies { label: string; modes: ConditionalReferenceMode[] }[])(
    'preserves conditional self-reference occurrences and build inputs: $label',
    async ({ modes }: { modes: readonly ConditionalReferenceMode[] }) => {
      const fixture = await createSemanticRepairFixture(
        conditionalReferenceFiles(modes),
      );
      try {
        const config = await loadConfig({
          configPath: fixture.path('limina.config.mjs'),
        });
        const graph = await prepareGeneratedTsconfigGraph(config);
        expectConditionalReferenceEdges(
          graph.dependencyEdges,
          fixture.path,
          modes,
        );
        const mapping = graph.sourceToDts.get('tsc')!;
        const appConfig = mapping.get(fixture.path('app/tsconfig.json'))!;
        const app = parseGeneratedProject(appConfig);
        const providers = (['require', 'import'] as const).map((mode) => {
          const provider = conditionalProviders[mode];
          const configPath = mapping.get(fixture.path(provider.config))!;
          const parsed = parseGeneratedProject(configPath);
          expect(directGeneratedReferences(parsed)).toEqual([]);
          return {
            configPath,
            declaration: generatedDeclaration(
              parsed,
              fixture.path(provider.source),
            ),
            source: fixture.path(provider.source),
            requested: modes.includes(mode),
          };
        });
        expect(directGeneratedReferences(app)).toEqual(
          providers
            .filter(({ requested }) => requested)
            .map(({ configPath }) => configPath)
            .sort(compareCodeUnits),
        );
        const files = await buildGeneratedProject(fixture.root, appConfig, app);
        for (const { declaration, source, requested } of providers) {
          expect(files.includes(declaration)).toBe(requested);
          expect(existsSync(declaration)).toBe(requested);
          expect(files).not.toContain(source);
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([
    'relative-types',
    'relative-types-extends',
    'jsx-runtime',
    'jsx-dev-runtime',
    'vue-direct',
  ])(
    'builds same-package named leaves from inferred references: %s',
    async (variant) => {
      const isVue = variant === 'vue-direct';
      const compilerOptions = {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: isVue,
        skipDefaultLibCheck: true,
        types: [],
        jsx: 'preserve',
      };
      const files: Record<string, string> = {
        'packages/p/package.json': json({ name: '@repair/p', type: 'module' }),
        'packages/p/tsconfig.json': solutionConfig([
          './tsconfig.a.json',
          './tsconfig.b.json',
        ]),
        'packages/p/tsconfig.a.json': json({
          compilerOptions,
          include: ['a/src/**/*'],
        }),
        'packages/p/tsconfig.b.json': json({
          compilerOptions,
          include: ['b/src/**/*'],
        }),
        'packages/p/a/src/index.ts': 'export const value = 1;',
        'packages/p/b/src/value.ts': 'export interface Value { value: number }',
      };
      if (variant.startsWith('relative-types')) {
        files['packages/p/tsconfig.a.json'] = json({
          compilerOptions: { ...compilerOptions, types: ['./a/env'] },
          include: ['a/src/**/*'],
        });
        files['packages/p/a/env.d.ts'] =
          "import type { Value } from '../b/src/value.js'; declare global { type FromB = Value }";
        files['packages/p/a/src/index.ts'] =
          'export const value: FromB = { value: 1 };';
        if (variant === 'relative-types-extends') {
          files['packages/p/config/base.json'] = json({
            compilerOptions: { ...compilerOptions, types: ['./a/env'] },
          });
          files['packages/p/tsconfig.a.json'] = json({
            extends: './config/base.json',
            include: ['a/src/**/*'],
          });
        }
      } else if (isVue) {
        files['packages/p/a/src/index.ts'] =
          "export { default as Child } from '../../b/src/Child.vue';";
        files['packages/p/b/src/Child.vue'] =
          '<script setup lang="ts">defineProps<{ value?: number }>()</script><template><div /></template>';
      } else {
        delete files['packages/p/a/src/index.ts'];
        files['packages/p/a/src/index.tsx'] = 'export const value = <div />;';
        files['packages/p/tsconfig.a.json'] = json({
          compilerOptions: {
            ...compilerOptions,
            jsx: variant === 'jsx-runtime' ? 'react-jsx' : 'react-jsxdev',
            jsxImportSource: 'repair-runtime',
            paths: { 'repair-runtime/*': ['./b/src/*'] },
          },
          include: ['a/src/**/*'],
        });
        files[`packages/p/b/src/${variant}.ts`] =
          'export const jsx: any = null, jsxs: any = null; export namespace JSX { export interface IntrinsicElements { div: {} } }';
      }
      await withFixture(files, async (fixture) => {
        const fixturePath = createFixturePathResolver(fixture.rootDir);
        const checker = isVue ? 'vue-tsc' : 'tsc';
        fixture.config.regions!.checkers = {
          [checker]: { include: ['packages/**/tsconfig.json'] },
        };

        if (isVue) {
          const vueRequire = createRequire(
            new URL('../../package.json', import.meta.url),
          );
          await linkInstalledPackage({
            installedName: path.dirname(vueRequire.resolve('vue/package.json')),
            packageName: 'vue',
            rootDir: fixture.rootDir,
          });
        }
        const generated = await fixture.prepare();
        const mapping = generated.sourceToDts.get(checker)!;
        const importer = mapping.get(
          fixturePath('packages/p/tsconfig.a.json'),
        )!;
        const provider = mapping.get(
          fixturePath('packages/p/tsconfig.b.json'),
        )!;
        const config = JSON.parse(await readFile(importer, 'utf8'));
        expect(
          config.references.map((reference: { path: string }) =>
            normalizeAbsolutePath(
              path.resolve(path.dirname(importer), reference.path),
            ),
          ),
        ).toEqual([provider]);
        expect(generated.dependencyEdges).toContainEqual(
          expect.objectContaining({
            fromConfigPath: fixturePath('packages/p/tsconfig.a.json'),
            toConfigPath: fixturePath('packages/p/tsconfig.b.json'),
            kind: 'declaration-provider',
          }),
        );
        const bin = requireFromTest.resolve(
          isVue ? 'vue-tsc/bin/vue-tsc.js' : 'typescript/bin/tsc',
        );
        const build = execFileAsync(
          process.execPath,
          [bin, '-b', importer, '--pretty', 'false', '--force'],
          { cwd: fixture.rootDir },
        );
        await expect(build).resolves.toMatchObject({ stderr: '' });
      });
    },
  );

  it.each(['path', 'types'])(
    'uses the Vue host for a declaration %s directive entry',
    async (kind) => {
      await withFixture(
        {
          'packages/a/package.json': json({
            name: '@directive/a',
            type: 'module',
          }),
          'packages/b/package.json': json({
            name: '@directive/b',
            type: 'module',
          }),
          'packages/a/tsconfig.json': filesConfig(['index.ts', 'App.vue'], {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
            typeRoots: ['./types'],
          }),
          'packages/b/tsconfig.json': filesConfig(['value.ts'], bundlerOptions),
          'packages/a/index.ts':
            kind === 'path'
              ? '/// <reference path="./types/env/index.d.ts" />\nexport {};'
              : '/// <reference types="env" />\nexport {};',
          'packages/a/App.vue':
            '<script setup lang="ts">const value = 1;</script><template>{{value}}</template>',
          'packages/a/types/env/index.d.ts':
            'export type { Value } from "../../../b/value";',
          'packages/b/value.ts': 'export type Value = number;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            'vue-tsc': { include: ['packages/**/tsconfig.json'] },
          };

          const generated = await fixture.prepare();
          expect(
            generated.dependencyEdges
              .filter(
                (edge) =>
                  edge.fromConfigPath ===
                  fixture.path('packages/a/tsconfig.json'),
              )
              .map((edge) => edge.toConfigPath),
          ).toEqual([fixture.path('packages/b/tsconfig.json')]);
        },
      );
    },
  );

  it.each(
    ['tsc', 'vue-tsc'].flatMap((checker) =>
      [false, true].map((governed) => ({ checker, governed })),
    ),
  )(
    'projects $checker public declarations with governed=$governed',
    async ({ checker, governed }) => {
      const files: Record<string, string> = {
        'packages/a/package.json': json({ name: '@closure/a', type: 'module' }),
        'packages/bridge/package.json': json({
          name: '@closure/bridge',
          type: 'module',
          types: './index.d.ts',
        }),
        'packages/b/package.json': json({ name: '@closure/b', type: 'module' }),
        'packages/a/tsconfig.json': filesConfig(
          [checker === 'tsc' ? 'index.ts' : 'App.vue'],
          bundlerOptions,
        ),
        'packages/b/tsconfig.json': filesConfig(['value.ts'], bundlerOptions),
        'packages/a/index.ts': 'export type { Value } from "@closure/bridge";',
        'packages/bridge/index.d.ts': 'export type { Value } from "./helper";',
        'packages/bridge/helper.d.ts':
          'export type { Value } from "../b/value";',
        'packages/b/value.ts': 'export type Value = number;',
      };
      if (checker === 'vue-tsc')
        files['packages/a/App.vue'] =
          '<script setup lang="ts">import type { Value } from "@closure/bridge"; const value: Value = 1;</script><template>{{value}}</template>';
      if (governed)
        files['packages/bridge/tsconfig.json'] = filesConfig(
          ['index.d.ts'],
          bundlerOptions,
        );
      await withFixture(files, async (fixture) => {
        fixture.config.regions!.checkers = {
          [checker]: { include: ['packages/**/tsconfig.json'] },
        };

        await mkdir(fixture.path('node_modules/@closure'), { recursive: true });
        await symlink(
          fixture.path('packages/bridge'),
          fixture.path('node_modules/@closure/bridge'),
          'junction',
        );
        const generated = await fixture.prepare();
        const edges = generated.dependencyEdges.filter(
          (edge) =>
            edge.fromConfigPath === fixture.path('packages/a/tsconfig.json'),
        );
        expect(edges.map((edge) => edge.toConfigPath)).toEqual([
          fixture.path(
            governed
              ? 'packages/bridge/tsconfig.json'
              : 'packages/b/tsconfig.json',
          ),
        ]);
        expect(
          edges.every((edge) => edge.kind === 'declaration-provider'),
        ).toBe(true);
      });
    },
  );

  async function createFrameworkRequirementFixture(
    framework: string,
    kind: string,
  ) {
    const files: Record<string, string> = {
      'packages/a/package.json': json({
        name: '@repair/a',
        type: 'module',
        dependencies:
          framework === 'astro'
            ? {
                ...readAstroTestToolchain(requireFromTest).dependencies,
              }
            : { svelte: '4.0.0', svelte2tsx: '0.7.61', typescript: '6.0.3' },
      }),
      'packages/b/package.json': json({ name: '@repair/b', type: 'module' }),
      'packages/a/tsconfig.json': json({
        compilerOptions: bundlerOptions,
        include: ['src/**/*'],
      }),
      'packages/b/tsconfig.json': json({
        compilerOptions: bundlerOptions,
        include: ['src/**/*'],
      }),
      [`packages/a/src/Entry.${framework}`]:
        framework === 'svelte'
          ? '<script lang="ts">import type { Value } from "../../b/src/value.js"; let value: Value = 1;</script><p>{value}</p>'
          : '---\nimport type { Value } from "../../b/src/value.js"; const value: Value = 1;\n---\n<p>{value}</p>',
      'packages/b/src/value.d.ts': 'export type Value = number;',
    };
    if (kind === 'ambient-membership') {
      delete files['packages/b/src/value.d.ts'];
      files['packages/b/src/value.ts'] =
        'export type Value = { source: true };';
      files[`packages/a/src/Entry.${framework}`] = '<p>Component</p>';
      files['packages/a/src/index.ts'] =
        "import type { Value } from 'dep'; export const value: Value = 1;";
      files['packages/a/src/env.d.ts'] =
        "declare module 'dep' { export type Value = number; }";
      const config = JSON.parse(files['packages/a/tsconfig.json']!);
      config.compilerOptions.paths = { dep: ['../b/src/value.ts'] };
      files['packages/a/tsconfig.json'] = json(config);
    }
    if (kind.startsWith('support-')) {
      delete files['packages/b/src/value.d.ts'];
      files['packages/b/src/value.ts'] = 'export type Value = number;';
      files['packages/a/src/env.d.ts'] =
        kind === 'support-module'
          ? 'import type { Value } from "../../b/src/value"; export type Support = Value;'
          : '/// <reference path="../../b/src/value.ts" />\nexport type Support = number;';
      files[`packages/a/src/Entry.${framework}`] =
        framework === 'svelte'
          ? '<script lang="ts">import type { Support } from "./env"; let value: Support = 1;</script><p>{value}</p>'
          : '---\nimport type { Support } from "./env"; const value: Support = 1;\n---\n<p>{value}</p>';
      const config = JSON.parse(files['packages/a/tsconfig.json']!);
      delete config.include;
      config.files = [`src/Entry.${framework}`];
      files['packages/a/tsconfig.json'] = json(config);
    }
    if (kind.startsWith('support-public')) {
      files['packages/bridge/package.json'] = json({
        name: '@closure/bridge',
        type: 'module',
        types: './index.d.ts',
      });
      files['packages/bridge/index.d.ts'] =
        'export type { Support } from "./helper";';
      files['packages/bridge/helper.d.ts'] =
        'export type { Value as Support } from "../b/src/value";';
      files[`packages/a/src/Entry.${framework}`] = files[
        `packages/a/src/Entry.${framework}`
      ]!.replace('./env', '@closure/bridge');
      if (kind === 'support-public-governed')
        files['packages/bridge/tsconfig.json'] = filesConfig(
          ['index.d.ts'],
          bundlerOptions,
        );
      else if (kind === 'support-public-local') {
        files['packages/a/src/env.d.ts'] =
          'export type { Support } from "../../bridge/index";';
        const config = JSON.parse(files['packages/a/tsconfig.json']!);
        config.files.push('src/env.d.ts');
        files['packages/a/tsconfig.json'] = json(config);
      }
    }
    const fixture = await createFixture(files);
    fixture.config.regions!.checkers = {
      [framework === 'svelte' ? 'svelte-check' : 'astro']: {
        include: ['packages/a/tsconfig.json'],
      },
      tsc: { include: ['packages/b/tsconfig.json'] },
    };
    try {
      if (kind.startsWith('support-public')) {
        await mkdir(fixture.path('node_modules/@closure'), {
          recursive: true,
        });
        await symlink(
          fixture.path('packages/bridge'),
          fixture.path('node_modules/@closure/bridge'),
          'junction',
        );
        if (kind === 'support-public-governed')
          fixture.config.regions!.checkers!.tsc = {
            include: [
              'packages/b/tsconfig.json',
              'packages/bridge/tsconfig.json',
            ],
          };
      }
      const leafRoot = path.join(fixture.rootDir, 'packages/a');
      if (framework === 'astro') await linkAstroToolchain(leafRoot);
      else {
        await linkInstalledPackage({
          installedName: 'svelte-v4-min',
          packageName: 'svelte',
          rootDir: leafRoot,
        });
        await linkInstalledPackage({
          installedName: 'svelte2tsx',
          packageName: 'svelte2tsx',
          rootDir: leafRoot,
        });
        await linkInstalledPackage({
          installedName: 'typescript',
          packageName: 'typescript',
          rootDir: leafRoot,
        });
      }
      return fixture;
    } catch (error) {
      await fixture.cleanup();
      throw error;
    }
  }

  it.each(
    ['svelte', 'astro'].flatMap((framework) =>
      [
        'declaration',
        'ambient-membership',
        'support-module',
        'support-path',
        'support-public',
        'support-public-governed',
        'support-public-local',
      ].map((kind) => ({
        framework,
        kind,
      })),
    ),
  )(
    'governs $framework $kind evidence with its actual source requirement',
    async ({ framework, kind }) => {
      const fixture = await createFrameworkRequirementFixture(framework, kind);
      try {
        const generated = await fixture.prepare();
        if (kind === 'support-public')
          expect(generated.dependencyEdges).toEqual([]);
        else if (kind === 'ambient-membership' || kind.startsWith('support-')) {
          expect(
            generated.dependencyEdges.filter(
              (edge) =>
                edge.fromConfigPath ===
                fixture.path('packages/a/tsconfig.json'),
            ),
          ).toEqual([
            expect.objectContaining({
              fromConfigPath: fixture.path('packages/a/tsconfig.json'),
              toConfigPath: fixture.path('packages/b/tsconfig.json'),
              kind: 'framework-schedule',
            }),
          ]);
          const source = generated.governedSources
            .values()
            .flatMap((units) => units.values())
            .find(
              (unit) =>
                unit.configPath === fixture.path('packages/a/tsconfig.json'),
            )!;
          if (kind !== 'support-public-local' && kind.startsWith('support-'))
            expect(source.ownedFileNames).toEqual([
              fixture.path(`packages/a/src/Entry.${framework}`),
            ]);
        } else expect(generated.dependencyEdges).toEqual([]);
        if (kind === 'ambient-membership') {
          expect(generated.ownershipPlan.dependencyFacts).toContainEqual(
            expect.objectContaining({
              typeEvidenceKind: 'unobserved',
              referenceRequirement: expect.objectContaining({
                kind: 'compiler-membership',
              }),
            }),
          );
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['svelte', 'astro'])(
    'compiles %s ambient membership independently of graph preparation',
    async (framework) => {
      const fixture = await createFrameworkRequirementFixture(
        framework,
        'ambient-membership',
      );
      try {
        checkTypeScriptInputs(fixture.path('packages/a/tsconfig.json'), [
          fixture.path('packages/a/src/index.ts'),
          fixture.path('packages/a/src/env.d.ts'),
          fixture.path('packages/b/src/value.ts'),
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

describe('ambient references and compiler membership', () => {
  it.each(['type-only', 'dynamic', 'cjs', 'paths', 'augmentation'])(
    'keeps external and augmentation obligations separate from actual compiler builds: %s',
    async (variant) => {
      const isMembership = variant === 'paths' || variant === 'augmentation';
      const extension = variant === 'cjs' ? 'cts' : 'ts';
      const compilerOptions = {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        skipDefaultLibCheck: true,
        strict: true,
        noEmit: true,
        types: [],
      };
      const code =
        variant === 'dynamic'
          ? "export async function answer(): Promise<true> { const b = await import('@repair/b'); return b.value.ambient; }"
          : "type B = import('@repair/b').B; const b: B = { ambient: true }; export const answer: true = b.ambient;";
      await withFixture(
        {
          'packages/a/package.json': json({
            name: '@repair/a',
            type: 'module',
          }),
          'packages/b/package.json': json({
            name: '@repair/b',
            type: 'module',
            exports: './src/value.ts',
          }),
          'packages/a/tsconfig.json': json({
            compilerOptions: {
              ...compilerOptions,
              paths: isMembership
                ? { '@repair/b': ['../b/src/value.ts'] }
                : undefined,
            },
            include: ['src/**/*'],
          }),
          'packages/b/tsconfig.json': json({
            compilerOptions,
            include: ['src/**/*'],
          }),
          [`packages/a/src/index.${extension}`]: code,
          'packages/a/src/env.d.ts': `${variant === 'augmentation' ? "import '@repair/b';" : ''}declare module '@repair/b' { export interface B { ambient: true } export const value: { ambient: true } }`,
          'packages/b/src/value.ts': isMembership
            ? 'export interface B {}'
            : `import type { answer } from '../../a/src/index.${extension === 'cts' ? 'cjs' : 'js'}'; export interface B { physical: true } export type Answer = typeof answer;`,
        },
        async (fixture) => {
          const fixturePath = createFixturePathResolver(fixture.rootDir);

          await linkWorkspacePackage(
            fixture.rootDir,
            'packages/a',
            'packages/b',
            '@repair/b',
          );
          if (!isMembership) {
            await expect(fixture.prepare()).rejects.toThrow(
              /Generated project reference cycle/u,
            );
            return;
          }
          const generated = await fixture.prepare();
          const pair = [
            fixturePath('packages/a/tsconfig.json'),
            fixturePath('packages/b/tsconfig.json'),
          ];
          expect(
            generated.dependencyEdges.map((edge) => [
              edge.fromConfigPath,
              edge.toConfigPath,
            ]),
          ).toEqual(variant === 'augmentation' ? [pair, pair] : [pair]);
          const facts = generated.ownershipPlan.dependencyFacts.filter(
            (fact) =>
              fact.consumerConfigPath ===
              fixturePath('packages/a/tsconfig.json'),
          );
          expect(facts).toHaveLength(variant === 'augmentation' ? 3 : 1);
          for (const fact of facts) {
            expect(fact.typeEvidenceKind).toBe('unobserved');
            const obligation = fact.nativeEvidence!.obligation!;
            expect(fact.referenceRequirement?.kind).toBe(
              obligation.existence.state === 'present'
                ? 'compiler-membership'
                : undefined,
            );
          }
          const importer = generated.sourceToDts
            .get('tsc')!
            .get(
              fixturePath(`packages/${isMembership ? 'a' : 'b'}/tsconfig.json`),
            )!;
          const build = execFileAsync(
            process.execPath,
            [
              requireFromTest.resolve('typescript/bin/tsc'),
              '-b',
              importer,
              '--pretty',
              'false',
              '--force',
            ],
            { cwd: fixture.rootDir },
          );
          await expect(build).resolves.toMatchObject({ stderr: '' });
        },
      );
    },
  );
  it('keeps colliding config basenames in distinct declaration and cache scopes', async () => {
    await withFixture(
      {
        'packages/pkg/tsconfig.json': tsConfig(['a']),
        'packages/pkg/tsconfig.tsconfig.json': tsConfig(['b']),
        'packages/pkg/a/index.ts': 'export const a = 1;',
        'packages/pkg/b/index.ts': 'export const b = 2;',
        'packages/solution/tsconfig.json': solutionConfig([
          '../pkg/tsconfig.json',
          '../pkg/tsconfig.tsconfig.json',
        ]),
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const generated = result.sourceToDts.get('tsc')!;
        const projects = ['tsconfig.json', 'tsconfig.tsconfig.json'].map(
          (name) =>
            parseProject(
              fixture.config,
              generated.get(fixture.path('packages/pkg', name))!,
            ),
        );
        expect(
          new Set(projects.map((project) => project.options.declarationDir))
            .size,
        ).toBe(2);
        expect(
          new Set(projects.map((project) => project.options.tsBuildInfoFile))
            .size,
        ).toBe(2);
        expect(projects[0]!.options.declarationDir).toBe(
          fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
        );
        expect(projects[1]!.options.declarationDir).toBe(
          fixture.path(
            '.limina/dts/checkers/tsc/packages/pkg/tsconfig.tsconfig.json',
          ),
        );
        const repeated = await fixture.prepare();
        expect(repeated.changed).toBe(false);
      },
    );
  });

  it('regenerates scopes while cleaning only paths in the old ownership ledger', async () => {
    const owned = 'tsbuildinfo/checkers/tsc/packages/pkg/lib.tsbuildinfo';
    const unknown = '.limina/dts/checkers/tsc/packages/pkg/lib/user.txt';
    await withFixture(
      {
        '.limina/manifest.json': json({
          generatedBy: 'limina',
          version: 6,
          ownedArtifacts: [owned, 'manifest.json'],
        }),
        [`.limina/${owned}`]: 'old managed cache',
        [unknown]: 'preserve me',
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src']),
        'packages/pkg/src/index.ts': 'export const value = 1;',
      },
      async (fixture) => {
        const graph = await fixture.prepare();
        expect(existsSync(fixture.path('.limina', owned))).toBe(false);
        expect(await readFile(fixture.path(unknown), 'utf8')).toBe(
          'preserve me',
        );
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/pkg/tsconfig.lib.json'))!;
        expect(
          parseProject(fixture.config, generated).options.declarationDir,
        ).toBe(
          fixture.path(
            '.limina/dts/checkers/tsc/packages/pkg/tsconfig.lib.json',
          ),
        );
        expect((await fixture.prepare()).changed).toBe(false);
        expect(await readFile(fixture.path(unknown), 'utf8')).toBe(
          'preserve me',
        );
      },
    );
  });
  it('uses the generated output config package scope for NodeNext imports and self-name exports', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': json({
          name: 'scope-probe',
          type: 'module',
          imports: { '#local': './dist/inner.d.mts' },
          exports: { './value': { require: './dist/other.d.cts' } },
        }),
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'NodeNext',
            rootDir: 'src',
            outDir: 'source-out',
            lib: ['es5'],
            types: [],
          },
          include: ['src/**/*'],
          liminaOptions: { outputs: { rootDir: 'src', outDir: 'dist' } },
        }),
        'packages/pkg/src/inner.mts': "export type Value = 'source';",
        'packages/pkg/src/other.cts': "export type Value = 'source';",
        'packages/pkg/dist/inner.d.mts': "export type Value = 'declaration';",
        'packages/pkg/dist/other.d.cts': "export type Value = 'declaration';",
        'packages/pkg/src/main.mts':
          "import type { Value } from '#local'; export const value: Value = 'declaration';",
        'packages/pkg/src/main.cts':
          "import type { Value } from 'scope-probe/value'; export const value: Value = 'declaration';",
      },
      async (fixture) => {
        const result = await fixture.prepare();
        const output = result.configToOutputBuild
          .get('tsc')!
          .get(fixture.path('packages/pkg/tsconfig.json'))!.path;
        const evidence = result
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find(({ snapshot }) =>
            snapshot.contexts.some(
              (context) => context.inputs.config === output,
            ),
          )!.snapshot;
        const target = (specifier: string) => {
          const request = evidence.requests.find(
            (entry) => entry.specifier === specifier,
          )!;
          return evidence.resolutions.find(
            (entry) => entry.requestId === request.id,
          )?.target?.lexicalPath;
        };
        expect(target('#local')).toBe(
          fixture.path('packages/pkg/dist/inner.d.mts'),
        );
        expect(target('scope-probe/value')).toBe(
          fixture.path('packages/pkg/dist/other.d.cts'),
        );
        checkTypeScriptInputs(output, [
          fixture.path('packages/pkg/src/main.mts'),
          fixture.path('packages/pkg/src/main.cts'),
          fixture.path('packages/pkg/dist/inner.d.mts'),
          fixture.path('packages/pkg/dist/other.d.cts'),
        ]);
      },
    );
  });

  it.each([
    'relative',
    'inherited-relative',
    'named-auto-roots',
    'explicit-roots',
  ])(
    'preserves source type inputs in declaration and output projections: %s',
    async (variant) => {
      const isNamed = variant.endsWith('roots');
      const compilerOptions = {
        ...STANDARD_COMPILER_OPTIONS,
        lib: ['es5'],
        types: [isNamed ? 'fixture' : './env'],
        ...(variant === 'explicit-roots' && {
          typeRoots: ['./node_modules/@types'],
        }),
      };
      const files = {
        'packages/pkg/tsconfig.json': json({
          ...(variant === 'inherited-relative'
            ? { extends: './config/base.json' }
            : { compilerOptions }),
          include: ['src'],
          liminaOptions: { outputs: { rootDir: './src' } },
        }),
        'packages/pkg/config/base.json': json({ compilerOptions }),
        'packages/pkg/env.d.ts': 'declare const AmbientValue: number;',
        'packages/pkg/node_modules/@types/fixture/package.json': json({
          name: '@types/fixture',
          version: '1.0.0',
          types: 'index.d.ts',
        }),
        'packages/pkg/node_modules/@types/fixture/index.d.ts':
          'declare const AmbientValue: number;',
        'packages/pkg/src/index.ts': 'export const value = AmbientValue;',
      };
      await withFixture(files, async (fixture) => {
        const source = fixture.path('packages/pkg/tsconfig.json');
        const sourceProject = parseProject(fixture.config, source);
        const sourceProgram = ts.createProgram({
          rootNames: sourceProject.fileNames,
          options: { ...sourceProject.options, noEmit: true },
        });
        expect(ts.getPreEmitDiagnostics(sourceProgram)).toEqual([]);
        const graph = await fixture.prepare();
        const configs = generatedBuildConfigs(graph, source);
        for (const configPath of configs) {
          const config = JSON.parse(await readFile(configPath, 'utf8'));
          expect(config.compilerOptions.types).toEqual([
            isNamed ? 'fixture' : fixture.path('packages/pkg/env.d.ts'),
          ]);
          const parsed = parseProject(fixture.config, configPath);
          expect(parsed.fileNames).not.toContain(
            fixture.path('packages/pkg/env.d.ts'),
          );
          expect(parsed.options.typeRoots).toContain(
            fixture.path('packages/pkg/node_modules/@types'),
          );
        }
        const build = ts.createSolutionBuilder(
          ts.createSolutionBuilderHost(ts.sys),
          configs,
          { force: true },
        );
        expect(build.build()).toBe(0);
        expect(
          await readGeneratedIndexDeclaration(
            fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
          ),
        ).toContain('value: number');
        expect(
          await readFile(fixture.path('packages/pkg/dist/index.d.ts'), 'utf8'),
        ).toContain('value: number');
      });
    },
  );
  it.each(['local', 'hoisted-extends', 'explicit-roots', 'mixed-names'])(
    'keeps wildcard type enumeration at the source config: %s',
    async (variant) => {
      const dependencyRoot =
        variant === 'hoisted-extends' ? '' : 'packages/pkg/';
      const isMixed = variant === 'mixed-names';
      const compilerOptions = {
        ...STANDARD_COMPILER_OPTIONS,
        lib: ['es5'],
        types: isMixed ? ['*', 'tools/client', './env'] : ['*'],
        ...(variant === 'explicit-roots' && {
          typeRoots: ['./node_modules/@types'],
        }),
      };
      await withFixture(
        {
          'packages/pkg/tsconfig.json': json({
            ...(variant === 'hoisted-extends'
              ? { extends: '../../base.json' }
              : { compilerOptions }),
            include: ['src'],
            liminaOptions: { outputs: { rootDir: './src' } },
          }),
          'base.json': json({ compilerOptions }),
          [`${dependencyRoot}node_modules/@types/fixture/package.json`]: json({
            name: '@types/fixture',
            version: '1.0.0',
            types: 'index.d.ts',
          }),
          [`${dependencyRoot}node_modules/@types/fixture/index.d.ts`]:
            'declare const AmbientValue: number;',
          [`${dependencyRoot}node_modules/ordinary/package.json`]: json({
            name: 'ordinary',
            version: '1.0.0',
            main: 'index.js',
          }),
          [`${dependencyRoot}node_modules/ordinary/index.js`]:
            'exports.value = 1;',
          'packages/pkg/node_modules/tools/package.json': json({
            name: 'tools',
            version: '1.0.0',
          }),
          'packages/pkg/node_modules/tools/client.d.ts':
            'declare const NamedValue: number;',
          'packages/pkg/env.d.ts': 'declare const RelativeValue: number;',
          'packages/pkg/src/index.ts': isMixed
            ? 'export const value = AmbientValue + NamedValue + RelativeValue;'
            : 'export const value = AmbientValue;',
        },
        async (fixture) => {
          const source = fixture.path('packages/pkg/tsconfig.json');
          const sourceProject = parseProject(fixture.config, source);
          const sourceProgram = ts.createProgram({
            rootNames: sourceProject.fileNames,
            options: { ...sourceProject.options, noEmit: true },
          });
          expect(ts.getPreEmitDiagnostics(sourceProgram)).toEqual([]);
          const graph = await fixture.prepare();
          const configs = generatedBuildConfigs(graph, source);
          for (const configPath of configs) {
            const projected = JSON.parse(await readFile(configPath, 'utf8'));
            expect(projected.compilerOptions.types).toEqual(
              isMixed
                ? [
                    'fixture',
                    'tools/client',
                    fixture.path('packages/pkg/env.d.ts'),
                  ]
                : ['fixture'],
            );
          }
          const build = ts.createSolutionBuilder(
            ts.createSolutionBuilderHost(ts.sys),
            configs,
            { force: true },
          );
          expect(build.build()).toBe(0);
          expect(
            await readGeneratedIndexDeclaration(
              fixture.path(
                '.limina/dts/checkers/tsc/packages/pkg/tsconfig.json',
              ),
            ),
          ).toContain('value: number');
          expect(
            await readFile(
              fixture.path('packages/pkg/dist/index.d.ts'),
              'utf8',
            ),
          ).toContain('value: number');
        },
      );
    },
  );
  it.each(['node16', 'nodenext', 'mts', 'nested', 'output'] as const)(
    'preserves declaration package formats after relocation: %s',
    async (variant) => {
      const extension = variant === 'mts' ? 'mts' : 'ts';
      const module = variant === 'nodenext' ? 'NodeNext' : 'Node16';
      const files: Record<string, string> = {
        'package.json': json({ name: 'root', private: true, type: 'commonjs' }),
        'packages/a/src/index.ts': `export type { Value } from '../../b/src/index.${extension === 'mts' ? 'mjs' : 'js'}';`,
        [`packages/b/src/index.${extension}`]:
          'export type { Value } from "../../c/src/index.mjs";',
        'packages/c/src/index.mts': 'export interface Value { value: number }',
      };
      for (const name of ['a', 'b', 'c']) {
        files[`packages/${name}/package.json`] = json({
          name: `@example/${name}`,
          type: 'module',
          dependencies:
            name === 'a'
              ? { '@example/b': 'workspace:*' }
              : name === 'b'
                ? { '@example/c': 'workspace:*' }
                : undefined,
        });
        files[`packages/${name}/tsconfig.json`] = json({
          compilerOptions: {
            composite: true,
            module,
            moduleResolution: module,
            target: 'ES2020',
            lib: ['es5'],
            types: [],
          },
          files: [
            `src/index.${name === 'c' ? 'mts' : name === 'b' ? extension : 'ts'}`,
          ],
          ...(variant === 'output' && {
            liminaOptions: {
              outputs: { rootDir: './src', outDir: './dist', target: 'ES2020' },
            },
          }),
        });
      }
      if (variant === 'nested') {
        files['pnpm-workspace.yaml'] =
          'packages:\n  - packages/*\n  - packages/b/src/inner\n';
        files['packages/b/src/inner/package.json'] = json({
          name: '@example/inner',
          type: 'commonjs',
        });
        files['packages/b/src/inner/helper.ts'] = 'export const value = 1;';
        files['packages/b/src/inner/tsconfig.json'] = filesConfig(
          ['helper.ts'],
          { module, target: 'ES2020', lib: ['es5'], types: [] },
        );
      }
      await withFixture(files, async (fixture) => {
        const graph = await fixture.prepare();
        const a = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        const b = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/b/tsconfig.json'))!;
        expect(
          ts
            .createSolutionBuilder(ts.createSolutionBuilderHost(ts.sys), [a], {
              force: true,
            })
            .build(),
        ).toBe(0);
        const parsed = parseProject(fixture.config, b);
        const bOutput = ts
          .getOutputFileNames(
            { ...parsed, errors: [] },
            fixture.path(`packages/b/src/index.${extension}`),
            !ts.sys.useCaseSensitiveFileNames,
          )
          .find((file) => /\.d\.m?ts$/.test(file))!;
        expect(
          ts.getImpliedNodeFormatForFile(
            bOutput,
            undefined,
            ts.sys,
            parsed.options,
          ),
        ).toBe(ts.ModuleKind.ESNext);
        if (variant !== 'nested') return;
        const nestedConfig = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/b/src/inner/tsconfig.json'))!;
        const nestedProject = parseProject(fixture.config, nestedConfig);
        const output = ts
          .getOutputFileNames(
            { ...nestedProject, errors: [] },
            fixture.path('packages/b/src/inner/helper.ts'),
            !ts.sys.useCaseSensitiveFileNames,
          )
          .find((file) => file.endsWith('.d.ts'))!;
        expect(
          ts.getImpliedNodeFormatForFile(
            output,
            undefined,
            ts.sys,
            nestedProject.options,
          ),
        ).toBe(ts.ModuleKind.CommonJS);
      });
    },
  );

  it('preserves Vue-only declaration package format', async () => {
    const files: Record<string, string> = {
      'package.json': json({ name: 'root', private: true, type: 'commonjs' }),
      'packages/a/src/index.ts':
        'export { default as Component } from "../../b/src/index.vue";',
      'packages/b/src/index.vue':
        '<script setup lang="ts">\nimport type { Value } from "../../c/src/index.mjs";\ndefineProps<{value:Value}>();\n</script>',
      'packages/c/src/index.mts': 'export interface Value { value: number }',
    };
    for (const name of ['a', 'b', 'c']) {
      files[`packages/${name}/package.json`] = json({
        name: `@example/${name}`,
        type: 'module',
        dependencies:
          name === 'a'
            ? { '@example/b': 'workspace:*' }
            : name === 'b'
              ? { '@example/c': 'workspace:*' }
              : undefined,
      });
      files[`packages/${name}/tsconfig.json`] = json({
        compilerOptions: {
          composite: true,
          module: 'Node16',
          moduleResolution: 'Node16',
          target: 'ES2020',
          skipDefaultLibCheck: true,
          rootDir: 'src',
          types: [],
        },
        include: ['src/**/*'],
      });
    }
    await withFixture(files, async (fixture) => {
      await linkInstalledPackage({
        installedName: 'vue',
        packageName: 'vue',
        rootDir: fixture.rootDir,
      });
      const dom = createRequire(
        requireFromTest.resolve('vue/package.json'),
      ).resolve('@vue/runtime-dom/package.json');
      const core = createRequire(dom).resolve('@vue/runtime-core/package.json');
      await linkInstalledPackage({
        installedName: path.dirname(core),
        packageName: '@vue/runtime-core',
        rootDir: fixture.rootDir,
      });
      fixture.config.regions!.checkers = {
        'vue-tsc': { include: ['packages/**/tsconfig.json'] },
      };
      const graph = await fixture.prepare();
      const a = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/a/tsconfig.json'))!;
      const b = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/b/tsconfig.json'))!;
      await runCheckerBuild(
        fixture.rootDir,
        a,
        requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
      );
      const generatedConfig = JSON.parse(await readFile(b, 'utf8'));
      const declaration = toPortablePath(
        path.resolve(
          path.dirname(b),
          generatedConfig.compilerOptions.declarationDir,
          'index.vue.d.ts',
        ),
      );
      expect(existsSync(declaration)).toBe(true);
      expect(
        ts.getImpliedNodeFormatForFile(declaration, undefined, ts.sys, {
          moduleResolution: ts.ModuleResolutionKind.Node16,
        }),
      ).toBe(ts.ModuleKind.ESNext);
    });
  });

  it.each([
    'unlisted',
    'listed',
    'disabled',
    'path',
    'transitive',
    'transitive-path',
    'transitive-listed',
    'transitive-noResolve',
    'external',
  ] as const)(
    'requires explicit local JSON membership before emit: %s',
    async (variant) => {
      await withFixture(
        {
          'packages/pkg/tsconfig.json': filesConfig(
            [
              'src/index.ts',
              ...(['listed', 'transitive-listed'].includes(variant)
                ? ['src/data.json']
                : []),
            ],
            {
              composite: true,
              module: 'ESNext',
              moduleResolution: 'Bundler',
              target: 'ES2020',
              lib: ['es5'],
              types: [],
              noEmit: true,
              resolveJsonModule: variant !== 'disabled',
              noResolve: variant === 'transitive-noResolve',
            },
          ),
          'packages/pkg/src/index.ts':
            variant === 'external'
              ? 'export type { Value } from "env";'
              : variant.startsWith('transitive')
                ? 'export type { Value } from "./bridge.js";'
                : variant === 'path'
                  ? '/// <reference path="./data.json" />\nexport const value = 1;'
                  : 'import data from "./data.json"; export const value: number = data.value;',
          'packages/pkg/src/bridge.d.ts':
            variant === 'transitive-path'
              ? '/// <reference path="./data.json" />\nexport type Value = number;'
              : 'import data from "./data.json"; export type Value = typeof data;',
          'packages/pkg/src/data.json': '{"value":1}',
          'packages/pkg/node_modules/env/package.json': json({
            name: 'env',
            types: 'index.d.ts',
          }),
          'packages/pkg/node_modules/env/index.d.ts':
            'import data from "../../src/data.json"; export type Value = typeof data;',
        },
        async (fixture) => {
          const preparation = fixture.prepare();
          if (
            ['unlisted', 'path', 'transitive', 'transitive-path'].includes(
              variant,
            )
          )
            await expect(preparation).rejects.toThrow(
              'Generated JSON input is outside source membership',
            );
          else {
            const graph = await preparation;
            expect(graph.dependencyEdges).toEqual([]);
            const entry = graph.sourceToDts
              .get('tsc')!
              .get(fixture.path('packages/pkg/tsconfig.json'))!;
            if (['listed', 'transitive-listed', 'external'].includes(variant))
              expect(
                ts
                  .createSolutionBuilder(
                    ts.createSolutionBuilderHost(ts.sys),
                    [entry],
                    { force: true },
                  )
                  .build(),
              ).toBe(0);
          }
        },
      );
    },
  );

  it.each([
    'divergent',
    'same-target',
    'unversioned',
    'older',
    'explicit-condition',
    'transitive',
    'transitive-same-target',
    'transitive-typeonly',
    'unresolved',
    'unresolved-missing',
    'unresolved-exports',
    'unresolved-multiple',
    'unresolved-inactive',
    'transitive-unresolved',
    'default-same-target',
    'import-same-target',
    'ranges-same-target',
    'unresolved-same-target',
    'ordinary-unresolved',
    'ordinary-type-error',
  ] as const)(
    'retains host authority for version-sensitive module conditions: %s',
    async (variant) => {
      const imports: Record<string, string> =
        variant === 'unversioned'
          ? { types: './src/v6.ts' }
          : variant === 'older'
            ? { 'types@<6.1': './src/v6.ts', types: './src/v7.ts' }
            : {
                'types@>=6.1': variant.endsWith('same-target')
                  ? './src/v6.ts'
                  : './src/v7.ts',
                types: './src/v6.ts',
              };
      switch (variant) {
        case 'unresolved':
        case 'unresolved-exports':
        case 'transitive-unresolved': {
          delete imports.types;
          break;
        }
        case 'unresolved-multiple': {
          delete imports.types;
          imports['types@>=8'] = './src/v7.ts';
          break;
        }
        case 'unresolved-inactive': {
          delete imports.types;
          imports.require = './src/v7.ts';
          break;
        }
        case 'unresolved-missing': {
          imports.types = './src/missing.ts';
          break;
        }
        case 'default-same-target':
        case 'import-same-target':
        case 'ranges-same-target': {
          imports[
            variant === 'default-same-target'
              ? 'default'
              : variant === 'import-same-target'
                ? 'import'
                : 'types@<6.1'
          ] = imports.types!;
          delete imports.types;
          break;
        }
        case 'unresolved-same-target': {
          for (const key of Object.keys(imports))
            imports[key] = './src/missing.ts';
          break;
        }
        case 'ordinary-unresolved':
        case 'ordinary-type-error': {
          delete imports['types@>=6.1'];
          imports.types =
            variant === 'ordinary-unresolved'
              ? './src/missing.ts'
              : './src/v6.ts';
          break;
        }
      }
      const specifier =
        variant === 'unresolved-exports' ? 'fixture' : '#version';
      const compilerOptions = {
        composite: true,
        target: 'ES2020',
        lib: ['es5'],
        types: [],
        rootDir: './src',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        ...(variant === 'explicit-condition' && {
          customConditions: ['types@>=6.1'],
        }),
      };
      await withFixture(
        {
          'package.json': json({
            name: 'fixture',
            private: true,
            type: 'module',
            ...(variant === 'unresolved-exports'
              ? { exports: { '.': imports } }
              : { imports: { '#version': imports } }),
          }),
          'tsconfig.json': json({
            files: [],
            references: ['a', 'v6', 'v7'].map((name) => ({
              path: `./tsconfig.${name}.json`,
            })),
          }),
          ...Object.fromEntries(
            ['a', 'v6', 'v7'].map((name) => [
              `tsconfig.${name}.json`,
              filesConfig([`src/${name}.ts`], compilerOptions),
            ]),
          ),
          'src/a.ts': variant.startsWith('transitive')
            ? 'export type { Value } from "./bridge.js";'
            : `import { value } from "${specifier}"; export const result: ${variant === 'ordinary-type-error' ? 'string' : 'number'} = value;`,
          'src/bridge.d.ts':
            variant === 'transitive-typeonly'
              ? 'export type Value = typeof import("#version").value;'
              : 'import { value } from "#version"; export type Value = typeof value;',
          'src/v6.ts': 'export const value: number = 6;',
          'src/v7.ts': 'export const value: number = 7;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsgo: { include: ['tsconfig.json'] },
          };

          await linkInstalledPackage({
            installedName: '@typescript/native-preview',
            packageName: '@typescript/native-preview',
            rootDir: fixture.rootDir,
          });
          const graph = await fixture.prepare();
          const isMissing =
            variant.startsWith('unresolved') ||
            ['ordinary-unresolved', 'transitive-unresolved'].includes(variant);
          expect(edgePairs(graph)).toEqual(
            isMissing
              ? []
              : [
                  [
                    fixture.path('tsconfig.a.json'),
                    fixture.path(
                      variant === 'explicit-condition'
                        ? 'tsconfig.v7.json'
                        : 'tsconfig.v6.json',
                    ),
                  ],
                ],
          );
          const generated = graph.sourceToDts
            .get('tsgo')!
            .get(fixture.path('tsconfig.a.json'))!;
          const executable = path.join(
            path.dirname(
              requireFromTest.resolve(
                '@typescript/native-preview/package.json',
              ),
            ),
            'bin/tsgo',
          );
          const build = runCheckerBuild(fixture.rootDir, generated, executable);
          if (variant === 'ordinary-type-error')
            await expect(build).rejects.toMatchObject({
              stdout: expect.stringContaining('TS2322'),
            });
          else if (
            variant === 'ordinary-unresolved' ||
            variant === 'unresolved-same-target'
          )
            await expect(build).rejects.toMatchObject({
              stdout: expect.stringContaining('TS2307'),
            });
          else if (
            [
              'divergent',
              'older',
              'transitive',
              'transitive-typeonly',
              'unresolved',
              'unresolved-missing',
              'unresolved-exports',
              'unresolved-multiple',
              'unresolved-inactive',
              'transitive-unresolved',
            ].includes(variant)
          )
            await expect(build).rejects.toMatchObject({
              stdout: expect.stringContaining('TS6307'),
            });
          else await build;
        },
      );
    },
  );

  it.each([
    'imports',
    'exports',
    'missing',
    'bundler',
    'source',
    'transitive',
    'transitive-missing',
    'transitive-exports',
    'transitive-bundler',
    'transitive-source',
    'wide-source-root',
  ] as const)(
    'validates package output remapping after relocation: %s',
    async (variant) => {
      const isWideSourceRoot = variant === 'wide-source-root';
      const hasCompetingOutput = !variant.endsWith('missing');
      const isSelfExport = variant.endsWith('exports');
      const specifier = isSelfExport ? 'fixture' : '#b';
      const packageOutput = isWideSourceRoot
        ? './dist/src/b.js'
        : './dist/b.js';
      const competingSource = packageOutput.slice(2).replace(/\.js$/u, '.ts');
      const compilerOptions = {
        composite: true,
        lib: ['ES5'],
        newLine: 'lf',
        target: 'ES2020',
        types: [],
        rootDir: isWideSourceRoot ? '.' : './src',
        outDir: './dist',
        module: variant.endsWith('bundler') ? 'ESNext' : 'NodeNext',
        moduleResolution: variant.endsWith('bundler') ? 'Bundler' : 'NodeNext',
      };
      await withFixture(
        {
          'package.json': json({
            name: 'fixture',
            private: true,
            type: 'module',
            ...(isSelfExport
              ? { exports: { '.': packageOutput } }
              : {
                  imports: {
                    '#b': variant.endsWith('source')
                      ? './src/b.ts'
                      : packageOutput,
                  },
                }),
          }),
          'tsconfig.json': json({
            files: [],
            references: ['a', 'b', ...(hasCompetingOutput ? ['c'] : [])].map(
              (name) => ({ path: `./tsconfig.${name}.json` }),
            ),
          }),
          ...Object.fromEntries(
            ['a', 'b'].map((name) => [
              `tsconfig.${name}.json`,
              filesConfig([`src/${name}.ts`], compilerOptions),
            ]),
          ),
          ...(hasCompetingOutput && {
            'tsconfig.c.json': filesConfig([competingSource], {
              ...compilerOptions,
              rootDir: isWideSourceRoot ? './dist/src' : './dist',
              outDir: './out/c',
            }),
            [competingSource]: 'export const value = 2;',
          }),
          'src/a.ts': variant.startsWith('transitive')
            ? 'import { read } from "./bridge.js"; export const result = read();'
            : `import { value } from '${specifier}'; export const result = value;`,
          'src/bridge.d.ts': `export declare function read(): typeof import('${specifier}').value;`,
          'src/b.ts': 'export const value = 1;',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['tsconfig.json'] },
          };

          const preparation = fixture.prepare();
          if (isWideSourceRoot) {
            await expect(preparation).rejects.toThrow(
              'Generated module resolution changes a compiler request',
            );
            expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
            return;
          }
          const graph = await preparation;
          expect(
            graph.dependencyEdges.map((edge) => edge.toConfigPath),
          ).toEqual([fixture.path('tsconfig.b.json')]);
          const entry = graph.sourceToDts
            .get('tsc')!
            .get(fixture.path('tsconfig.a.json'))!;
          expect(parseProject(fixture.config, entry).options.outDir).toBe(
            fixture.path('dist'),
          );
          expect(
            ts
              .createSolutionBuilder(
                ts.createSolutionBuilderHost(ts.sys),
                [entry],
                { force: true },
              )
              .build(),
          ).toBe(0);
          const declaration = fixture.path(
            '.limina/dts/checkers/tsc/tsconfig.a.json/a.d.ts',
          );
          expect(await readFile(declaration, 'utf8')).toBe(
            'export declare const result = 1;\n',
          );
          if (hasCompetingOutput)
            expect(await readFile(fixture.path(competingSource), 'utf8')).toBe(
              'export const value = 2;',
            );
        },
      );
    },
  );

  it.each(['import', 'path', 'physical', 'bare'] as const)(
    'preserves external type entry loading identity: %s',
    async (variant) => {
      const compilerOptions = {
        composite: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2020',
        lib: ['es5'],
        rootDir: '.',
        types: [],
      };
      await withFixture(
        {
          'tsconfig.json': solutionConfig(['./a', './b']),
          'a/tsconfig.json': filesConfig(['index.ts'], {
            ...compilerOptions,
            types: [
              variant === 'bare'
                ? 'env/index'
                : './node_modules/env/index.d.ts',
            ],
          }),
          'b/tsconfig.json': filesConfig(['index.ts'], compilerOptions),
          'a/index.ts': 'export const value: number = 1;',
          'b/index.ts': 'export interface Value { value: number }',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['tsconfig.json'] },
          };

          const target =
            variant === 'physical' ? 'a/node_modules/env' : 'vendor';
          await writeText(
            fixture.path(target, 'index.d.ts'),
            variant === 'path'
              ? `/// <reference path="${fixture.path('b/index.ts')}" />\nexport {};`
              : `import type { Value } from '${fixture.path('b/index')}'; export type Ambient = Value;`,
          );
          if (variant !== 'physical') {
            await mkdir(fixture.path('a/node_modules'), { recursive: true });
            await symlink(
              fixture.path('vendor'),
              fixture.path('a/node_modules/env'),
              'junction',
            );
          }
          const graph = await fixture.prepare();
          const generated = graph.sourceToDts
            .get('tsc')!
            .get(fixture.path('a/tsconfig.json'))!;
          expect(edgePairs(graph)).toEqual(
            variant === 'physical'
              ? []
              : [
                  [
                    fixture.path('a/tsconfig.json'),
                    fixture.path('b/tsconfig.json'),
                  ],
                ],
          );
          const parsed = parseProject(fixture.config, generated);
          const program = ts.createProgram({
            rootNames: parsed.fileNames,
            options: parsed.options,
          });
          const importedSource = program.getSourceFile(
            fixture.path('b/index.ts'),
          )!;
          expect(program.isSourceFileFromExternalLibrary(importedSource)).toBe(
            true,
          );
          expect(
            ts
              .createSolutionBuilder(
                ts.createSolutionBuilderHost(ts.sys),
                [generated],
                { force: true },
              )
              .build(),
          ).toBe(0);
        },
      );
    },
  );

  it.each(['direct', 'inherited', 'base-url', 'relative'] as const)(
    'preserves relocated config path semantics: %s',
    async (variant) => {
      const compilerOptions = {
        composite: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2020',
        lib: ['es5'],
        types: [],
        ignoreDeprecations: '6.0',
      };
      const paths = {
        '@dep': [
          variant === 'relative' ? './b/index.ts' : '${configDir}/b/index.ts',
          variant === 'inherited' ? '../c/index.ts' : './c/index.ts',
        ],
      };
      await withFixture(
        {
          'tsconfig.json': json({
            files: [],
            references: ['a', 'b', 'c'].map((name) => ({
              path: `./tsconfig.${name}.json`,
            })),
          }),
          'shared/base.json': json({ compilerOptions: { paths } }),
          'tsconfig.a.json': json({
            ...(variant === 'inherited' && { extends: './shared/base.json' }),
            compilerOptions: {
              ...compilerOptions,
              rootDir: './a',
              ...(variant === 'base-url'
                ? {
                    baseUrl: '${configDir}',
                    paths: { '@dep': ['./b/index.ts', './c/index.ts'] },
                  }
                : variant === 'inherited'
                  ? {}
                  : { paths }),
            },
            files: ['a/index.ts'],
            liminaOptions: { outputs: { rootDir: './a', outDir: './out/a' } },
          }),
          ...Object.fromEntries(
            ['b', 'c'].map((name) => [
              `tsconfig.${name}.json`,
              json({
                compilerOptions: { ...compilerOptions, rootDir: `./${name}` },
                files: [`${name}/index.ts`],
                liminaOptions: {
                  outputs: { rootDir: `./${name}`, outDir: `./out/${name}` },
                },
              }),
            ]),
          ),
          'a/index.ts': 'export { value } from "@dep";',
          'b/index.ts': 'export const value: number = 1;',
          'c/index.ts': 'export const value: string = "wrong provider";',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['tsconfig.json'] },
          };

          const graph = await fixture.prepare();
          const source = fixture.path('tsconfig.a.json');
          expect(
            graph.dependencyEdges.map((edge) => edge.toConfigPath),
          ).toEqual([fixture.path('tsconfig.b.json')]);
          const configs = generatedBuildConfigs(graph, source);
          expect(
            ts
              .createSolutionBuilder(
                ts.createSolutionBuilderHost(ts.sys),
                configs,
                { force: true },
              )
              .build(),
          ).toBe(0);
          expect(
            await readFile(fixture.path('out/a/index.d.ts'), 'utf8'),
          ).toContain('@dep');
        },
      );
    },
  );

  it.each([
    { directA: 'declaration shadow', target: './refs/a.d.ts' },
    { directA: 'provider source', target: './a/index.ts' },
  ])(
    "resolves emitted declaration imports through the referenced project's paths: $directA",
    async ({ target }) => {
      const compilerOptions = {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        composite: true,
        strict: true,
        types: [],
        lib: ['es5'],
      };
      const packageIdentity = { name: 'paths-fixture', version: '1.0.0' };
      const fixture = await createSemanticRepairFixture({
        'package.json': json({
          ...packageIdentity,
          private: true,
          type: 'module',
          packageManager: 'npm@11.6.1',
        }),
        'package-lock.json': json({
          ...packageIdentity,
          lockfileVersion: 3,
          packages: { '': packageIdentity },
        }),
        'limina.config.mjs':
          'export default {regions:{checkers:{tsc:{include:["tsconfig.json"]}}}};',
        'tsconfig.json': json({
          files: [],
          references: ['a', 'b', 'c'].map((leaf) => ({
            path: `./tsconfig.${leaf}.json`,
          })),
        }),
        'tsconfig.a.json': filesConfig(['a/index.ts'], compilerOptions),
        'tsconfig.b.json': filesConfig(['b/index.ts'], {
          ...compilerOptions,
          paths: { '@ref/a': ['./a/index.ts'] },
        }),
        'tsconfig.c.json': filesConfig(['c/index.ts'], {
          ...compilerOptions,
          paths: { '@ref/a': [target] },
        }),
        'a/index.ts': "export class A { readonly kind = 'provider'; }",
        'refs/a.d.ts': "export declare class A { readonly kind: 'shadow'; }",
        'b/index.ts':
          "import { A } from '@ref/a'; export const b: A = new A();",
        'c/index.ts': [
          "import { b } from '../b/index';",
          "export const fromB: 'provider' = b.kind;",
          "import type { A as DirectA } from '@ref/a';",
          "export type DirectKind = DirectA['kind'];",
        ].join('\n'),
      });
      try {
        const config = await loadConfig({
          configPath: fixture.path('limina.config.mjs'),
        });
        const graph = await prepareGeneratedTsconfigGraph(config);
        const mapping = graph.sourceToDts.get('tsc')!;
        const aConfig = mapping.get(fixture.path('tsconfig.a.json'))!;
        const bConfig = mapping.get(fixture.path('tsconfig.b.json'))!;
        const cConfig = mapping.get(fixture.path('tsconfig.c.json'))!;
        const a = parseGeneratedProject(aConfig);
        const b = parseGeneratedProject(bConfig);
        const c = parseGeneratedProject(cConfig);
        const hasDeclarationShadow = target === './refs/a.d.ts';
        expect(directGeneratedReferences(a)).toEqual([]);
        expect(directGeneratedReferences(b)).toEqual([aConfig]);
        expect(directGeneratedReferences(c)).toEqual(
          hasDeclarationShadow
            ? [bConfig]
            : [aConfig, bConfig].sort(compareCodeUnits),
        );
        const aSource = fixture.path('a/index.ts');
        const bSource = fixture.path('b/index.ts');
        const aDeclaration = generatedDeclaration(a, aSource);
        const bDeclaration = generatedDeclaration(b, bSource);
        const files = await buildGeneratedProject(fixture.root, cConfig, c);
        expect(await readFile(bDeclaration, 'utf8')).toContain('@ref/a');
        expect(files).toEqual(
          expect.arrayContaining([aDeclaration, bDeclaration]),
        );
        expect(files.includes(fixture.path('refs/a.d.ts'))).toBe(
          hasDeclarationShadow,
        );
        expect(files).not.toContain(aSource);
        expect(files).not.toContain(bSource);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([
    'unknown',
    'implementation',
    'same-target',
    'unowned',
    'listed',
  ] as const)(
    'admits output-only obligations by candidate impact: %s',
    async (variant) => {
      const extension = variant === 'implementation' ? 'ts' : 'json';
      const compilerOptions = {
        composite: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2020',
        types: [],
        resolveJsonModule: true,
        libReplacement: true,
        rootDir: './src',
      };
      await withFixture(
        {
          'tsconfig.json': json({
            files: [],
            references: [
              { path: './tsconfig.a.json' },
              ...(['unowned', 'listed'].includes(variant)
                ? []
                : [{ path: './tsconfig.b.json' }]),
            ],
          }),
          'tsconfig.a.json': json({
            compilerOptions,
            files: [
              'src/a.ts',
              ...(variant === 'listed' ? ['src/value.json'] : []),
            ],
            liminaOptions: {
              outputs: {
                target: variant === 'same-target' ? 'ES2020' : 'ES2022',
                rootDir: './src',
                outDir: './out/a',
              },
            },
          }),
          'tsconfig.b.json': json({
            compilerOptions,
            files: [`src/value.${extension}`],
            liminaOptions: {
              outputs: {
                target: 'ES2020',
                rootDir: './src',
                outDir: './out/b',
              },
            },
          }),
          'src/a.ts': 'export const a = 1;',
          [`src/value.${extension}`]:
            extension === 'ts' ? 'export default 1;' : '{"value":1}',
          'node_modules/@typescript/lib-es2022/package.json': json({
            name: '@typescript/lib-es2022',
            types: '../../../library/es2022.d.ts',
          }),
          'library/es2022.d.ts': `/// <reference lib="es2020" />\nimport value from '../src/value.${extension}'; export type Value = typeof value;`,
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            tsc: { include: ['tsconfig.json'] },
          };

          const preparation = prepareWithWorkspaceLibraries(fixture);
          switch (variant) {
            case 'unowned': {
              await expect(preparation).rejects.toThrow(
                'Generated JSON input is outside source membership',
              );
              break;
            }
            case 'unknown': {
              await expect(preparation).rejects.toThrow(
                'Unproved output compilation relation',
              );
              break;
            }
            case 'implementation': {
              await expect(preparation).rejects.toThrow(
                'not covered by existing output references',
              );
              break;
            }
            default: {
              const graph = await preparation;
              expect(graph.dependencyEdges).toEqual([]);
              const source = fixture.path('tsconfig.a.json');
              const entries = generatedBuildConfigs(graph, source);
              expect(
                ts
                  .createSolutionBuilder(
                    ts.createSolutionBuilderHost(ts.sys),
                    entries,
                    { force: true },
                  )
                  .build(),
              ).toBe(0);
            }
          }
        },
      );
    },
  );

  it.each([
    {
      sourceTarget: 'ES2022',
      outputTarget: 'ES2020',
      lib: undefined,
      same: false,
    },
    {
      sourceTarget: 'ES2022',
      outputTarget: 'ES2022',
      lib: undefined,
      same: true,
    },
    {
      sourceTarget: 'ES2022',
      outputTarget: 'ES2020',
      lib: ['ES2022'],
      same: true,
    },
    {
      sourceTarget: undefined,
      outputTarget: undefined,
      lib: undefined,
      same: false,
    },
  ])(
    'preserves legal output target library differences: $sourceTarget -> $outputTarget',
    async ({ sourceTarget, outputTarget, lib, same }) => {
      await withFixture(
        {
          'packages/pkg/tsconfig.json': json({
            compilerOptions: {
              module: 'ESNext',
              moduleResolution: 'Bundler',
              types: [],
              target: sourceTarget,
              lib,
            },
            files: ['src/index.ts'],
            liminaOptions: {
              outputs: { rootDir: './src', target: outputTarget },
            },
          }),
          'packages/pkg/src/index.ts': 'export const value=1;',
        },
        async (fixture) => {
          const source = fixture.path('packages/pkg/tsconfig.json');
          const graph = await fixture.prepare();
          const configs = generatedBuildConfigs(graph, source);
          const libs = (configPath: string) => {
            const parsed = parseProject(fixture.config, configPath);
            return ts
              .createProgram({
                rootNames: parsed.fileNames,
                options: parsed.options,
              })
              .getSourceFiles()
              .filter((file) => /lib\.[^/]+\.d\.ts$/.test(file.fileName))
              .map((file) => path.basename(file.fileName))
              .sort(compareCodeUnits);
          };
          expect(
            JSON.stringify(libs(source)) === JSON.stringify(libs(configs[1])),
          ).toBe(same);
          expect(graph.dependencyEdges).toEqual([]);
          expect(
            graph.typeInputProjections?.every(
              (receipt) =>
                receipt.scope === 'config-type-directives' &&
                receipt.source.length === 0,
            ),
          ).toBe(true);
          expect(
            ts
              .createSolutionBuilder(
                ts.createSolutionBuilderHost(ts.sys),
                configs,
                { force: true },
              )
              .build(),
          ).toBe(0);
        },
      );
    },
  );
  it.each(['relative', 'inherited-relative', 'absolute'])(
    'preserves uncovered typeRoots inputs for the final Checker: %s',
    async (variant) => {
      const compilerOptions = {
        ...STANDARD_COMPILER_OPTIONS,
        lib: ['es5'],
        types: ['./env'],
        typeRoots: ['./types'],
      };
      await withFixture(
        {
          'packages/a/package.json': json({
            name: '@example/a',
            private: true,
          }),
          'packages/b/package.json': json({
            name: '@example/b',
            private: true,
          }),
          'packages/c/package.json': json({
            name: '@example/c',
            private: true,
          }),
          'packages/a/tsconfig.json': json({
            ...(variant === 'inherited-relative'
              ? { extends: './base.json' }
              : { compilerOptions }),
            files: ['src/index.ts'],
            liminaOptions: { outputs: { rootDir: './src' } },
          }),
          'packages/a/base.json': json({ compilerOptions }),
          'packages/a/src/index.ts': 'export const value = 1;',
          'packages/a/env.d.ts':
            'import type { Value } from "../b/src/index"; export declare const value: Value;',
          'packages/a/types/env/index.d.ts':
            'import type { Value } from "../../../c/src/index"; export declare const value: Value;',
          ...Object.fromEntries(
            ['b', 'c'].flatMap((name) => [
              [
                `packages/${name}/tsconfig.json`,
                json({
                  compilerOptions: {
                    ...STANDARD_COMPILER_OPTIONS,
                    lib: ['es5'],
                  },
                  files: ['src/index.ts'],
                  liminaOptions: { outputs: { rootDir: './src' } },
                }),
              ],
              [
                `packages/${name}/src/index.ts`,
                'export interface Value { value: number }',
              ],
            ]),
          ),
        },
        async (fixture) => {
          const source = fixture.path('packages/a/tsconfig.json');
          if (variant === 'absolute') {
            await writeText(
              source,
              json({
                compilerOptions: {
                  ...compilerOptions,
                  types: [fixture.path('packages/a/env.d.ts')],
                },
                files: ['src/index.ts'],
                liminaOptions: { outputs: { rootDir: './src' } },
              }),
            );
          }
          const selected = fixture.path(
            variant === 'absolute'
              ? 'packages/a/env.d.ts'
              : 'packages/a/types/env/index.d.ts',
          );
          const graph = await fixture.prepare();
          expect(
            graph.dependencyEdges
              .filter((edge) => edge.fromConfigPath === source)
              .map((edge) => edge.toConfigPath),
          ).toEqual([
            fixture.path(
              variant === 'absolute'
                ? 'packages/b/tsconfig.json'
                : 'packages/c/tsconfig.json',
            ),
          ]);
          const configs = generatedBuildConfigs(graph, source);
          for (const configPath of configs) {
            const receipt = graph.typeInputProjections!.find(
              (value) => value.generatedConfig === configPath,
            )!;
            expect(receipt.source.map((entry) => entry.target)).toEqual([
              selected,
            ]);
            expect(receipt.generated.map((entry) => entry.target)).toEqual([
              selected,
            ]);
            const parsed = parseProject(fixture.config, configPath);
            expect(parsed.fileNames).toEqual([
              fixture.path('packages/a/src/index.ts'),
            ]);
            expect(parsed.options.typeRoots).toEqual([
              fixture.path('packages/a/types'),
            ]);
          }
          const diagnostics: ts.Diagnostic[] = [];
          const host = ts.createSolutionBuilderHost(
            ts.sys,
            undefined,
            (diagnostic) => {
              diagnostics.push(diagnostic);
            },
          );
          expect(
            ts.createSolutionBuilder(host, configs, { force: true }).build(),
          ).toBe(0);
          expect(diagnostics).toEqual([]);
        },
      );
    },
  );
  it('keeps a source type miss despite an unrelated declaration beside generated configs', async () => {
    await withFixture(
      {
        'packages/a/tsconfig.json': filesConfig(
          ['src/index.ts'],
          STANDARD_COMPILER_OPTIONS,
        ),
        'packages/a/src/index.ts': 'export const value = 1;',
      },
      async (fixture) => {
        const source = fixture.path('packages/a/tsconfig.json');
        const graph = await fixture.prepare();
        const generated = graph.sourceToDts.get('tsc')!.get(source)!;
        await writeText(
          path.join(path.dirname(generated), 'env.d.ts'),
          'export interface Unrelated {}',
        );
        await writeText(
          source,
          filesConfig(['src/index.ts'], {
            ...STANDARD_COMPILER_OPTIONS,
            types: ['./env'],
            typeRoots: [],
          }),
        );
        const preserved = await fixture.prepare();
        const receipt = preserved.typeInputProjections!.find(
          (value) => value.sourceConfig === source,
        )!;
        expect(receipt.source.map((value) => value.target)).toEqual([null]);
        expect(receipt.generated.map((value) => value.target)).toEqual([null]);
      },
    );
  });
  it.each([
    {
      sourceTarget: 'ES2023',
      outputTarget: 'ES2020',
      component: false,
      missingRelation: false,
    },
    {
      sourceTarget: 'ES2020',
      outputTarget: 'ES2023',
      component: true,
      missingRelation: false,
    },
    {
      sourceTarget: 'ES2023',
      outputTarget: 'ES2020',
      component: true,
      missingRelation: true,
    },
  ])(
    'validates Vue output with $sourceTarget -> $outputTarget (component=$component, missingRelation=$missingRelation)',
    async ({ sourceTarget, outputTarget, component, missingRelation }) => {
      const compilerOptions = {
        ...STANDARD_COMPILER_OPTIONS,
        target: sourceTarget,
        skipLibCheck: true,
      };
      await withFixture(
        {
          'packages/a/package.json': json({
            name: '@output/a',
            type: 'module',
          }),
          'packages/b/package.json': json({
            name: '@output/b',
            type: 'module',
          }),
          'packages/a/tsconfig.json': json({
            compilerOptions,
            include: ['src/**/*'],
            liminaOptions: {
              outputs: { rootDir: 'src', target: outputTarget },
            },
          }),
          'packages/b/tsconfig.json': json({
            compilerOptions,
            files: ['src/value.ts'],
            liminaOptions: {
              outputs: { rootDir: 'src', target: outputTarget },
            },
          }),
          'packages/b/src/value.ts': 'export const value: number = 1;',
          [component ? 'packages/a/src/App.vue' : 'packages/a/src/index.ts']:
            component
              ? '<script setup lang="ts">import {value} from "../../b/src/value.js";</script><template>{{value}}</template>'
              : 'export {value} from "../../b/src/value.js";',
        },
        async (fixture) => {
          fixture.config.regions!.checkers = {
            'vue-tsc': { include: ['packages/**/tsconfig.json'] },
          };

          await linkInstalledPackage({
            installedName: 'vue',
            packageName: 'vue',
            rootDir: fixture.rootDir,
          });
          if (missingRelation) {
            const createOutput =
              generatedConfigs.createGeneratedOutputProjectConfig;
            vi.spyOn(
              generatedConfigs,
              'createGeneratedOutputProjectConfig',
            ).mockImplementation((options) => {
              options.project.outputReferences.clear();
              return createOutput(options);
            });
            const preparation = fixture.prepare();
            await expect(preparation).rejects.toThrow(
              'an output dependency is not covered by existing output references',
            );
            await expect(preparation).rejects.toMatchObject({
              analysis: {
                outcome: {
                  execution: 'completed',
                  graphTransaction: { state: 'failed' },
                  governance: { state: 'compliant', diagnostics: [] },
                  buildAdmission: { state: 'unavailable' },
                },
              },
            });
            return;
          }
          const outputs = new Map<string, (string | undefined)[]>();
          const acquire = VueSemanticContextManager.prototype.acquire;
          const contexts = vi
            .spyOn(VueSemanticContextManager.prototype, 'acquire')
            .mockImplementation(function (
              this: VueSemanticContextManager,
              identity,
            ) {
              const context = acquire.call(this, identity);
              if (
                identity.outputProjection &&
                !outputs.has(identity.configPath)
              ) {
                outputs.set(
                  identity.configPath,
                  context.program
                    .getResolvedProjectReferences()
                    ?.map((reference) => reference?.sourceFile.fileName) ?? [],
                );
              }
              return context;
            });
          const graph = await fixture.prepare();
          const source = fixture.path('packages/a/tsconfig.json');
          const output = graph.configToOutputBuild
            .get('vue-tsc')!
            .get(source)!.path;
          contexts.mockRestore();
          expect(outputs.get(output)).toEqual([
            graph.configToOutputBuild
              .get('vue-tsc')!
              .get(fixture.path('packages/b/tsconfig.json'))!.path,
          ]);
          const parsed = parseProject(fixture.config, output);
          expect(parsed.options.target).toBe(
            ts.ScriptTarget[outputTarget as 'ES2020' | 'ES2023'],
          );
          expect(graph.dependencyEdges).toContainEqual(
            expect.objectContaining({
              fromConfigPath: source,
              toConfigPath: fixture.path('packages/b/tsconfig.json'),
              kind: 'declaration-provider',
            }),
          );
          const build = await runCheckerBuild(
            fixture.rootDir,
            output,
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          );
          expect(build.stderr).toBe('');
          expect(
            existsSync(
              fixture.path(
                'packages/a/dist',
                component ? 'App.vue.d.ts' : 'index.d.ts',
              ),
            ),
          ).toBe(true);
        },
      );
    },
  );

  it.each([
    { explicitLibrary: false, installed: false },
    { explicitLibrary: true, installed: false },
    { explicitLibrary: false, installed: true },
    { explicitLibrary: true, installed: true },
  ])(
    'bounds replacement libraries by their resolved location (explicit lib=$explicitLibrary, installed=$installed)',
    async ({ explicitLibrary, installed }) => {
      const library = installed
        ? 'node_modules/@typescript/lib-es2022/index.d.ts'
        : 'library/es2022.d.ts';
      const target = installed
        ? '../../../packages/b/src/index'
        : '../packages/b/src/index';
      await withFixture(
        {
          'packages/a/package.json': json({
            name: '@example/a',
            private: true,
          }),
          'packages/b/package.json': json({
            name: '@example/b',
            private: true,
          }),
          'packages/a/tsconfig.json': json({
            compilerOptions: {
              module: 'ESNext',
              moduleResolution: 'Bundler',
              target: 'ES2020',
              types: [],
              libReplacement: true,
              ...(explicitLibrary && { lib: ['ES2022'] }),
            },
            files: ['src/index.ts'],
            liminaOptions: { outputs: { rootDir: './src', target: 'ES2022' } },
          }),
          'packages/a/src/index.ts': 'export const value = 1;',
          'node_modules/@typescript/lib-es2022/package.json': json({
            name: '@typescript/lib-es2022',
            version: '1.0.0',
            types: installed ? 'index.d.ts' : '../../../library/es2022.d.ts',
          }),
          [library]: `/// <reference lib="es2020" />\nimport type { Value } from "${target}"; export declare const value: Value;`,
          'packages/b/tsconfig.json': json({
            compilerOptions: STANDARD_COMPILER_OPTIONS,
            files: ['src/index.ts'],
            liminaOptions: { outputs: { rootDir: './src' } },
          }),
          'packages/b/src/index.ts': 'export interface Value { value: number }',
        },
        async (fixture) => {
          // An implicit ES2022 request first loads the compiler's external
          // lib.es2022.full.d.ts. Its references stay outside graph traversal.
          const graph = await fixture.prepare();
          expect(edgePairs(graph)).toEqual(
            installed || !explicitLibrary
              ? []
              : [
                  [
                    fixture.path('packages/a/tsconfig.json'),
                    fixture.path('packages/b/tsconfig.json'),
                  ],
                ],
          );
          const source = fixture.path('packages/a/tsconfig.json');
          const output = graph.configToOutputBuild
            .get('tsc')!
            .get(source)!.path;
          const parsed = parseProject(fixture.config, output);
          const program = ts.createProgram({
            rootNames: parsed.fileNames,
            options: parsed.options,
          });
          expect(
            program.getSourceFile(fixture.path('packages/b/src/index.ts')),
          ).toBeDefined();
          expect(program.getRootFileNames()).toEqual([
            fixture.path('packages/a/src/index.ts'),
          ]);
        },
      );
    },
  );
});

async function prepareWithWorkspaceLibraries(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  // A vendored TypeScript library can introduce output-only requests.
  // Keep its actual default entries and their directives inside the region.
  const compiler = path.dirname(ts.sys.getExecutingFilePath());
  await cp(compiler, fixture.path('compiler'), {
    recursive: true,
    filter: (file) =>
      file === compiler || /^lib\..*d\.ts$/u.test(path.basename(file)),
  });
  const executable = vi
    .spyOn(ts.sys, 'getExecutingFilePath')
    .mockReturnValue(fixture.path('compiler/typescript.js'));
  try {
    return await fixture.prepare();
  } finally {
    executable.mockRestore();
  }
}
