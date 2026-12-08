import { loadConfig } from '#config/loader';
import type { ResolvedLiminaConfig, SourceCheckConfig } from '#config/runner';
import { prepareProducerBuildPlan } from '#core/build-graph/runner';
import {
  createImportAnalysisContext,
  parseProject,
} from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  projectCompilationPrerequisite,
  projectSupplementalPrerequisite,
} from '../core/build-graph/compilation-prerequisite';
import { readFrameworkInferenceAmbiguities } from '../core/build-graph/core-collection-run';
import * as generatedConfigs from '../core/build-graph/generated-configs';
import type { DependencyAnalysisResult } from '../core/build-graph/types';
import type { SupplementalResolutionRequest } from '../core/import-analysis/supplemental-resolution';
import { createManagedOutputDeclarationLookup } from '../core/import-graph/managed-output-provider';
import { createProjectDependencyCaches } from '../core/project-dependencies/runner';
import { VueSemanticContextManager } from '../core/vue-semantic/context';
import { collectVueRequestInventory } from '../core/vue-semantic/request-inventory';
import { summarizeCompilationObligation } from '../domain/analysis/native-obligation';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { LiminaPreflightManager } from '../preflight/manager';
import { ExecutionAdmission } from '../typecheck/admission/execution-admission';
import { createCheckerTarget } from '../typecheck/targets';
import { resolveGeneratedGraphCheckers } from './helpers/checker-resolution';
import {
  conditionalProviders,
  conditionalReferenceFiles,
  type ConditionalReferenceMode,
  expectConditionalReferenceEdges,
} from './helpers/conditional-reference-fixture';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { observeNativeIssuance } from './helpers/issued-observation';
import {
  createFixturePathResolver,
  toPortablePath,
  toPortableRelativePaths,
} from './helpers/path';
import { createSemanticRepairFixture } from './helpers/semantic-repair';

const observed = observeNativeIssuance();

const execFileAsync = promisify(execFile);
const requireFromTest = createRequire(import.meta.url);

function resolveInstalledPackageRoot(options: {
  installedName: string;
  packageName: string;
}): string {
  const readPackageName = (manifestPath: string): string | undefined => {
    try {
      return (
        JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }
      ).name;
    } catch {
      return undefined;
    }
  };
  try {
    const manifestPath = requireFromTest.resolve(
      `${options.installedName}/package.json`,
    );
    if (readPackageName(manifestPath) === options.packageName) {
      return path.dirname(manifestPath);
    }
  } catch {
    // Packages may intentionally hide package.json behind exports.
  }
  let directory = path.dirname(requireFromTest.resolve(options.installedName));
  while (true) {
    if (
      readPackageName(path.join(directory, 'package.json')) ===
      options.packageName
    )
      return directory;
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(
        `Unable to find the ${options.packageName} package root for ${options.installedName}.`,
      );
    }
    directory = parent;
  }
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function linkInstalledPackage(options: {
  installedName: string;
  packageName: string;
  rootDir: string;
}): Promise<void> {
  const packageRoot = resolveInstalledPackageRoot({
    installedName: options.installedName,
    packageName: options.packageName,
  });
  const segments = options.packageName.split('/');
  const packageBaseName = segments.pop()!;
  const nodeModulesDirectory = path.join(
    options.rootDir,
    'node_modules',
    ...segments,
  );
  await mkdir(nodeModulesDirectory, { recursive: true });
  await symlink(
    packageRoot,
    path.join(nodeModulesDirectory, packageBaseName),
    'junction',
  );
}

async function linkAstroToolchain(rootDirectory: string): Promise<void> {
  await Promise.all([
    linkInstalledPackage({
      installedName: '@astrojs/check',
      packageName: '@astrojs/check',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'astro',
      packageName: 'astro',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'typescript',
      packageName: 'typescript',
      rootDir: rootDirectory,
    }),
  ]);
}

async function linkVueToolchain(rootDirectory: string): Promise<void> {
  const vueTscPackagePath = requireFromTest.resolve('vue-tsc/package.json');
  const nodeModulesDirectory = path.join(rootDirectory, 'node_modules');

  await mkdir(nodeModulesDirectory, { recursive: true });
  await symlink(
    path.dirname(vueTscPackagePath),
    path.join(nodeModulesDirectory, 'vue-tsc'),
    'junction',
  );
}

async function createFixture(
  files: Record<string, string>,
  options: {
    astroToolchain?: boolean;
    source?: SourceCheckConfig;
    svelteCompiler?: boolean;
    svelteTransform?: boolean;
  } = {},
): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  rootDir: string;
  path: ReturnType<typeof createFixturePathResolver>;
}> {
  const rootDirectoryTemporaryPath = await mkdtemp(
    path.join(tmpdir(), 'limina-generated-graph-'),
  );
  const rootDirectory = await realpath(rootDirectoryTemporaryPath);
  const hasAstro = Object.keys(files).some((filePath) =>
    filePath.endsWith('.astro'),
  );
  const hasSvelte = Object.keys(files).some((filePath) =>
    filePath.endsWith('.svelte'),
  );
  const fixtureFiles = {
    'package.json': `${JSON.stringify(
      {
        dependencies: hasAstro
          ? {
              ...readAstroTestToolchain(requireFromTest).dependencies,
            }
          : undefined,
        name: 'root',
        private: true,
      },
      null,
      2,
    )}\n`,
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  };

  for (const [relativePath, text] of Object.entries(fixtureFiles)) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }
  await linkVueToolchain(rootDirectory);
  if (hasSvelte && !hasAstro) {
    await linkInstalledPackage({
      installedName: 'typescript',
      packageName: 'typescript',
      rootDir: rootDirectory,
    });
  }
  if (hasSvelte && options.svelteCompiler !== false) {
    await linkInstalledPackage({
      installedName: 'svelte-v4-min',
      packageName: 'svelte',
      rootDir: rootDirectory,
    });
  }
  if (hasSvelte && options.svelteTransform !== false) {
    await linkInstalledPackage({
      installedName: 'svelte2tsx',
      packageName: 'svelte2tsx',
      rootDir: rootDirectory,
    });
  }
  if (hasAstro && options.astroToolchain !== false) {
    await linkAstroToolchain(rootDirectory);
  }

  return {
    path: createFixturePathResolver(rootDirectory),
    cleanup: async () => {
      await rm(rootDirectory, { force: true, recursive: true });
    },
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
      scope: {
        checkers: {
          tsc: {
            include: ['packages/**/tsconfig.json'],
          },
        },
      },
      ...(options.source !== undefined && { source: options.source }),
    }),
    rootDir: rootDirectory,
  };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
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
  fixture.config.scope!.checkers = { auto: {} };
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
      fixture.config.scope!.regions = {
        exclude: [
          {
            kind: 'workspace-package',
            include: ['packages/outside'],
            reason: 'Separate governance',
          },
        ],
      };
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        /Generated graph import crosses governance boundary[\s\S]*packages\/app\/src\/index\.ts/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('retains an unresolved declaration choice for a promoted TypeScript consumer', async () => {
    const fixture = await createFixture({
      ...astroPromotionProvider,
      'packages/app/src/index.ts':
        "export {theme} from '../../astro/src/theme';\nexport type {Shared} from '../../astro/src/shared';",
      'packages/app/tsconfig.json': json({
        compilerOptions: promotionCompilerOptions,
        files: ['src/index.ts'],
      }),
      'packages/astro/src/shared.d.ts': 'export type Shared = string;',
      'packages/astro/src/Other.astro': '<p>Other</p>',
      'packages/astro/tsconfig.json': json({
        files: [],
        references: [
          { path: './tsconfig.first.json' },
          { path: './tsconfig.other.json' },
        ],
      }),
      'packages/astro/tsconfig.first.json': json({
        compilerOptions: promotionCompilerOptions,
        include: ['src/Page.astro', 'src/shared.d.ts', 'src/theme.ts'],
      }),
      'packages/astro/tsconfig.other.json': json({
        compilerOptions: promotionCompilerOptions,
        include: ['src/Other.astro', 'src/shared.d.ts'],
      }),
    });
    fixture.config.scope!.checkers = {
      astro: { include: ['packages/astro/tsconfig.json'] },
    };
    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        /packages\/app\/tsconfig\.json: .*packages\/astro\/src\/shared\.d\.ts: Choose a declaration context/u,
      );
    } finally {
      await fixture.cleanup();
    }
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
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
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
  }, 60_000);

  it('does not suppress a configured type input with noResolve or invent its provider mapping', async () => {
    const fixture = await createAstroPromotionFixture('export {};', {
      noResolve: true,
      types: ['../astro'],
    });
    try {
      let failure: unknown;
      try {
        await prepareGeneratedTsconfigGraph(fixture.config);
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
      const preparation = prepareGeneratedTsconfigGraph(fixture.config);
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
    const fixture = await createFixture({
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
    });
    fixture.config.scope!.checkers = { auto: {} };
    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        /Framework checker promotion conflict:[\s\S]+checker: astro[\s\S]+packages\/app\/src\/index\.ts:2 imports \.\.\/\.\.\/astro\/src\/theme[\s\S]+checker: svelte-check[\s\S]+packages\/app\/src\/index\.ts:1 imports \.\.\/\.\.\/svelte\/src\/token/u,
      );
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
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
      });
      fixture.config.scope!.checkers = {
        auto: {},
        tsc: { include: ['packages/build/tsconfig.json'] },
      };
      try {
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('projects only the buildable members of a mixed auto solution after promotion', async () => {
    const fixture = await createFixture({
      ...astroPromotionProvider,
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          { path: './tsconfig.primary.json' },
          { path: './tsconfig.secondary.json' },
        ],
      }),
      'packages/app/tsconfig.primary.json': json({
        compilerOptions: promotionCompilerOptions,
        files: ['src/primary.ts'],
      }),
      'packages/app/tsconfig.secondary.json': json({
        compilerOptions: promotionCompilerOptions,
        files: ['src/secondary.ts'],
      }),
      'packages/app/src/primary.ts':
        "export { theme } from '../../astro/src/theme';",
      'packages/app/src/secondary.ts': 'export const value = 0;',
    });
    fixture.config.scope!.checkers = { auto: {} };
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const app = fixture.path('packages/app/tsconfig.primary.json');
      const secondaryConfig = fixture.path(
        'packages/app/tsconfig.secondary.json',
      );
      expect(graph.ownershipPlan.typeConfigs.get(app)?.finalOwner).toBe(
        'astro',
      );
      expect(graph.sourceToDts.get('tsc')?.has(secondaryConfig)).toBe(true);
      expect(graph.sourceToBuild.get('tsc')?.has(app)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        ...astroPromotionProvider,
        'packages/app/src/index.ts':
          "export { theme } from '../../astro/src/theme';",
        'packages/app/tsconfig.json': json({
          compilerOptions: promotionCompilerOptions,
          files: ['src/index.ts'],
          liminaOptions,
        }),
      });
      fixture.config.scope!.checkers = { auto: {} };
      try {
        await expect(
          prepareGeneratedTsconfigGraph(fixture.config),
        ).rejects.toThrow(
          `Promoted framework checker cannot retain liminaOptions.${field}`,
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

async function readGeneratedIndexDeclaration(
  rootDirectory: string,
): Promise<string> {
  const matches = (await readdir(rootDirectory, { recursive: true })).filter(
    (filePath) => path.basename(filePath) === 'index.d.ts',
  );
  expect(matches).toHaveLength(1);
  return readFile(path.join(rootDirectory, matches[0]!), 'utf8');
}

async function linkWorkspacePackage(
  rootDirectory: string,
  importer: string,
  target: string,
  packageName: string,
): Promise<void> {
  const [scope, name] = packageName.split('/', 2);
  const nodeModulesDirectory =
    scope && name
      ? path.join(rootDirectory, importer, 'node_modules', scope)
      : path.join(rootDirectory, importer, 'node_modules');

  await mkdir(nodeModulesDirectory, {
    recursive: true,
  });
  await symlink(
    path.relative(nodeModulesDirectory, path.join(rootDirectory, target)),
    path.join(nodeModulesDirectory, name ?? packageName),
  );
}

function managedOutputCompilerOptions(): Record<string, unknown> {
  return {
    module: 'ESNext',
    moduleResolution: 'bundler',
    strict: true,
    target: 'ES2023',
    types: [],
  };
}

function createSpiedImportAnalysis() {
  const base = createImportAnalysisContext();
  const resolveSupplementalImport = vi.fn(base.resolveSupplementalImport!);
  return {
    context: { ...base, resolveSupplementalImport },
    resolveSupplementalImport,
  };
}

async function readGeneratedReferences(options: {
  checkerName?: string;
  projectRelativePath: string;
  rootDir: string;
}): Promise<{ path: string }[]> {
  const checkerName = options.checkerName ?? 'tsc';
  const generatedConfig = JSON.parse(
    await readFile(
      path.join(
        options.rootDir,
        `.limina/tsconfig/checkers/${checkerName}/projects/${options.projectRelativePath}/tsconfig.dts.json`,
      ),
      'utf8',
    ),
  ) as {
    references?: { path: string }[];
  };

  return generatedConfig.references ?? [];
}

describe('prepareGeneratedTsconfigGraph', () => {
  it('requires one package scope for a named source leaf before it acquires its first root', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': json({ name: 'a' }),
      'packages/b/package.json': json({ name: 'b' }),
      'packages/a/tsconfig.json': json({
        files: [],
        references: [{ path: './link/tsconfig.leaf.json' }],
      }),
      'packages/b/configs/base.json': '{}',
      'packages/b/configs/tsconfig.leaf.json': json({
        extends: './base.json',
        files: [],
        include: [],
      }),
    });
    try {
      await symlink(
        fixture.path('packages/b/configs'),
        fixture.path('packages/a/link'),
        'junction',
      );
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            checkers: { tsc: { include: ['packages/a/tsconfig.json'] } },
          },
        }),
      ).rejects.toThrow(
        'compiler path config package.json: packages/a/package.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { target: 'src', root: 'index.ts', accepted: false },
    { target: '.', root: 'src/index.ts', accepted: true },
  ])(
    'checks the compiler package scope of a root reached through a link to $target',
    async ({ target, root, accepted }) => {
      const fixture = await createFixture({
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
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            module: 'NodeNext',
            target: 'ES2022',
            types: [],
            noLib: true,
          },
          files: [`../a/link/${root}`],
        }),
      });
      try {
        await symlink(
          fixture.path('packages/b', target),
          fixture.path('packages/a/link'),
          'junction',
        );
        const graph = prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('does not probe unused Vue tools for an explicit Native solution terminal', async () => {
    const fixture = await createFixture({
      'packages/solution/tsconfig.json': json({
        files: [],
        references: [{ path: '../app' }],
      }),
      'packages/app/src/index.ts': 'export const value = 1;',
      'packages/app/src/App.vue': '<template>Hello</template>',
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*'],
      }),
    });
    try {
      await rm(path.join(fixture.rootDir, 'node_modules/vue-tsc'));
      const graph = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          ...fixture.config.scope,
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
    } finally {
      await fixture.cleanup();
    }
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
    const fixture = await createFixture({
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
    });
    try {
      await linkAstroToolchain(fixture.rootDir);
      const graph = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: { ...fixture.config.scope, checkers: {} },
      });
      expect(
        graph.ownershipPlan.typeConfigs.get(
          fixture.path('packages/app/tsconfig.json'),
        ),
      ).toMatchObject({
        finalOwner: 'astro',
        frozenSemanticAuthority: { family: 'astro', source: 'config' },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { selection: 'inherited only', owner: 'tsc', extension: undefined },
    { selection: 'explicit checker', owner: 'vue-tsc', extension: '.md' },
    { selection: 'leaf override', owner: 'vue-tsc', extension: '.html' },
  ] as const)(
    'applies Vue extension precedence after authority selection: $selection',
    async ({ selection, owner, extension }) => {
      const fixture = await createFixture({
        'base-a.json': json({ vueCompilerOptions: { extensions: ['.md'] } }),
        'base-b.json': json({ vueCompilerOptions: { extensions: ['.html'] } }),
        'packages/app/src/App.md':
          '<template>Excluded inherited extension</template>',
        'packages/app/src/App.html': '<template>Current extension</template>',
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/tsconfig.json': json({
          extends: ['../../base-a.json', '../../base-b.json'],
          ...(selection === 'leaf override' && {
            vueCompilerOptions: { extensions: ['.html'] },
          }),
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        }),
      });
      try {
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            ...fixture.config.scope,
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([false, true])(
    'preserves obligations after an Auto consumer infers multiple frameworks: noResolve=%s',
    async (noResolve) => {
      const fixture = await createFixture({
        'packages/app/src/index.ts':
          "import Component from '../../view/src/App.vue'; export const value = Component;",
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            noLib: true,
            noResolve,
          },
          include: ['src/**/*.ts', 'src/**/*.astro', 'src/**/*.vue'],
        }),
        'packages/view/src/index.ts': 'export const value = 1;',
        'packages/view/src/App.vue':
          '<script setup lang="ts">const value = 1;</script>',
        'packages/view/tsconfig.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        }),
      });
      const caches = createProjectDependencyCaches();
      try {
        const result = prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              ...fixture.config.scope,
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
        expect(caches.supplementalAssessments).toHaveLength(1);
        const assessment = caches.supplementalAssessments![0]!;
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
        expect(
          caches.supplementalAssessments?.map((assessment) =>
            summarizeCompilationObligation(assessment.obligation),
          ),
        ).toEqual([noResolve ? 'not-required' : 'unknown']);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('retains Native unsupported-root errors after ambiguous framework inference', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue': '<template>Hello</template>',
      'packages/app/src/Page.astro': '<div />',
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        files: ['src/App.vue', 'src/Page.astro'],
      }),
    });
    const caches = createProjectDependencyCaches();
    try {
      await expect(
        prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: { ...fixture.config.scope, checkers: {} },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    'keeps ambiguous framework inference pending until Native build fallback: tsgo=%s',
    async (useTsgo) => {
      const fixture = await createFixture({
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/tsconfig.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
          include: ['src/**/*.ts', 'src/**/*.astro', 'src/**/*.svelte'],
          vueCompilerOptions: {},
        }),
      });
      const caches = createProjectDependencyCaches();
      try {
        const graph = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: { ...fixture.config.scope, checkers: { auto: { useTsgo } } },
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
        [`packages/app/src/App${extension}`]:
          '<script setup lang="ts">const value = 1;</script><template>Hello</template>',
        'packages/app/tsconfig.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
          vueCompilerOptions: { [key]: [extension] },
        }),
        'packages/empty/tsconfig.json': json({ files: [] }),
      });
      try {
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: { ...fixture.config.scope, checkers: {} },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('uses effective config features after ancestor types plugins and selectors are overridden', async () => {
    const fixture = await createFixture({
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
          ...managedOutputCompilerOptions(),
          noLib: true,
          plugins: [],
        },
        files: ['src/index.ts'],
        include: [],
      }),
    });
    const caches = createProjectDependencyCaches();
    try {
      const graph = await prepareGeneratedTsconfigGraph(
        { ...fixture.config, scope: { ...fixture.config.scope, checkers: {} } },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps Astro authority when a TypeScript source imports a Vue component', async () => {
    const fixture = await createFixture({
      'packages/app/src/Page.astro': '<div />',
      'packages/app/src/index.ts':
        "import Component from '../../view/src/App.vue'; export const value = Component;",
      'packages/app/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        include: ['src/**/*.ts', 'src/**/*.astro'],
      }),
      'packages/view/src/App.vue':
        '<script setup lang="ts">const value = 1;</script>',
      'packages/view/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        include: ['src/**/*.vue'],
      }),
    });
    try {
      const checkers = await resolveGeneratedGraphCheckers({
        ...fixture.config,
        scope: { ...fixture.config.scope, checkers: {} },
      });
      expect(checkers).toContainEqual(
        expect.objectContaining({
          name: 'astro',
          include: ['packages/app/tsconfig.json'],
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['auto', 'explicit-framework', 'literal-root'] as const)(
    'preserves Native solution references without reclassifying real source roots: %s',
    async (mode) => {
      const fixture = await createFixture({
        'packages/app/tsconfig.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
          ...(mode === 'literal-root'
            ? { files: ['src/Loose.vue'] }
            : { include: ['src/**/*'] }),
          references: [{ path: './tsconfig.lib.json' }],
        }),
        'packages/app/tsconfig.lib.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
          include: ['lib/**/*'],
        }),
        'packages/app/src/Loose.vue': '<template>Hello</template>',
        'packages/app/lib/index.ts': 'export const value = 1;',
      });
      const caches = createProjectDependencyCaches();
      try {
        if (mode === 'auto')
          await rm(path.join(fixture.rootDir, 'node_modules/vue-tsc'));
        const result = prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              ...fixture.config.scope,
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
            expect.objectContaining({ phase: 'locked', family: 'typescript' }),
          );
          expect(readFrameworkInferenceAmbiguities(caches)).toEqual([]);
        } else
          await expect(result).rejects.toThrow(
            'Source typecheck config declares project references',
          );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('keeps an Astro consumer under Astro semantics when it imports a custom Vue input', async () => {
    const fixture = await createFixture({
      'packages/astro/src/Page.astro':
        "---\nimport App from '../../vue/src/App.md';\n---\n<App />",
      'packages/astro/src/index.ts': 'export const value = 1;',
      'packages/astro/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        include: ['src/**/*.astro', 'src/**/*.ts'],
      }),
      'packages/vue/src/App.md':
        '<script setup lang="ts">const value = 1;</script><template>Hello</template>',
      'packages/vue/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        vueCompilerOptions: { extensions: ['.md'] },
      }),
    });
    const caches = createProjectDependencyCaches();
    try {
      const graph = await prepareGeneratedTsconfigGraph(
        { ...fixture.config, scope: { ...fixture.config.scope, checkers: {} } },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps TypeScript semantics for a broad glob containing a Vue file that imports Astro', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;',
      'packages/app/src/App.vue':
        "<script setup lang='ts'>import Page from '../../page/src/Page.astro'; const value = Page;</script>",
      'packages/app/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        include: ['src/**/*'],
      }),
      'packages/page/src/Page.astro': '---\n---\n<div />',
      'packages/page/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noLib: true },
        include: ['src/**/*.astro'],
      }),
    });
    const caches = createProjectDependencyCaches();
    try {
      const graph = await prepareGeneratedTsconfigGraph(
        { ...fixture.config, scope: { ...fixture.config.scope, checkers: {} } },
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
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/app/package.json': '{"name":"@example/app","private":true}',
        'packages/core/package.json': '{"name":"@example/core","private":true}',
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
      });
      try {
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            ...fixture.config.scope,
            checkers: { [checker]: { include: ['packages/**/tsconfig.json'] } },
          },
        });
        const app = graph.governedSources
          .values()
          .flatMap((units) => units.values())
          .find(
            (project) =>
              project.configPath === fixture.path('packages/app/tsconfig.json'),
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('accepts external package aliases without inventing canonical owner conflicts', async () => {
    const fixture = await createFixture({
      'packages/a/src/index.ts':
        "import { value } from '@example/shared'; export const used = value;",
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...managedOutputCompilerOptions(),
          preserveSymlinks: true,
        },
        include: ['src/**/*'],
      }),
      'packages/one/tsconfig.json': json({
        files: [],
        references: [{ path: '../shared/tsconfig.one.json' }],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [{ path: '../shared/tsconfig.two.json' }],
      }),
      'packages/shared/package.json': json({
        name: '@example/shared',
        exports: './src/value.ts',
      }),
      'packages/shared/src/value.ts': 'export const value = 1;',
      'packages/shared/tsconfig.one.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*'],
      }),
      'packages/shared/tsconfig.two.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*'],
      }),
    });
    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/a',
        'packages/shared',
        '@example/shared',
      );
      await expect(
        resolveGeneratedGraphCheckers({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).resolves.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'tsc' })]),
      );
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/a/src/index.ts':
          "import { value } from '../../b/src/value'; export const used = value;",
        'packages/a/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
        }),
        'packages/b/src/value.ts': 'export const value = 1;',
        [`packages/b/src/App.${family}`]: component,
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts', `src/**/*.${family}`],
        }),
      });
      const analysis = createSpiedImportAnalysis();
      const config = {
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      };
      try {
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['svelte', 'astro'] as const)(
    'preserves %s scheduling for a native missing implementation prerequisite',
    async (family) => {
      const fixture = await createFixture({
        'packages/a/src/index.ts':
          "import { value } from '../../b/src/value'; export const used = value;",
        [`packages/a/src/App.${family}`]:
          family === 'astro' ? '---\n---\n<div />' : '<div />',
        'packages/a/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts', `src/**/*.${family}`],
        }),
        'packages/b/src/value.ts': 'export const value = 1;',
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
        }),
      });
      try {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        });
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('keeps a declaration support companion out of Oxc ownership rescue', async () => {
    const fixture = await createFixture({
      'packages/a/src/index.ts':
        "import Component from '../../b/src/App.svelte'; export const used = Component;",
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...managedOutputCompilerOptions(),
          allowArbitraryExtensions: true,
        },
        include: ['src/**/*'],
      }),
      'packages/b/src/App.svelte': '<div />',
      'packages/b/src/App.d.svelte.ts':
        'declare const component: unknown; export default component;',
      'packages/b/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });
    const analysis = createSpiedImportAnalysis();
    try {
      await expect(
        prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          { importAnalysisContext: analysis.context },
        ),
      ).rejects.toThrow('has no provider with checker tsc');
      expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a leaf with files empty when an extended config supplies the effective include', async () => {
    const fixture = await createFixture({
      'packages/pkg/base.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        extends: './base.json',
        files: [],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(generatedConfigPath).toBeDefined();
      expect(
        parseProject(fixture.config, generatedConfigPath!).fileNames.map(
          normalizeAbsolutePath,
        ),
      ).toContain(
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/src/index.ts'),
        ),
      );
      expect(
        result.manifest.checkers.tsc?.sourceToDts['packages/pkg/tsconfig.json'],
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps an explicit JSON effective root in auto-checker semantic preparation', async () => {
    const fixture = await createFixture({
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
      'packages/pkg/src/data.json': '{"value":true}\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          resolveJsonModule: true,
        },
        files: ['src/data.json'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const configPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const jsonPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/src/data.json'),
      );

      expect(result.sourceToDts.get('tsc')?.get(configPath)).toBeDefined();
      expect(
        result.governedSources.get('tsc')?.get(configPath)?.ownedFileNames,
      ).toContain(jsonPath);
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves explicitly configured typeRoots in generated declarations', async () => {
    const fixture = await createFixture({
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(generatedConfigPath).toBeDefined();
      if (generatedConfigPath === undefined) return;

      expect(
        parseProject(fixture.config, generatedConfigPath).options.typeRoots,
      ).toEqual([
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/custom-types'),
        ),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves the nearest inherited typeRoots without merging the chain', async () => {
    const fixture = await createFixture({
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(generatedConfigPath).toBeDefined();
      if (generatedConfigPath === undefined) return;

      expect(
        parseProject(fixture.config, generatedConfigPath).options.typeRoots,
      ).toEqual([
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/base-b-types'),
        ),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps an explicitly empty typeRoots array disabled in generated declarations', async () => {
    const fixture = await createFixture({
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(generatedConfigPath).toBeDefined();
      if (generatedConfigPath === undefined) return;

      expect(
        parseProject(fixture.config, generatedConfigPath).options.typeRoots,
      ).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('orders standard @types roots before bare node_modules fallbacks', async () => {
    const fixture = await createFixture({
      'node_modules/@types/root/index.d.ts': 'export {};\n',
      'node_modules/root-package/index.d.ts': 'export {};\n',
      'packages/pkg/node_modules/@types/local/index.d.ts': 'export {};\n',
      'packages/pkg/node_modules/vite/client.d.ts': 'export {};\n',
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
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
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/node_modules/@types'),
        ),
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/node_modules'),
        ),
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'node_modules/@types'),
        ),
        normalizeAbsolutePath(path.join(fixture.rootDir, 'node_modules')),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not register a truly empty leaf as a generated project', async () => {
    const fixture = await createFixture({
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        private: true,
      }),
      'packages/pkg/tsconfig.json': json({
        files: [],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );

      expect(
        result.sourceToDts.get('tsc')?.has(sourceConfigPath) ?? false,
      ).toBe(false);
      expect(
        result.manifest.checkers.tsc?.sourceToDts['packages/pkg/tsconfig.json'],
      ).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([undefined, false, true])(
    'preserves TS extension imports in declarations when rewriting is enabled and allowImportingTsExtensions is %s',
    async (allowImportingTsExtensions) => {
      const fixture = await createFixture({
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          private: true,
        }),
        'packages/pkg/src/index.ts': "export { value } from './value.ts';\n",
        'packages/pkg/src/value.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            allowImportingTsExtensions,
            module: 'ESNext',
            moduleResolution: 'bundler',
            noEmit: true,
            rewriteRelativeImportExtensions: true,
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      });

      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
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
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-b',
            graph.checkerEntries.get('tsc')!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        expect(
          await readGeneratedIndexDeclaration(fixture.path('.limina/dts')),
        ).toContain("export { value } from './value.ts';");
      } finally {
        await fixture.cleanup();
      }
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

  it('omits an excluded overlap package from generated graph preparation', async () => {
    const fixture = await createFixture({
      'packages/app/package.json': json({
        name: '@example/app',
        private: true,
        scripts: {
          build: 'limina build tsconfig.lib.dts.json',
        },
      }),
      'packages/app/pnpm-workspace.yaml': 'packages: []\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.dts.json',
          },
        ],
      }),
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
    });

    try {
      (fixture.config.scope ??= {}).regions = {
        exclude: [
          {
            include: ['packages/app/**'],
            kind: 'workspace-package',
            reason: 'Nested app workspace is checked separately.',
          },
        ],
      };

      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(JSON.stringify(result.manifest)).not.toContain('packages/app');
      expect(JSON.stringify(result.manifest)).not.toContain('@example/app');
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses auto checkers when scope.checkers is omitted', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {},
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses tsgo for ordinary auto scopes while keeping Vue scopes on vue-tsc', async () => {
    const fixture = await createFixture({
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: { useTsgo: true } },
        },
      });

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects removed root limina metadata in an activated checker source config', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        limina: 'runtime',
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        'root-level limina metadata is not part of the Limina 0.2.0 tsconfig contract',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not reject removed metadata in an unactivated tsconfig', async () => {
    const fixture = await createFixture({
      'packages/active/src/index.ts': 'export const value = 1;\n',
      'packages/active/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/inactive/tsconfig.unused.json': json({
        limina: 'runtime',
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/active/tsconfig.json',
      ]);
      expect(JSON.stringify(result.manifest)).not.toContain(
        'tsconfig.unused.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts current liminaOptions and unrelated root extensions on activated configs', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        customTool: {
          enabled: true,
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        liminaOptions: {
          graphRules: ['runtime'],
          outputs: {
            outDir: './dist',
          },
        },
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/pkg/tsconfig.json',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not let explicit checker discovery select nested region tsconfigs', async () => {
    const fixture = await createFixture({
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
      'packages/a/fixture/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/a/src/index.ts': 'export const value = 1;\n',
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['**/tsconfig.json'],
            },
          },
        },
      });
      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/a/tsconfig.json',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not let auto checker discovery select nested region tsconfig files', async () => {
    const fixture = await createFixture({
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
      'packages/a/fixture/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/a/src/index.ts': 'export const value = 1;\n',
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {},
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('resolves region-scoped auto checkers directly for checker-help discovery', async () => {
    const fixture = await createFixture({
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
      'packages/a/fixture/tsconfig.json': json({
        include: ['src/**/*.ts'],
      }),
      'packages/a/src/index.ts': 'export const value = 1;\n',
      'packages/a/tsconfig.json': json({
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const checkers = await resolveGeneratedGraphCheckers({
        ...fixture.config,
        scope: {},
      });
      expect(checkers).toMatchObject([
        {
          include: ['packages/a/tsconfig.json'],
          name: 'tsc',
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports cross-region references with boundary details', async () => {
    const fixture = await createFixture({
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/a/fixture/tsconfig.lib.json': json({
        include: ['src/**/*.ts'],
      }),
      'packages/a/tsconfig.json': json({
        files: [],
        references: [{ path: './fixture/tsconfig.lib.json' }],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        /Referenced checker source config is outside activated workspace package regions:[\s\S]*boundary kind: workspace-root[\s\S]*packages\/a\/fixture/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports cross-region references with no matching boundary', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': json({
        name: '@example/a',
        private: true,
      }),
      'packages/a/tsconfig.json': json({
        files: [],
        references: [],
      }),
    });
    const outsideRoot = `${fixture.rootDir}-outside`;

    try {
      const outsideConfigPath = path.join(outsideRoot, 'tsconfig.lib.json');
      await writeText(
        path.join(outsideRoot, 'src/index.ts'),
        'export const outside = 1;\n',
      );
      await writeText(outsideConfigPath, json({ include: ['src/**/*.ts'] }));
      const referenceConfig = json({
        files: [],
        references: [
          {
            path: path.relative(
              path.join(fixture.rootDir, 'packages/a'),
              outsideConfigPath,
            ),
          },
        ],
      });
      await writeText(
        path.join(fixture.rootDir, 'packages/a/tsconfig.json'),
        referenceConfig,
      );
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        /Referenced checker source config is outside activated workspace package regions:[\s\S]*not owned by any current-run activated workspace package/u,
      );
    } finally {
      await rm(outsideRoot, { force: true, recursive: true });
      await fixture.cleanup();
    }
  });

  it('rejects generated graph imports across governance boundaries', async () => {
    const fixture = await createFixture({
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/a/fixture/src/index.ts': 'export const nested = 1;\n',
      'packages/a/src/index.ts':
        "import { nested } from '../fixture/src/index';\nexport const value = nested;\n",
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {},
        }),
      ).rejects.toThrow('Generated graph import crosses governance boundary');
    } finally {
      await fixture.cleanup();
    }
  });

  it('routes Vue auto scopes to vue-tsc', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*', 'src/**/*.vue'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const result = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/app/src/index.ts':
          declaration === undefined
            ? "import Component from '@example/custom'; export const value = Component;"
            : 'export const anchor = 1;',
        ...(declaration !== undefined && {
          'packages/app/src/ambient.d.ts': declaration,
        }),
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            preserveSymlinks: true,
            ...(mode === 'noResolve' && { noResolve: true }),
          },
          include: ['src/**/*'],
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
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
          ...(hasCustomProfile && {
            vueCompilerOptions: { extensions: ['.vue', '.md'] },
          }),
        }),
      });
      const analysis = createSpiedImportAnalysis();
      try {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/app',
          'packages/custom',
          '@example/custom',
        );
        const result = prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('selects Vue from configured custom extensions with or without matching files', async () => {
    const fixture = await createFixture({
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
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const result = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
        { importAnalysisContext: analysis.context },
      );
      const customConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/custom/tsconfig.json'),
      );
      const hintConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/hint/tsconfig.json'),
      );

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
      ).toEqual([
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/custom/src/App.md'),
        ),
      ]);
      expect(result.governedSources.get('vue-tsc')?.has(hintConfigPath)).toBe(
        true,
      );
      expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses the owning leaf package root for framework imports in auto scopes', async () => {
    const fixture = await createFixture(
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
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*', 'src/**/*.astro'],
        }),
      },
      { astroToolchain: false },
    );

    try {
      await linkAstroToolchain(path.join(fixture.rootDir, 'packages/app'));
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });

      expect(result.checkers).toMatchObject([
        {
          include: ['packages/app/tsconfig.json'],
          name: 'astro',
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    'promotes TypeScript auto consumers that import Vue auto scopes: ambiguous=%s',
    async (ambiguous) => {
      const fixture = await createFixture({
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: [
            'src/**/*.ts',
            ...(ambiguous ? ['src/**/*.astro', 'src/**/*.svelte'] : []),
          ],
        }),
        'packages/theme/src/Theme.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*', 'src/**/*.vue'],
        }),
      });

      const caches = createProjectDependencyCaches();
      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
        expect(result.manifest.checkers['vue-tsc']?.sourceToDts).toMatchObject({
          'packages/app/tsconfig.json':
            '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json',
          'packages/theme/tsconfig.json':
            '.limina/tsconfig/checkers/vue-tsc/projects/packages/theme/tsconfig.dts.json',
        });
        const appState = result.ownershipPlan.typeConfigs.get(
          normalizeAbsolutePath(
            path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
          ),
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
                  sourceConfigPath: fixture.path('packages/app/tsconfig.json'),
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
      } finally {
        await fixture.cleanup();
      }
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
        ...managedOutputCompilerOptions(),
        noLib: true,
      };
      const fixture = await createFixture({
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
      });

      try {
        const appConfig = 'packages/app/tsconfig.json';
        const declaration =
          '.limina/tsconfig/checkers/vue-tsc/projects/packages/app/tsconfig.dts.json';
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: { ...fixture.config.scope, checkers },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('preserves a selected leaf and its implicit reference when inherited inputs freeze to no roots', async () => {
    const fixture = await createFixture({
      'packages/app/tsconfig.json': json({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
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
    });
    try {
      const graph = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: { ...fixture.config.scope, checkers: { auto: {} } },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('promotes TypeScript auto consumers transitively through dependency chains', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { sharedValue } from '../../shared/src/index';\nexport const value = sharedValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/shared/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const sharedValue = themeValue;\n",
      'packages/shared/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/Theme.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*', 'src/**/*.vue'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });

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
          normalizeAbsolutePath(
            path.join(fixture.rootDir, projectPath, 'tsconfig.json'),
          ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps an explicit solution closure authoritative during dependency analysis', async () => {
    const fixture = await createFixture({
      'packages/svelte/src/Page.svelte': '<h1>Svelte</h1>\n',
      'packages/svelte/tsconfig.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
      'packages/domain/src/client.ts':
        "import '../../svelte/src/Page.svelte';\nexport const client = true;\n",
      'packages/domain/src/server.ts': 'export const server = true;\n',
      'packages/domain/tsconfig.client.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/client.ts'],
      }),
      'packages/domain/tsconfig.json': json({
        files: [],
        references: [
          { path: './tsconfig.client.json' },
          { path: './tsconfig.server.json' },
        ],
      }),
      'packages/domain/tsconfig.server.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/server.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            'svelte-check': {
              include: ['packages/domain/tsconfig.json'],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('locks an explicit owner through nested default solutions to a named terminal config', async () => {
    const fixture = await createFixture({
      'packages/app/tsconfig.json': json({
        files: [],
        references: [{ path: '../lib/tsconfig.json' }],
      }),
      'packages/lib/src/page.astro': '<h1>Astro</h1>\n',
      'packages/lib/tsconfig.json': json({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/lib/tsconfig.lib.json': json({
        include: ['src/**/*', 'src/**/*.astro'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const result = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              astro: {
                include: ['packages/app/tsconfig.json'],
              },
            },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps the Native owner when importing two framework families', async () => {
    const fixture = await createFixture({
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
      'packages/consumer/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noResolve: true },
        include: ['src/**/*.ts'],
      }),
      'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/svelte/tsconfig.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });

    try {
      await expect(
        resolveGeneratedGraphCheckers({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'tsc',
            include: ['packages/consumer/tsconfig.json'],
          }),
        ]),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps the Native owner in reverse framework import order', async () => {
    const fixture = await createFixture({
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
      'packages/consumer/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noResolve: true },
        include: ['src/**/*.ts'],
      }),
      'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/svelte/tsconfig.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      await expect(
        resolveGeneratedGraphCheckers(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          { importAnalysisContext: analysis.context },
        ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('projects nested shared solutions into independent checker roots and retains empty containers', async () => {
    const fixture = await createFixture({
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
    });
    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: { checkers: { auto: {} } },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('retains an entirely empty selected solution without a checker owner or build entry', async () => {
    const fixture = await createFixture({
      'packages/empty/tsconfig.json': json({ include: [], references: [] }),
    });
    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('isolates framework ownership across overlapping solutions with a shared source', async () => {
    const fixture = await createFixture({
      'packages/a/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/a/tsconfig.lib.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
      'packages/b/src/index.ts': 'export const value = true;\n',
      'packages/b/tsconfig.lib.json': json({ include: ['src/**/*.ts'] }),
      'packages/s1/tsconfig.json': json({
        files: [],
        references: [
          { path: '../a/tsconfig.lib.json' },
          { path: '../shared/tsconfig.lib.json' },
        ],
      }),
      'packages/s2/tsconfig.json': json({
        files: [],
        references: [
          { path: '../shared/tsconfig.lib.json' },
          { path: '../b/tsconfig.lib.json' },
        ],
      }),
      'packages/shared/src/index.ts': 'export const shared = true;\n',
      'packages/shared/tsconfig.lib.json': json({
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses one vue-tsc owner across a Vue declaration component', async () => {
    const fixture = await createFixture({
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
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
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/provider/tsconfig.json'),
        ),
      );
      const vueState = result.ownershipPlan.typeConfigs.get(
        normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/vue/tsconfig.json'),
        ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a resolved framework source relation despite an ambient module declaration', async () => {
    const fixture = await createFixture({
      'packages/consumer/src/framework.d.ts': `declare module '*.svelte' { const component: unknown; export default component; }
`,
      'packages/consumer/src/index.ts':
        "import Component from '../../svelte/src/App.svelte';\nexport const value = Component;\n",
      'packages/consumer/tsconfig.json': json({ include: ['src/**/*'] }),
      'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/svelte/tsconfig.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const checkers = await resolveGeneratedGraphCheckers(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('respects a physical declaration support input as a framework domain boundary', async () => {
    const fixture = await createFixture({
      'packages/consumer/src/index.ts':
        "import Component from '../../svelte/src/App.svelte';\nexport const value = Component;\n",
      'packages/consumer/tsconfig.json': json({
        compilerOptions: {
          ...managedOutputCompilerOptions(),
          allowArbitraryExtensions: true,
        },
        include: ['src/**/*.ts'],
      }),
      'packages/svelte/src/App.d.svelte.ts': `declare const component: unknown;
export default component;
`,
      'packages/svelte/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/svelte/tsconfig.json': json({
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      await expect(
        prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          { importAnalysisContext: analysis.context },
        ),
      ).rejects.toThrow('has no provider with checker tsc');
      expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/consumer/src/index.ts': `import '../../provider/src/Component.${extension}';\nexport const value = true;\n`,
        'packages/consumer/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
        [`packages/provider/src/Component.${extension}`]:
          '<h1>Framework</h1>\n',
        'packages/provider/tsconfig.json': json({ include: ['src/**/*'] }),
      });

      try {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              [checker]: {
                include: ['packages/consumer/tsconfig.json'],
              },
            },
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
        'packages/consumer/src/index.ts': `import '../../provider/src/Component.${extension}';\nexport const value = true;\n`,
        'packages/consumer/tsconfig.json': json({
          include: ['src/**/*.ts'],
        }),
        [`packages/provider/src/Component.${extension}`]:
          '<h1>Framework</h1>\n',
        'packages/provider/tsconfig.json': json({ include: ['src/**/*'] }),
      });

      try {
        const checkers = await resolveGeneratedGraphCheckers({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              [checker]: {
                include: ['packages/consumer/tsconfig.json'],
              },
            },
          },
        });
        expect(checkers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              include: ['packages/consumer/tsconfig.json'],
              name: checker,
            }),
          ]),
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('reports unknown qualification for a framework file excluded from its nearby config', async () => {
    const fixture = await createFixture({
      'packages/consumer/src/index.ts':
        "import '../../svelte/misc/Test.svelte';\nexport const value = true;\n",
      'packages/consumer/tsconfig.json': json({ include: ['src/**/*.ts'] }),
      'packages/svelte/misc/Test.svelte': '<h1>Excluded</h1>\n',
      'packages/svelte/src/App.svelte': '<h1>Included</h1>\n',
      'packages/svelte/tsconfig.json': json({
        exclude: ['misc/**/*'],
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });

    try {
      await expect(
        resolveGeneratedGraphCheckers({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toThrow(
        /Pending supplemental target qualification unavailable:.*\(uncovered\)/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a physical framework target with multiple actual memberships', async () => {
    const fixture = await createFixture({
      'packages/consumer/src/index.ts':
        "import '../../shared/src/App.svelte';\nexport const value = true;\n",
      'packages/consumer/tsconfig.json': json({ include: ['src/**/*.ts'] }),
      'packages/one/tsconfig.json': json({
        files: [],
        references: [{ path: '../shared/tsconfig.one.json' }],
      }),
      'packages/shared/src/App.svelte': '<h1>Shared</h1>\n',
      'packages/shared/tsconfig.one.json': json({
        include: ['src/**/*.svelte'],
      }),
      'packages/shared/tsconfig.two.json': json({
        include: ['src/**/*.svelte'],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [{ path: '../shared/tsconfig.two.json' }],
      }),
    });

    try {
      await expect(
        resolveGeneratedGraphCheckers({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toThrow(
        'Pending framework target has ambiguous effective membership',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps TypeScript-only auto scopes under tsc', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { sharedValue } from '../../shared/src/index';\nexport const value = sharedValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/shared/src/index.ts': 'export const sharedValue = 1;\n',
      'packages/shared/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const result = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a query specifier out of Oxc ownership discovery without calling it a resource', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import './theme.css?inline';\nexport const value = true;\n",
      'packages/app/src/theme.css': ':root { color: red; }\n',
      'packages/app/tsconfig.json': json({ include: ['src/**/*.ts'] }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      await expect(
        resolveGeneratedGraphCheckers(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          { importAnalysisContext: analysis.context },
        ),
      ).resolves.toMatchObject([
        { include: ['packages/app/tsconfig.json'], name: 'tsc' },
      ]);
      expect(analysis.resolveSupplementalImport).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { ambient: true, specifier: '../../b/src/foo.ts?raw' },
    { ambient: false, specifier: '../../b/src/foo.ts?unknown' },
    { ambient: false, specifier: '../../b/src/foo.ts#fragment' },
  ])(
    'accepts only the checker result for $specifier (ambient=$ambient) and never recovers foo.ts',
    async ({ ambient, specifier }) => {
      const fixture = await createFixture({
        'packages/a/src/index.ts': `import raw from '${specifier}';\nexport const value = raw;\n`,
        ...(ambient && {
          'packages/a/src/env.d.ts': `declare module '*?raw' { const value: string; export default value; }
`,
        }),
        'packages/a/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
        }),
        // The physical base file exists and is governed by another project.
        'packages/b/src/foo.ts': 'export const value = 1;\n',
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts'],
        }),
      });
      const analysis = createSpiedImportAnalysis();
      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
        'packages/consumer/src/index.ts': `import Widget from '../../provider/src/Widget.${extension}${suffix}';\nexport const value = Widget;\n`,
        'packages/consumer/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts'],
        }),
        [`packages/provider/src/Widget.${extension}`]: '<div />',
        'packages/provider/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
        }),
      });
      const analysis = createSpiedImportAnalysis();
      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['../../b/src/theme.css', 'theme.css?raw', 'theme.css#fragment'])(
    'keeps a checker-proven compiler relation for %s regardless of runtime classification',
    async (specifier) => {
      const fixture = await createFixture({
        // TypeScript resolves every request to theme.css.ts. Runtime inspection
        // sees either a missing plain resource or unsupported query semantics.
        'packages/a/src/index.ts': `import { theme } from '${specifier}';\nexport const value = theme;\n`,
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            paths: { [specifier]: ['../b/src/theme.css.ts'] },
          },
          include: ['src/**/*.ts'],
        }),
        'packages/b/src/theme.css.ts': 'export const theme = "dark";\n',
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts'],
        }),
      });
      const analysis = createSpiedImportAnalysis();
      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('rejects an Oxc ordinary TypeScript target as framework ownership evidence', async () => {
    const fixture = await createFixture({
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
    });
    const base = createImportAnalysisContext();
    const ordinaryTarget = normalizeAbsolutePath(
      path.join(fixture.rootDir, 'packages/vue/src/ordinary.ts'),
    );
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

    try {
      await expect(
        resolveGeneratedGraphCheckers(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          {
            importAnalysisContext: {
              ...base,
              resolveSupplementalImport: resolveOxcImport,
            },
          },
        ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('classifies solution-style auto scopes from referenced leaves', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/app/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*', 'src/**/*.vue'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('classifies an empty include solution from its checker-resolved file set', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        include: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/app/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });

      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/app/tsconfig.lib.json',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports missing and unsupported solution membership targets', async () => {
    const leaf = json({
      compilerOptions: { noLib: true, types: [] },
      files: ['src/index.ts'],
    });
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          { path: './tsconfig.lib.json' },
          { path: './missing' },
          { path: './project.json' },
          { path: './tsconfig.build.json' },
        ],
      }),
      'packages/app/tsconfig.lib.json': leaf,
      'packages/app/project.json': leaf,
      'packages/app/tsconfig.build.json': leaf,
    });
    const expectedIssues = [
      'packages/app/missing/tsconfig.json',
      'packages/app/project.json',
      'packages/app/tsconfig.build.json',
    ].map((target) =>
      expect.objectContaining({
        code: 'LIMINA_GRAPH_PREPARE_FAILED',
        filePath: 'packages/app/tsconfig.json',
        title: expect.stringContaining(target),
      }),
    );

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toMatchObject({
        issues: expect.arrayContaining(expectedIssues),
      });
      expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a named TypeScript solution reached through a default entry', async () => {
    const fixture = await createFixture({
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.solution.json',
          },
        ],
      }),
      'packages/app/tsconfig.solution.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toThrow('Source typecheck config declares project references');
    } finally {
      await fixture.cleanup();
    }
  });

  it('deduplicates source project-reference problems when a leaf is reached both directly and via a solution', async () => {
    const fixture = await createFixture({
      'packages/app/tsconfig.json': json({
        files: [],
        references: [{ path: './leaf' }],
      }),
      'packages/app/leaf/src/index.ts': 'export const value = 1;\n',
      'packages/app/leaf/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          noLib: true,
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        references: [],
      }),
    });

    try {
      let caught: unknown;
      try {
        await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        });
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('respects auto checker exclude for discovered entries', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/playground/src/index.ts': 'export const value = 1;\n',
      'packages/playground/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            auto: { exclude: ['packages/playground/tsconfig.json'] },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not apply auto checker entry exclude to solution references', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.test.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            auto: { exclude: ['packages/pkg/tsconfig.test.json'] },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps auto scopes whose referenced leaves match entry exclude', async () => {
    const fixture = await createFixture({
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.test.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            auto: { exclude: ['packages/pkg/tsconfig.test.json'] },
          },
        },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not exclude test configs in auto mode by default', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.test.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {},
      });

      expect(result.manifest.checkers.tsc?.roots).toEqual([
        'packages/pkg/tsconfig.lib.json',
        'packages/pkg/tsconfig.test.json',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['astro', 'svelte'] as const)(
    'assigns pure .%s auto scopes to one framework owner',
    async (family) => {
      const fixture = await createFixture({
        [`packages/app/src/App.${family}`]:
          '<script lang="ts">const value = 1;</script>\n',
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: [`src/**/*.${family}`],
        }),
      });
      const analysis = createSpiedImportAnalysis();

      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
          { importAnalysisContext: analysis.context },
        );
        const sourceConfigPath = normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
        );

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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('retains inherited Astro-file coverage under Native ownership', async () => {
    const fixture = await createFixture({
      'packages/app/base.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.astro'],
      }),
      'packages/app/src/App.astro':
        '<script lang="ts">const value = 1;</script>\n',
      'packages/app/tsconfig.json': json({
        extends: './base.json',
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses Native ownership when Astro hints exist only in an inherited config', async () => {
    const fixture = await createFixture({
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });

      expect(result.checkers).toMatchObject([
        {
          include: ['packages/app/tsconfig.json'],
          name: 'tsc',
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports a missing generated extends during resolved config discovery', async () => {
    const fixture = await createFixture({
      'packages/app/tsconfig.json': json({
        extends: './.astro/tsconfigs/strict.json',
      }),
    });

    try {
      let thrown: unknown;
      try {
        await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        });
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('routes mixed TypeScript and Svelte roots through svelte-check only', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/src/App.svelte':
        '<script lang="ts">const value = 1;</script>\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
      );

      expect(
        result.governedSources.get('svelte-check')?.get(sourceConfigPath),
      ).toMatchObject({
        buildProjection: { kind: 'framework-checker' },
        frameworkCapabilities: [{ family: 'svelte', sourceConfigPath }],
        primaryCheckerName: 'svelte-check',
      });
      expect(result.sourceToDts.get('svelte-check')?.size ?? 0).toBe(0);
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        ...sourceFiles,
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*'],
        }),
      });

      try {
        const graph = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        });
        expect(
          graph.ownershipPlan.typeConfigs.get(
            fixture.path('packages/app/tsconfig.json'),
          ),
        ).toMatchObject({
          finalOwner: 'tsc',
          frozenSemanticAuthority: { family: 'typescript' },
        });
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['astro', 'svelte'] as const)(
    'indexes pure .%s source ownership independently from declaration artifacts',
    async (family) => {
      const sourcePath = `packages/app/src/App.${family}`;
      const fixture = await createFixture({
        [sourcePath]: '<script lang="ts">const value = 1;</script>\n',
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: [`src/**/*.${family}`],
        }),
      });

      try {
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        });
        const sourceConfigPath = normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
        );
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
        expect(unit?.ownedFileNames).toEqual([
          normalizeAbsolutePath(path.join(fixture.rootDir, sourcePath)),
        ]);
        expect(
          result.sourceToDts.get(checkerName)?.has(sourceConfigPath) ?? false,
        ).toBe(false);
        expect(
          result.sourceToBuild.get(checkerName)?.has(sourceConfigPath) ?? false,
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
        [`packages/app/src/App.${family}`]: '<h1>Framework</h1>\n',
        [`packages/app/src/native.${nativeExtension}`]:
          nativeExtension === 'vue'
            ? '<script setup lang="ts">const value = 1;</script>\n'
            : 'export const value = 1;\n',
        'packages/app/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*'],
        }),
      });
      fixture.config.scope = {
        checkers: {
          [checkerName]: {
            include: ['packages/**/tsconfig.json'],
          },
        },
      };

      try {
        const result = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(result.manifest.ownership.configs).toEqual([
          expect.objectContaining({
            config: 'packages/app/tsconfig.json',
            owner: checkerName,
          }),
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('reports combined Astro and Svelte roots without a semantic conflict', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.astro': '<h1>Astro</h1>\n',
      'packages/app/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*'],
      }),
    });

    try {
      const graph = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      expect(
        graph.ownershipPlan.typeConfigs.get(
          fixture.path('packages/app/tsconfig.json'),
        ),
      ).toMatchObject({
        finalOwner: 'tsc',
        semanticAuthority: { family: 'typescript' },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed when a framework source config declares application outputs', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.astro': '<h1>Astro</h1>\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.astro'],
        liminaOptions: { outputs: {} },
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toThrow('Limina only projects TypeScript declaration builds');
    } finally {
      await fixture.cleanup();
    }
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('records all cross-config imports from an Astro owner as scheduling edges', async () => {
    const fixture = await createFixture({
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
      'packages/a/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.astro'],
      }),
      'packages/b/src/index.ts': 'export const value = 1;\n',
      'packages/b/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
      'packages/c/src/index.ts': 'export const scheduled = 1;\n',
      'packages/c/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
      'packages/d/src/Widget.astro': '<h2>Widget</h2>\n',
      'packages/d/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.astro'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/a/tsconfig.json'),
      );
      const bConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/b/tsconfig.json'),
      );
      const cConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/c/tsconfig.json'),
      );
      const dConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/d/tsconfig.json'),
      );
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
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  // These text-only and boolean-export projects omit default libraries: their
  // contract is framework routing, while repeated library discovery pushed one
  // combined explicit/automatic case past 120s on Windows CI.
  function createAstroRoutingFixture() {
    const compilerOptions = { ...managedOutputCompilerOptions(), noLib: true };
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
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            auto: {},
            astro: { include: ['packages/a/tsconfig.json'] },
          },
        },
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
  }, 120_000);

  it('infers Astro config authority without ambiguity while routing Astro, Svelte, Vue, and TypeScript targets through their owning policies', async () => {
    const fixture = await createAstroRoutingFixture();

    try {
      const caches = createProjectDependencyCaches();
      const automatic = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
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
  }, 120_000);

  it('deduplicates one Astro execution failure without reporting a governance violation', async () => {
    const fixture = await createFixture(
      {
        'packages/app/src/App.astro': "---\nimport './target.ts';\n---\n",
        'packages/app/src/Page.astro': "---\nimport './target.ts';\n---\n",
        'packages/app/src/target.ts': 'export {};\n',
        'packages/app/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*', 'src/**/*.astro'],
        }),
      },
      { astroToolchain: false },
    );
    const importAnalysis = createImportAnalysisContext();

    try {
      let thrown: unknown;
      try {
        await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('records Svelte imports of TypeScript providers and schedules component imports without treating resources or virtual modules as projects', async () => {
    const fixture = await createFixture({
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
      'packages/a/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
      'packages/b/src/Widget.svelte': [
        '<script lang="ts">',
        "import { value } from '../../c/src/index.ts';",
        'void value;',
        '</script>',
        '<h1>Widget</h1>',
        '',
      ].join('\n'),
      'packages/b/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
      'packages/c/src/index.ts': 'export const value = 1;\n',
      'packages/c/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      const aConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/a/tsconfig.json'),
      );
      const bConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/b/tsconfig.json'),
      );
      const cConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/c/tsconfig.json'),
      );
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed for unresolved local and generated-alias Svelte imports', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.svelte': [
        '<script>',
        "import './missing.ts';",
        "import '$lib/missing';",
        '</script>',
        '',
      ].join('\n'),
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        }),
      ).rejects.toThrow(
        /Unable to resolve framework source import:[\s\S]*\.\/missing\.ts[\s\S]*\$lib\/missing/u,
      );
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture(
        {
          'packages/healthy/src/index.ts': 'import "./value"; export {};\n',
          'packages/healthy/src/value.ts': 'export const value = 1;\n',
          'packages/healthy/tsconfig.json': json({
            compilerOptions: managedOutputCompilerOptions(),
            include: ['src/**/*'],
          }),
          'packages/app/src/App.svelte': file,
          'packages/app/tsconfig.json': json({
            compilerOptions: managedOutputCompilerOptions(),
            include: ['src/**/*', 'src/**/*.svelte'],
          }),
        },
        { svelteCompiler, svelteTransform },
      );

      try {
        let thrown: unknown;
        try {
          await prepareGeneratedTsconfigGraph({
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          });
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
        'packages/a/src/index.ts':
          "import { model } from '../../b/src/model'; import Button from '../../c/src/Button.vue'; export const result = { model, Button };",
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            noResolve,
            allowJs,
          },
          include: ['src/**/*.ts'],
        }),
        'packages/b/src/model.ts': 'export const model = 1;',
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          include: ['src/**/*.ts'],
        }),
        'packages/c/src/Button.vue': `<script setup lang="${script}">const label = "hello";</script><template>{{ label }}</template>`,
        'packages/c/tsconfig.json': json({
          compilerOptions: { ...managedOutputCompilerOptions(), allowJs: true },
          include: ['src/**/*', 'src/**/*.vue'],
        }),
      });
      const caches = createProjectDependencyCaches();
      const imports = createSpiedImportAnalysis();
      try {
        const preparation = prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: { auto: {} },
            },
          },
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
        const locked = result.dependencyAnalysis!.supplementalAssessments![0]!;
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('keeps a Native Svelte importer under its configured semantics without admitting a physical target as an edge', async () => {
    const fixture = await createFixture({
      'packages/a/src/index.ts':
        "import '../../b/src/App.svelte';\nexport const value = 1;\n",
      'packages/a/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), noResolve: true },
        include: ['src/**/*.ts'],
      }),
      'packages/b/src/App.svelte': '<h1>Svelte</h1>\n',
      'packages/b/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*', 'src/**/*.svelte'],
      }),
    });
    const analysis = createSpiedImportAnalysis();

    try {
      const result = await prepareGeneratedTsconfigGraph(
        {
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: { auto: {} },
          },
        },
        { importAnalysisContext: analysis.context },
      );
      expect(result.checkers).toMatchObject([
        { include: ['packages/b/tsconfig.json'], name: 'svelte-check' },
        { include: ['packages/a/tsconfig.json'], name: 'tsc' },
      ]);
      expect(result.dependencyEdges).toEqual([]);
      expect(analysis.resolveSupplementalImport).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it('writes a manifest and generated declaration leaf for source configs', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        liminaOptions: {
          graphRules: ['runtime'],
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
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
      expect(generatedConfig.extends).toEqual([expectedSourceConfigReference]);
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
        graphRules: ['runtime'],
      });
      expect(generatedConfig.liminaOptions.sourceConfig).toContain(
        'packages/pkg/tsconfig.lib.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps the direct outDir and overrides declarationDir in generated declaration projects', async () => {
    const fixture = await createFixture({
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
          declarationDir: './leaf-declarations',
          outDir: './leaf-output',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.lib.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(generatedConfigPath).toBeDefined();
      const parsed = parseProject(fixture.config, generatedConfigPath!);
      const generatedRoot = normalizeAbsolutePath(
        path.join(
          fixture.rootDir,
          '.limina/dts/checkers/tsc/packages/pkg/tsconfig.lib.json',
        ),
      );

      expect(parsed.options.outDir).toBe(
        fixture.path('packages/pkg/leaf-output'),
      );
      expect(parsed.options.declarationDir).toBe(generatedRoot);
    } finally {
      await fixture.cleanup();
    }
  });

  it('emits the managed declaration root for a leaf direct declarationDir', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          declarationDir: './legacy-declarations',
          outDir: './legacy-output',
          ...managedOutputCompilerOptions(),
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
      );
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(sourceConfigPath);
      expect(generatedConfigPath).toBeDefined();

      const parsed = parseProject(fixture.config, generatedConfigPath!);
      const generatedRoot = normalizeAbsolutePath(
        path.join(
          fixture.rootDir,
          '.limina/dts/checkers/tsc/packages/pkg/tsconfig.json',
        ),
      );
      expect(parsed.options.outDir).toBe(
        fixture.path('packages/pkg/legacy-output'),
      );
      expect(parsed.options.declarationDir).toBe(generatedRoot);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps the source expansion of inherited outDir while replacing declarationDir', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.base.json': json({
        compilerOptions: {
          declarationDir: './legacy-declarations',
          outDir: '${configDir}/legacy-output',
        },
      }),
      'packages/pkg/tsconfig.json': json({
        extends: './tsconfig.base.json',
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(
          normalizeAbsolutePath(
            path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
          ),
        );
      expect(generatedConfigPath).toBeDefined();
      const parsed = parseProject(fixture.config, generatedConfigPath!);
      expect(parsed.options.outDir).toBe(
        fixture.path('packages/pkg/legacy-output'),
      );
      expect(parsed.options.declarationDir).toBe(
        fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('emits the managed declaration root for multi-level inherited declarationDir', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.base.json': json({
        compilerOptions: { declarationDir: './legacy-declarations' },
      }),
      'packages/pkg/tsconfig.mid.json': json({
        extends: './tsconfig.base.json',
      }),
      'packages/pkg/tsconfig.json': json({
        extends: './tsconfig.mid.json',
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(
          normalizeAbsolutePath(
            path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
          ),
        );
      expect(generatedConfigPath).toBeDefined();
      const parsed = parseProject(fixture.config, generatedConfigPath!);
      expect(parsed.options.outDir).toBeUndefined();
      expect(parsed.options.declarationDir).toBe(
        fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('writes managed declarations when source configs inherit declarationDir', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.base.json': json({
        compilerOptions: { declarationDir: './legacy-declarations' },
      }),
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        extends: './tsconfig.base.json',
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          outDir: './legacy-output',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const generatedConfigPath = result.sourceToDts
        .get('tsc')
        ?.get(
          normalizeAbsolutePath(
            path.join(fixture.rootDir, 'packages/pkg/tsconfig.lib.json'),
          ),
        );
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('generates per-package Knip tsconfig entries from static package build scripts', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: {
            outputs: {},
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      { source: { knip: true } },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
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
      ]);
      expect(result.manifest.knip.packages).toEqual([
        {
          configPath: generatedPath,
          packageDirectory: 'packages/pkg',
          packageJsonPath: 'packages/pkg/package.json',
          packageName: '@example/pkg',
          references: [
            '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts watch flags in static package build scripts', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            'build:watch': 'limina build tsconfig.json --preset tsc -w',
          },
          type: 'module',
        }),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: {
            outputs: {},
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      { source: { knip: { workspaces: {} } } },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.knip.diagnostics).toEqual([]);
      expect(result.manifest.knip.packages).toEqual([
        expect.objectContaining({
          references: [
            '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
          ],
          scripts: [
            {
              checker: 'tsc',
              command: 'limina build tsconfig.json --preset tsc -w',
              configPath: 'packages/pkg/tsconfig.json',
              mode: 'managed',
              name: 'build:watch',
            },
          ],
        }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores global checker build package scripts without Knip config sources', async () => {
    const fixture = await createFixture({
      'package.json': json({
        name: '@example/root',
        private: true,
        workspaces: ['packages/*'],
      }),
      'packages/pkg/package.json': json({
        name: '@example/pkg',
        scripts: {
          typecheck: 'limina checker build',
        },
        type: 'module',
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.knip.packages).toEqual([]);
      expect(result.manifest.knip.diagnostics).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { name: 'omitted', source: undefined },
    { name: 'false', source: { knip: false } },
  ])('does not prepare Knip metadata when $name', async ({ source }) => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: { outputs: {} },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      source === undefined ? {} : { source },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('removes previously owned Knip files after disabling the feature', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': json({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
        'packages/pkg/tsconfig.lib.json': json({
          liminaOptions: { outputs: {} },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      },
      { source: { knip: true } },
    );
    const generatedPath = path.join(
      fixture.rootDir,
      '.limina/knip/packages/pkg/tsconfig.knip.json',
    );

    try {
      await prepareGeneratedTsconfigGraph(fixture.config);
      expect(existsSync(generatedPath)).toBe(true);

      fixture.config.source = { knip: false };
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(result.manifest.knip).toEqual({
        diagnostics: [],
        packages: [],
      });
      expect(existsSync(generatedPath)).toBe(false);
      expect(result.manifest.ownedArtifacts).not.toContain(
        '.limina/knip/packages/pkg/tsconfig.knip.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('records diagnostics for dynamic package build scripts without generating Knip configs', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            build: 'limina build $CONFIG',
          },
          type: 'module',
        }),
      },
      { source: { knip: true } },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('records diagnostics for unsupported package build scripts without generating Knip configs', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/pkg/package.json': json({
          name: '@example/pkg',
          scripts: {
            build: 'pnpm run limina build tsconfig.json',
            'build:checker': 'limina build tsconfig.json --checker tsgo',
          },
          type: 'module',
        }),
      },
      { source: { knip: true } },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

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
          reason:
            'Limina build script analysis only supports --raw, --preset, -w/--watch, plus one literal config argument.',
          scriptName: 'build:checker',
        }),
      ]);
      expect(result.manifest.knip.diagnostics[0]?.reason).toContain(
        'direct limina build',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('records diagnostics for raw package build scripts that leave the package owner', async () => {
    const fixture = await createFixture(
      {
        'package.json': json({
          name: '@example/root',
          private: true,
          workspaces: ['packages/*'],
        }),
        'packages/app/package.json': json({
          name: '@example/app',
          scripts: {
            build:
              'limina build ../internal/tsconfig.raw.json --raw --preset tsc',
          },
          type: 'module',
        }),
        'packages/internal/package.json': json({
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/tsconfig.raw.json': json({
          include: ['src/**/*.ts'],
        }),
      },
      { source: { knip: true } },
    );

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.knip.packages).toEqual([]);
      expect(result.manifest.knip.diagnostics[0]).toMatchObject({
        command:
          'limina build ../internal/tsconfig.raw.json --raw --preset tsc',
        packageJsonPath: 'packages/app/package.json',
        packageName: '@example/app',
        scriptName: 'build',
      });
      expect(result.manifest.knip.diagnostics[0]?.reason).toContain(
        'raw build configs from package scripts must resolve inside the owning package directory',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('generates explicit output project configs with inherited explicit source target', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.base.json': json({
        compilerOptions: {
          target: 'ES2022',
        },
      }),
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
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
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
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
      expect(result.manifest.checkers.tsc?.configToOutputBuild).toMatchObject({
        [sourcePath]: {
          kind: 'project',
          path: outputPath,
        },
      });
      const expectedDeclarationDirectory = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, 'packages/pkg/dist'),
        ),
      );
      const expectedOutputDirectory = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, 'packages/pkg/dist'),
        ),
      );
      const expectedRootDirectory = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, 'packages/pkg/src'),
        ),
      );
      const expectedBuildInfoPath = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(
            fixture.rootDir,
            '.limina/tsbuildinfo/build/packages/pkg/tsconfig.lib.json.tsbuildinfo',
          ),
        ),
      );
      expect(outputConfig.compilerOptions).toMatchObject({
        composite: true,
        declaration: true,
        declarationMap: false,
        declarationDir: expectedDeclarationDirectory,
        emitDeclarationOnly: false,
        incremental: true,
        noEmit: false,
        outDir: expectedOutputDirectory,
        rootDir: expectedRootDirectory,
        target: 'ES2022',
        tsBuildInfoFile: expectedBuildInfoPath,
      });
      expect(outputConfig.compilerOptions.declarationDir).toBe(
        outputConfig.compilerOptions.outDir,
      );
      const expectedSourceConfigReference = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, sourcePath),
        ),
      );
      expect(outputConfig.extends).toEqual([expectedSourceConfigReference]);
      const expectedRootFile = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, 'packages/pkg/src/index.ts'),
        ),
      );
      expect(outputConfig.files).toEqual([expectedRootFile]);
      expect(outputConfig.include).toEqual([]);
      expect(outputConfig.references).toEqual([]);
      const expectedLiminaSourceConfig = toPortablePath(
        path.relative(
          path.dirname(outputConfigPath),
          path.join(fixture.rootDir, sourcePath),
        ),
      );
      expect(outputConfig.liminaOptions.sourceConfig).toBe(
        expectedLiminaSourceConfig,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps generated project root files fixed to the generation snapshot', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await prepareGeneratedTsconfigGraph(fixture.config);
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects user-managed output build info files', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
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
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('liminaOptions.outputs.tsBuildInfoFile');
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        'outputs only supports target, rootDir, outDir, and declarationMap',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    'builds with inherited mapRoot and outputs.declarationMap=%s',
    async (declarationMap) => {
      const mapRoot = 'https://example.invalid/maps/';
      const fixture = await createFixture({
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.base.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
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
      });

      try {
        const source = fixture.path('packages/pkg/tsconfig.json');
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('exposes output declaration copy contexts without persisting them in the manifest', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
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
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.d.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/pkg/tsconfig.lib.json'),
      );
      const copyContexts = result.outputDeclarationCopies
        .get('tsc')
        ?.get(sourceConfigPath);

      expect(copyContexts).toHaveLength(1);
      expect(copyContexts?.[0]).toMatchObject({
        outDir: normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/dist'),
        ),
        rootDir: normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/pkg/src'),
        ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('generates flattened output solution configs for output-enabled leaves', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.test.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const solutionPath =
        '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json';
      const solutionConfig = JSON.parse(
        await readFile(path.join(fixture.rootDir, solutionPath), 'utf8'),
      ) as {
        references: { path: string }[];
      };

      expect(result.manifest.checkers.tsc?.configToOutputBuild).toMatchObject({
        'packages/pkg/tsconfig.json': {
          kind: 'solution',
          path: solutionPath,
        },
      });
      expect(solutionConfig.references).toEqual([
        {
          path: '../../../projects/packages/pkg/tsconfig.lib.output.json',
        },
        {
          path: '../../../projects/packages/pkg/tsconfig.test.output.json',
        },
      ]);
      expect(JSON.stringify(solutionConfig)).not.toContain('.dts.json');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects multiple output build owners for shared output source configs', async () => {
    const fixture = await createFixture({
      'packages/one/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      let thrown: unknown;

      try {
        await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsgo: {
                include: ['packages/one/tsconfig.json'],
              },
              tsc: {
                include: ['packages/two/tsconfig.json'],
              },
            },
          },
        });
      } catch (error) {
        thrown = error;
      }

      expect(String(thrown)).toContain('Checker ownership conflict');
      expect(String(thrown)).toContain('packages/shared/tsconfig.lib.json');
      expect(String(thrown)).toContain('checker: tsc');
      expect(String(thrown)).toContain('checker: tsgo');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects output build owner collisions independent of checker engine', async () => {
    const fixture = await createFixture({
      'packages/one/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/one/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/two/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects invalid output options and outputs on solution configs', async () => {
    const fixture = await createFixture({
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
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        'liminaOptions.outputs is only allowed on ordinary source leaf configs',
      );
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('liminaOptions.outputs.unexpected');
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('liminaOptions.outputs.declarationMap');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects output-enabled managed project references without dependency outputs', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { coreValue } from '../../core/src/index';\nexport const value = coreValue;\n",
      'packages/app/tsconfig.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/core/src/index.ts': 'export const coreValue = 1;\n',
      'packages/core/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/core/tsconfig.json',
                ],
              },
            },
          },
        }),
      ).rejects.toThrow(
        'Missing Limina output options for referenced source project',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('requires outputs on policy providers of an output-enabled consumer', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { coreValue } from '../../core/src/index';\nexport const value = coreValue;\n",
      'packages/app/tsconfig.json': json({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/core/src/index.d.ts':
        'export declare const coreValue: number;\n',
      'packages/core/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.d.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/core/tsconfig.json',
                ],
              },
            },
          },
        }),
      ).rejects.toThrow(
        'Missing Limina output options for referenced source project',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects checker include patterns that match non-entry tsconfig files', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/**/tsconfig*.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker include matched non-entry tsconfig files');
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores isolated non-standard tsconfig files that no entry references', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.build.json': json({
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.checkers.tsc?.sourceToDts).toEqual({
        'packages/pkg/tsconfig.json':
          '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('treats selected typecheck tsconfig.json files as declaration leaves', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('expands selected solution tsconfig references into generated declaration leaves', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.test.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
      'tsconfig.json': json({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['tsconfig.json'],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not apply checker entry exclude to solution references', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/vue/index.ts': 'export const vueValue = 1;\n',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './vue/tsconfig.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/vue/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
              exclude: ['packages/pkg/vue/tsconfig.json'],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects source tsconfig.json entries that still declare project references', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Source typecheck config declares project references');
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses Vue checker files when deciding whether a default config is a solution', async () => {
    const fixture = await createFixture({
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
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              'vue-tsc': {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Source typecheck config declares project references');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects overlapping checker entry configs', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves overlapping explicit sources and rejects different native checker engines', async () => {
    const fixture = await createFixture({
      'packages/one/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const shared = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/one/tsconfig.json',
                'packages/two/tsconfig.json',
              ],
            },
          },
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
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/one/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/two/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('packages/shared/tsconfig.lib.json');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects different-preset primary owners that share a solution-expanded leaf', async () => {
    const fixture = await createFixture({
      'packages/one/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/two/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/two/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/one/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a wildcard-only config under Native semantics when a Vue root is added', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue': '<template><div /></template>\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: { auto: {} },
        },
      });
      expect(result.manifest.ownership.configs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            config: 'packages/app/tsconfig.json',
            owner: 'tsc',
          }),
        ]),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects cross-preset capability overlap on one source config', async () => {
    const fixture = await createFixture({
      'packages/ts/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/vue/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/App.vue': '<template><div /></template>\n',
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/ts/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['packages/vue/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores VitePress fenced imports while retaining real generated references', async () => {
    const fixture = await createFixture({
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
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
        vueCompilerOptions: { vitePressExtensions: ['.md'] },
      }),
      'packages/shared/package.json': json({
        name: '@fixture/shared',
        private: true,
      }),
      'packages/shared/src/value.ts': 'export const value = true;\n',
      'packages/shared/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            'vue-tsc': { include: ['packages/app/tsconfig.json'] },
          },
        },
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
      expect(
        await readGeneratedReferences({
          checkerName: 'vue-tsc',
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).toEqual([
        {
          path: '../shared/tsconfig.dts.json',
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('retains denied Native relations between incompatible checker components', async () => {
    const projectConfig = (labels: string[]) =>
      json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          types: [],
        },
        include: ['src/**/*.ts'],
        liminaOptions: { graphRules: labels },
      });
    const imports = Array.from(
      { length: 8 },
      (_, index) =>
        `import type { Value as V${index} } from '../../theme/src/index';\nexport type T${index} = V${index};`,
    ).join('\n');
    const fixture = await createFixture({
      'packages/app/src/index.ts': imports,
      'packages/app/tsconfig.json': projectConfig([]),
      'packages/other/src/index.ts': imports,
      'packages/other/tsconfig.json': projectConfig([]),
      'packages/theme/src/index.ts': 'export interface Value { x: string }',
      'packages/theme/tsconfig.json': projectConfig([]),
    });
    const selectedConfig: ResolvedLiminaConfig = {
      ...fixture.config,
      scope: {
        regions: fixture.config.scope?.regions,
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
        rules: {
          separate: {
            deny: {
              refs: [
                {
                  path: 'packages/theme/tsconfig.json',
                  reason: 'separate component',
                },
              ],
            },
          },
        },
      },
    };
    try {
      await expect(
        resolveGeneratedGraphCheckers(selectedConfig),
      ).rejects.toThrow('Build checker ownership conflict');

      await writeText(
        fixture.path('packages/app/tsconfig.json'),
        projectConfig([' separate ', 'separate']),
      );
      await expect(
        resolveGeneratedGraphCheckers(selectedConfig),
      ).rejects.toThrow('Build checker ownership conflict');

      await writeText(
        fixture.path('packages/app/tsconfig.json'),
        projectConfig([]),
      );
      await expect(
        resolveGeneratedGraphCheckers(selectedConfig),
      ).rejects.toThrow('Build checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects different build checker identities in one import component', async () => {
    const fixture = await createFixture({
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
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const preparation = prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['packages/app-entry/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/theme-entry/tsconfig.json'],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects duplicate primary providers before provider selection', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme-ts/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../theme/tsconfig.lib.json',
          },
        ],
      }),
      'packages/theme-vue/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../theme/tsconfig.lib.json',
          },
        ],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/app/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/theme-ts/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['packages/theme-vue/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects an explicitly tsc-owned consumer of an untyped vue-tsc source', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/app/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['packages/theme/tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Build checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a provider reached through conflicting inherited checker paths', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme-one/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../theme/tsconfig.lib.json',
          },
        ],
      }),
      'packages/theme-two/tsconfig.json': json({
        files: [],
        references: [
          {
            path: '../theme/tsconfig.lib.json',
          },
        ],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      let thrown: unknown;

      try {
        await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: ['packages/app/tsconfig.json'],
              },
              tsgo: {
                include: ['packages/theme-one/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['packages/theme-two/tsconfig.json'],
              },
            },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not infer declaration references or provider edges from require.resolve imports', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "export const themePath = require.resolve('../../theme/src/theme');\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme/tsconfig.json'],
            },
          },
        },
      });

      expect(result.manifest.dependencyEdges).toEqual([]);
      expect(result.dependencyEdges).toEqual([]);
      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['ts', 'tsx'] as const)(
    'writes same-checker declaration references for static %s imports',
    async (extension) => {
      const fixture = await createFixture({
        [`packages/app/src/index.${extension}`]:
          "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: [`src/**/*.${extension}`],
        }),
        'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      });

      try {
        await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/theme/tsconfig.json',
                ],
              },
            },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('writes a policy reference for a uniquely covered TypeScript declaration', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/index';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/index.d.ts':
        'export declare const themeValue: number;\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.d.ts'],
      }),
    });

    try {
      await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])(
    'does not admit governed workspace source through node_modules with preserveSymlinks=%s',
    async (preserveSymlinks) => {
      const fixture = await createFixture({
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
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            preserveSymlinks,
          },
          include: ['src/**/*.ts'],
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
        'packages/provider/tsconfig.json': json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
          },
          include: ['src/**/*.ts'],
        }),
      });

      try {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/app',
          'packages/provider',
          '@example/provider',
        );
        const result = await prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/provider/tsconfig.json',
                ],
              },
            },
          },
        });
        const appConfigPath = normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
        );
        const facts = result.ownershipPlan.dependencyFacts.filter(
          (fact) => fact.consumerConfigPath === appConfigPath,
        );

        expect(
          facts.find(
            (fact) => fact.importRecord.specifier === '@example/provider',
          ),
        ).toMatchObject({
          physicalTargetProvenance: null,
          typeEvidenceKind: 'unobserved',
          referenceRequirement: null,
          nativeEvidence: { obligation: { existence: { state: 'absent' } } },
        });
        expect(result.dependencyEdges).toEqual([]);
        expect(
          facts.filter(
            (fact) => fact.importRecord.specifier === 'virtual-foreign',
          ),
        ).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('keeps same-checker managed output declarations as artifact boundaries', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
      });

      expect(result.manifest.dependencyEdges).toEqual([]);
      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps Vue managed output declarations as artifact boundaries', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue':
        '<script setup lang="ts">\nimport Button from \'@example/theme\';\nvoid Button;\n</script>\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.vue'],
      }),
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
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.vue'],
        liminaOptions: {
          outputs: {
            outDir: 'dist',
            rootDir: 'src',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/theme',
        '@example/theme',
      );

      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            'vue-tsc': {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
            },
          },
        },
      });

      expect(result.manifest.dependencyEdges).toEqual([]);
      await expect(
        readGeneratedReferences({
          checkerName: 'vue-tsc',
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not schedule output builds for existing managed declarations', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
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
      'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
      });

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps unowned declarations under outDir as declaration boundaries', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/src/other.ts': 'export const otherValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
      });

      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('references source-owned package declarations without requiring output emission', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.d.ts'],
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
      });

      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([{ path: '../provider/tsconfig.dts.json' }]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps ambiguous managed output declarations as declaration boundaries', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/src-a/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/src-b/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.a.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src-a/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src-a',
            outDir: 'dist',
          },
        },
      }),
      'packages/provider/tsconfig.b.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src-b/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src-b',
            outDir: 'dist',
          },
        },
      }),
      'packages/provider/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.a.json',
          },
          {
            path: './tsconfig.b.json',
          },
        ],
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
      });

      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps denied managed output declarations as artifact boundaries', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          graphRules: ['app'],
        },
      }),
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
      'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: [
                'packages/app/tsconfig.json',
                'packages/provider/tsconfig.json',
              ],
            },
          },
        },
        graph: {
          rules: {
            app: {
              deny: {
                refs: [
                  {
                    path: 'packages/provider/tsconfig.json',
                    reason: 'blocked',
                  },
                ],
              },
            },
          },
        },
      });

      expect(result.manifest.dependencyEdges).toEqual([]);
      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows cross-checker consumption of an existing managed declaration', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/provider/tsconfig.json'],
            },
          },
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
      await expect(
        readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a solution constraint that conflicts with an explicitly owned output leaf', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { providerValue } from '@example/provider';\nexport const value = providerValue;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
      }),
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
      'packages/provider/src/index.ts': 'export const providerValue = 1;\n',
      'packages/provider/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src/**/*.ts'],
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
      'tsconfig.json': json({
        files: [],
        references: [
          {
            path: './packages/provider/tsconfig.json',
          },
        ],
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/provider',
        '@example/provider',
      );

      await expect(
        prepareGeneratedTsconfigGraph({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/provider/tsconfig.json',
                ],
              },
              'vue-tsc': {
                include: ['tsconfig.json'],
              },
            },
          },
        }),
      ).rejects.toThrow('Checker ownership conflict');
    } finally {
      await fixture.cleanup();
    }
  });

  it('writes references for Vue source providers governed by vue-tsc', async () => {
    const fixture = await createFixture({
      'packages/app/src/App.vue':
        '<script setup lang="ts">\nimport Theme from \'../../theme/src/Theme.vue\';\nvoid Theme;\n</script>\n',
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
      'packages/theme/src/Theme.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            'vue-tsc': {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
            },
          },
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps physical and missing resource modules out of the Vue provider graph', async () => {
    const fixture = await createFixture({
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
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
      'packages/theme/src/Theme.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            'vue-tsc': {
              include: [
                'packages/app/tsconfig.json',
                'packages/theme/tsconfig.json',
              ],
            },
          },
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
      expect(
        await readGeneratedReferences({
          checkerName: 'vue-tsc',
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).toEqual([
        {
          path: '../theme/tsconfig.dts.json',
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('references the context of a cross-project hand-written arbitrary-extension declaration', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import className from '../../theme/src/button.css';\nexport const value = className;\n",
      'packages/app/tsconfig.json': json({
        compilerOptions: {
          allowArbitraryExtensions: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/button.css': '.button {}\n',
      'packages/theme/src/button.d.css.ts': `declare const className: string;
export default className;
`,
      'packages/theme/tsconfig.json': json({
        compilerOptions: {
          allowArbitraryExtensions: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);

      expect(result.manifest.dependencyEdges).toMatchObject([
        {
          kind: 'declaration-provider',
          toConfig: 'packages/theme/tsconfig.json',
        },
      ]);
      expect(
        await readGeneratedReferences({
          projectRelativePath: 'packages/app',
          rootDir: fixture.rootDir,
        }),
      ).toEqual([{ path: '../theme/tsconfig.dts.json' }]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['tsc', 'tsgo'] as const)(
    'keeps an explicit %s semantic miss final without calling Oxc',
    async (checkerName) => {
      const fixture = await createFixture({
        'packages/app/src/index.ts':
          "import Theme from '../../theme/src/Theme.vue';\nexport const value = Theme;\n",
        'packages/app/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/theme/src/Theme.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/theme/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.vue'],
        }),
      });
      const importAnalysis = createImportAnalysisContext();
      const resolveOxcImport = vi.fn(importAnalysis.resolveOxcImport);

      try {
        const result = await prepareGeneratedTsconfigGraph(
          {
            ...fixture.config,
            scope: {
              regions: fixture.config.scope?.regions,
              checkers: {
                [checkerName]: {
                  include: ['packages/app/tsconfig.json'],
                },
              },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([1, 2, 3, 4])(
    'uses manifest v%s as an ownership ledger while removing stale generated files',
    async (manifestVersion) => {
      const fixture = await createFixture({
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
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      });

      try {
        await prepareGeneratedTsconfigGraph(fixture.config);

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
      } finally {
        await fixture.cleanup();
      }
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
    const fixture = await createFixture({
      '.limina/manifest.json': manifest,
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': json({
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow();
    } finally {
      await fixture.cleanup();
    }
  });

  it('writes implicit references as generated declaration references', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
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
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/core/src/index.ts': 'export const coreValue = 1;\n',
      'packages/core/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/core/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await prepareGeneratedTsconfigGraph(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('deduplicates implicit references that static imports also prove', async () => {
    const fixture = await createFixture({
      'packages/pkg/node.ts': 'export const nodeValue = 1;\n',
      'packages/pkg/runtime.ts':
        "import { nodeValue } from './node';\nexport const runtimeValue = nodeValue;\n",
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.node.json',
          },
          {
            path: './tsconfig.runtime.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.node.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['node.ts'],
      }),
      'packages/pkg/tsconfig.runtime.json': json({
        liminaOptions: {
          implicitRefs: [
            {
              path: './tsconfig.node.json',
              reason: 'Also loaded dynamically by the runtime manifest.',
            },
          ],
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['runtime.ts'],
      }),
    });

    try {
      await prepareGeneratedTsconfigGraph(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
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
      expected:
        'implicitRefs path must point to an ordinary source tsconfig*.json file',
      files: {
        'packages/app/tsconfig.json': json({
          liminaOptions: {
            implicitRefs: [
              {
                path: '../core/tsconfig.lib.dts.json',
                reason: 'Loaded dynamically.',
              },
            ],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/core/tsconfig.lib.dts.json': json({
          files: [],
        }),
      },
      name: 'reserved target',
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
      const fixture = await createFixture({
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/core/src/index.ts': 'export const coreValue = 1;\n',
        ...caseValue.files,
      });

      try {
        const config =
          caseValue.name === 'unselected target'
            ? {
                ...fixture.config,
                scope: {
                  regions: fixture.config.scope?.regions,
                  checkers: {
                    auto: { exclude: ['external/tsconfig.json'] },
                    tsc: { include: ['packages/**/tsconfig.json'] },
                  },
                },
              }
            : fixture.config;
        await expect(prepareGeneratedTsconfigGraph(config)).rejects.toThrow(
          caseValue.expected,
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('rejects hand-maintained references in selected source configs', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/app/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        references: [
          {
            path: '../core/tsconfig.lib.json',
          },
        ],
      }),
      'packages/core/src/index.ts': 'export const coreValue = 1;\n',
      'packages/core/tsconfig.json': json({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/core/tsconfig.lib.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });

    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('Source typecheck config declares project references');
    } finally {
      await fixture.cleanup();
    }
  });
});

function parseGeneratedProject(configPath: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        );
      },
    },
  )!;
  expect(parsed.errors).toEqual([]);
  return parsed;
}

function generatedDeclaration(
  project: ts.ParsedCommandLine,
  source: string,
): string {
  const declarations = ts
    .getOutputFileNames(project, source, !ts.sys.useCaseSensitiveFileNames)
    .filter((file) => /\.d\.[cm]?ts$/.test(file));
  expect(declarations).toHaveLength(1);
  return normalizeAbsolutePath(declarations[0]!);
}

async function buildGeneratedProject(
  root: string,
  configPath: string,
  project: ts.ParsedCommandLine,
): Promise<string[]> {
  try {
    await execFileAsync(
      process.execPath,
      [
        requireFromTest.resolve('typescript/bin/tsc'),
        '-b',
        configPath,
        '--pretty',
        'false',
      ],
      { cwd: root },
    );
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    throw new Error(failure.stdout || failure.stderr || failure.message, {
      cause: error,
    });
  }
  const program = ts.createProgram({
    rootNames: project.fileNames,
    options: project.options,
    projectReferences: project.projectReferences,
  });
  expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
  return program
    .getSourceFiles()
    .map((file) => normalizeAbsolutePath(file.fileName));
}

function directGeneratedReferences(project: ts.ParsedCommandLine): string[] {
  return (project.projectReferences ?? [])
    .map(({ path }) => normalizeAbsolutePath(path))
    .sort(compareCodeUnits);
}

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
    30_000,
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
        types: [],
        jsx: 'preserve',
      };
      const files: Record<string, string> = {
        'packages/p/package.json': json({ name: '@repair/p', type: 'module' }),
        'packages/p/tsconfig.json': json({
          files: [],
          references: [
            { path: './tsconfig.a.json' },
            { path: './tsconfig.b.json' },
          ],
        }),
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
      const fixture = await createFixture(files);
      const fixturePath = createFixturePathResolver(fixture.rootDir);
      const checker = isVue ? 'vue-tsc' : 'tsc';
      fixture.config.scope!.checkers = {
        [checker]: { include: ['packages/**/tsconfig.json'] },
      };
      try {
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
        const generated = await prepareGeneratedTsconfigGraph(fixture.config);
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
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it.each(['path', 'types'])(
    'uses the Vue host for a declaration %s directive entry',
    async (kind) => {
      const fixture = await createFixture({
        'packages/a/package.json': json({
          name: '@directive/a',
          type: 'module',
        }),
        'packages/b/package.json': json({
          name: '@directive/b',
          type: 'module',
        }),
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
            typeRoots: ['./types'],
          },
          files: ['index.ts', 'App.vue'],
        }),
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: ['value.ts'],
        }),
        'packages/a/index.ts':
          kind === 'path'
            ? '/// <reference path="./types/env/index.d.ts" />\nexport {};'
            : '/// <reference types="env" />\nexport {};',
        'packages/a/App.vue':
          '<script setup lang="ts">const value = 1;</script><template>{{value}}</template>',
        'packages/a/types/env/index.d.ts':
          'export type { Value } from "../../../b/value";',
        'packages/b/value.ts': 'export type Value = number;',
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/**/tsconfig.json'] },
      };
      try {
        const generated = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(
          generated.dependencyEdges
            .filter(
              (edge) =>
                edge.fromConfigPath ===
                fixture.path('packages/a/tsconfig.json'),
            )
            .map((edge) => edge.toConfigPath),
        ).toEqual([fixture.path('packages/b/tsconfig.json')]);
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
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
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: [checker === 'tsc' ? 'index.ts' : 'App.vue'],
        }),
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: ['value.ts'],
        }),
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
        files['packages/bridge/tsconfig.json'] = json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: ['index.d.ts'],
        });
      const fixture = await createFixture(files);
      fixture.config.scope!.checkers = {
        [checker]: { include: ['packages/**/tsconfig.json'] },
      };
      try {
        await mkdir(fixture.path('node_modules/@closure'), { recursive: true });
        await symlink(
          fixture.path('packages/bridge'),
          fixture.path('node_modules/@closure/bridge'),
          'junction',
        );
        const generated = await prepareGeneratedTsconfigGraph(fixture.config);
        const edges = generated.dependencyEdges.filter(
          (edge) =>
            edge.fromConfigPath === fixture.path('packages/a/tsconfig.json'),
        );
        expect(edges.map((edge) => edge.toConfigPath)).toEqual(
          governed ? [fixture.path('packages/bridge/tsconfig.json')] : [],
        );
        expect(
          edges.every((edge) => edge.kind === 'declaration-provider'),
        ).toBe(true);
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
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
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          types: [],
        },
        include: ['src/**/*'],
      }),
      'packages/b/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          types: [],
        },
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
        files['packages/bridge/tsconfig.json'] = json({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            types: [],
          },
          files: ['index.d.ts'],
        });
      else if (kind === 'support-public-local') {
        files['packages/a/src/env.d.ts'] =
          'export type { Support } from "../../bridge/index";';
        const config = JSON.parse(files['packages/a/tsconfig.json']!);
        config.files.push('src/env.d.ts');
        files['packages/a/tsconfig.json'] = json(config);
      }
    }
    const fixture = await createFixture(files);
    fixture.config.scope!.checkers = {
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
          fixture.config.scope!.checkers!.tsc = {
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
        const generated = await prepareGeneratedTsconfigGraph(fixture.config);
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

  // Keep the standalone compiler control within its own unchanged case budget.
  it.each(['svelte', 'astro'])(
    'compiles %s ambient membership independently of graph preparation',
    async (framework) => {
      const fixture = await createFrameworkRequirementFixture(
        framework,
        'ambient-membership',
      );
      try {
        const result = await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-p',
            fixture.path('packages/a/tsconfig.json'),
            '--noEmit',
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        expect(result.stderr).toBe('');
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
        strict: true,
        noEmit: true,
        types: [],
      };
      const code =
        variant === 'dynamic'
          ? "export async function answer(): Promise<true> { const b = await import('@repair/b'); return b.value.ambient; }"
          : "type B = import('@repair/b').B; const b: B = { ambient: true }; export const answer: true = b.ambient;";
      const fixture = await createFixture({
        'packages/a/package.json': json({ name: '@repair/a', type: 'module' }),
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
      });
      const fixturePath = createFixturePathResolver(fixture.rootDir);
      try {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/a',
          'packages/b',
          '@repair/b',
        );
        const generated = await prepareGeneratedTsconfigGraph(fixture.config);
        const pair = [
          fixturePath(`packages/${isMembership ? 'a' : 'b'}/tsconfig.json`),
          fixturePath(`packages/${isMembership ? 'b' : 'a'}/tsconfig.json`),
        ];
        expect(
          generated.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual(
          variant === 'augmentation'
            ? [pair, pair]
            : isMembership
              ? [pair]
              : [pair],
        );
        const facts = generated.ownershipPlan.dependencyFacts.filter(
          (fact) =>
            fact.consumerConfigPath === fixturePath('packages/a/tsconfig.json'),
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
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it('keeps colliding config basenames in distinct declaration and cache scopes', async () => {
    const fixture = await createFixture({
      'packages/pkg/tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['a'],
      }),
      'packages/pkg/tsconfig.tsconfig.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['b'],
      }),
      'packages/pkg/a/index.ts': 'export const a = 1;',
      'packages/pkg/b/index.ts': 'export const b = 2;',
      'packages/solution/tsconfig.json': json({
        files: [],
        references: [
          { path: '../pkg/tsconfig.json' },
          { path: '../pkg/tsconfig.tsconfig.json' },
        ],
      }),
    });
    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const generated = result.sourceToDts.get('tsc')!;
      const projects = ['tsconfig.json', 'tsconfig.tsconfig.json'].map((name) =>
        parseProject(
          fixture.config,
          generated.get(fixture.path('packages/pkg', name))!,
        ),
      );
      expect(
        new Set(projects.map((project) => project.options.declarationDir)).size,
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
      const repeated = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(repeated.changed).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('regenerates scopes while cleaning only paths in the old ownership ledger', async () => {
    const owned = 'tsbuildinfo/checkers/tsc/packages/pkg/lib.tsbuildinfo';
    const unknown = '.limina/dts/checkers/tsc/packages/pkg/lib/user.txt';
    const fixture = await createFixture({
      '.limina/manifest.json': json({
        generatedBy: 'limina',
        version: 6,
        ownedArtifacts: [owned, 'manifest.json'],
      }),
      [`.limina/${owned}`]: 'old managed cache',
      [unknown]: 'preserve me',
      'packages/pkg/tsconfig.json': json({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/pkg/tsconfig.lib.json': json({
        compilerOptions: managedOutputCompilerOptions(),
        include: ['src'],
      }),
      'packages/pkg/src/index.ts': 'export const value = 1;',
    });
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(existsSync(fixture.path('.limina', owned))).toBe(false);
      expect(await readFile(fixture.path(unknown), 'utf8')).toBe('preserve me');
      const generated = graph.sourceToDts
        .get('tsc')!
        .get(fixture.path('packages/pkg/tsconfig.lib.json'))!;
      expect(
        parseProject(fixture.config, generated).options.declarationDir,
      ).toBe(
        fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.lib.json'),
      );
      expect(
        (await prepareGeneratedTsconfigGraph(fixture.config)).changed,
      ).toBe(false);
      expect(await readFile(fixture.path(unknown), 'utf8')).toBe('preserve me');
    } finally {
      await fixture.cleanup();
    }
  });
  it('uses the generated output config package scope for NodeNext imports and self-name exports', async () => {
    const fixture = await createFixture({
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
    });
    try {
      const result = await prepareGeneratedTsconfigGraph(fixture.config);
      const output = result.configToOutputBuild
        .get('tsc')!
        .get(fixture.path('packages/pkg/tsconfig.json'))!.path;
      const evidence = result
        .dependencyAnalysis!.nativeEvidence!.map(observed)
        .find(({ snapshot }) =>
          snapshot.contexts.some((context) => context.inputs.config === output),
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
      await execFileAsync(
        process.execPath,
        [
          requireFromTest.resolve('typescript/bin/tsc'),
          '-p',
          output,
          '--noEmit',
          '--pretty',
          'false',
        ],
        { cwd: fixture.rootDir },
      );
    } finally {
      await fixture.cleanup();
    }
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
        ...managedOutputCompilerOptions(),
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
      const fixture = await createFixture(files);
      try {
        const source = fixture.path('packages/pkg/tsconfig.json');
        const sourceProject = parseProject(fixture.config, source);
        const sourceProgram = ts.createProgram({
          rootNames: sourceProject.fileNames,
          options: { ...sourceProject.options, noEmit: true },
        });
        expect(ts.getPreEmitDiagnostics(sourceProgram)).toEqual([]);
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it.each(['local', 'hoisted-extends', 'explicit-roots', 'mixed-names'])(
    'keeps wildcard type enumeration at the source config: %s',
    async (variant) => {
      const dependencyRoot =
        variant === 'hoisted-extends' ? '' : 'packages/pkg/';
      const isMixed = variant === 'mixed-names';
      const compilerOptions = {
        ...managedOutputCompilerOptions(),
        types: isMixed ? ['*', 'tools/client', './env'] : ['*'],
        ...(variant === 'explicit-roots' && {
          typeRoots: ['./node_modules/@types'],
        }),
      };
      const fixture = await createFixture({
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
      });
      try {
        const source = fixture.path('packages/pkg/tsconfig.json');
        const sourceProject = parseProject(fixture.config, source);
        const sourceProgram = ts.createProgram({
          rootNames: sourceProject.fileNames,
          options: { ...sourceProject.options, noEmit: true },
        });
        expect(ts.getPreEmitDiagnostics(sourceProgram)).toEqual([]);
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
            fixture.path('.limina/dts/checkers/tsc/packages/pkg/tsconfig.json'),
          ),
        ).toContain('value: number');
        expect(
          await readFile(fixture.path('packages/pkg/dist/index.d.ts'), 'utf8'),
        ).toContain('value: number');
      } finally {
        await fixture.cleanup();
      }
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
        files['packages/b/src/inner/tsconfig.json'] = json({
          compilerOptions: { module, target: 'ES2020', types: [] },
          files: ['helper.ts'],
        });
      }
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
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
        if (variant === 'nested') {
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
        }
      } finally {
        await fixture.cleanup();
      }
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
          rootDir: 'src',
          types: [],
        },
        include: ['src/**/*'],
      });
    }
    const fixture = await createFixture(files);
    try {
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
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/**/tsconfig.json'] },
      };
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const a = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/a/tsconfig.json'))!;
      const b = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/b/tsconfig.json'))!;
      await execFileAsync(
        process.execPath,
        [
          requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          '-b',
          a,
          '--pretty',
          'false',
        ],
        { cwd: fixture.rootDir },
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
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/pkg/tsconfig.json': json({
          compilerOptions: {
            composite: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            target: 'ES2020',
            types: [],
            noEmit: true,
            resolveJsonModule: variant !== 'disabled',
            noResolve: variant === 'transitive-noResolve',
          },
          files: [
            'src/index.ts',
            ...(['listed', 'transitive-listed'].includes(variant)
              ? ['src/data.json']
              : []),
          ],
        }),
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
      });
      try {
        const preparation = prepareGeneratedTsconfigGraph(fixture.config);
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
      } finally {
        await fixture.cleanup();
      }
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
        types: [],
        rootDir: './src',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        ...(variant === 'explicit-condition' && {
          customConditions: ['types@>=6.1'],
        }),
      };
      const fixture = await createFixture({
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
            json({ compilerOptions, files: [`src/${name}.ts`] }),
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
      });
      fixture.config.scope!.checkers = { tsgo: { include: ['tsconfig.json'] } };
      try {
        await linkInstalledPackage({
          installedName: '@typescript/native-preview',
          packageName: '@typescript/native-preview',
          rootDir: fixture.rootDir,
        });
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const isMissing =
          variant.startsWith('unresolved') ||
          ['ordinary-unresolved', 'transitive-unresolved'].includes(variant);
        expect(
          graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual(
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
            requireFromTest.resolve('@typescript/native-preview/package.json'),
          ),
          'bin/tsgo',
        );
        const build = execFileAsync(
          process.execPath,
          [executable, '-b', generated, '--pretty', 'false'],
          { cwd: fixture.rootDir },
        );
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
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
            json({ compilerOptions, files: [`src/${name}.ts`] }),
          ]),
        ),
        ...(hasCompetingOutput && {
          'tsconfig.c.json': json({
            compilerOptions: {
              ...compilerOptions,
              rootDir: isWideSourceRoot ? './dist/src' : './dist',
              outDir: './out/c',
            },
            files: [competingSource],
          }),
          [competingSource]: 'export const value = 2;',
        }),
        'src/a.ts': variant.startsWith('transitive')
          ? 'import { read } from "./bridge.js"; export const result = read();'
          : `import { value } from '${specifier}'; export const result = value;`,
        'src/bridge.d.ts': `export declare function read(): typeof import('${specifier}').value;`,
        'src/b.ts': 'export const value = 1;',
      });
      fixture.config.scope!.checkers = { tsc: { include: ['tsconfig.json'] } };
      try {
        const preparation = prepareGeneratedTsconfigGraph(fixture.config);
        if (isWideSourceRoot) {
          await expect(preparation).rejects.toThrow(
            'Generated module resolution changes a compiler request',
          );
          expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
          return;
        }
        const graph = await preparation;
        expect(graph.dependencyEdges.map((edge) => edge.toConfigPath)).toEqual([
          fixture.path('tsconfig.b.json'),
        ]);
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
      } finally {
        await fixture.cleanup();
      }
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
        rootDir: '.',
        types: [],
      };
      const fixture = await createFixture({
        'tsconfig.json': json({
          files: [],
          references: [{ path: './a' }, { path: './b' }],
        }),
        'a/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            types: [
              variant === 'bare'
                ? 'env/index'
                : './node_modules/env/index.d.ts',
            ],
          },
          files: ['index.ts'],
        }),
        'b/tsconfig.json': json({ compilerOptions, files: ['index.ts'] }),
        'a/index.ts': 'export const value: number = 1;',
        'b/index.ts': 'export interface Value { value: number }',
      });
      fixture.config.scope!.checkers = { tsc: { include: ['tsconfig.json'] } };
      try {
        const target = variant === 'physical' ? 'a/node_modules/env' : 'vendor';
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
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('a/tsconfig.json'))!;
        expect(graph.dependencyEdges).toEqual([]);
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
      } finally {
        await fixture.cleanup();
      }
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
        types: [],
        ignoreDeprecations: '6.0',
      };
      const paths = {
        '@dep': [
          variant === 'relative' ? './b/index.ts' : '${configDir}/b/index.ts',
          variant === 'inherited' ? '../c/index.ts' : './c/index.ts',
        ],
      };
      const fixture = await createFixture({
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
      });
      fixture.config.scope!.checkers = { tsc: { include: ['tsconfig.json'] } };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const source = fixture.path('tsconfig.a.json');
        expect(graph.dependencyEdges.map((edge) => edge.toConfigPath)).toEqual([
          fixture.path('tsconfig.b.json'),
        ]);
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
      } finally {
        await fixture.cleanup();
      }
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
          'export default {scope:{checkers:{tsc:{include:["tsconfig.json"]}}}};',
        'tsconfig.json': json({
          files: [],
          references: ['a', 'b', 'c'].map((leaf) => ({
            path: `./tsconfig.${leaf}.json`,
          })),
        }),
        'tsconfig.a.json': json({ compilerOptions, files: ['a/index.ts'] }),
        'tsconfig.b.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { '@ref/a': ['./a/index.ts'] },
          },
          files: ['b/index.ts'],
        }),
        'tsconfig.c.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { '@ref/a': [target] },
          },
          files: ['c/index.ts'],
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
    30_000,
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
      const fixture = await createFixture({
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
            outputs: { target: 'ES2020', rootDir: './src', outDir: './out/b' },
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
      });
      fixture.config.scope!.checkers = { tsc: { include: ['tsconfig.json'] } };
      try {
        const preparation = prepareGeneratedTsconfigGraph(fixture.config);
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
            const entries = [
              graph.sourceToDts.get('tsc')!.get(source)!,
              graph.configToOutputBuild.get('tsc')!.get(source)!.path,
            ];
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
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
      });
      try {
        const source = fixture.path('packages/pkg/tsconfig.json');
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it.each(['relative', 'inherited-relative', 'absolute'])(
    'preserves uncovered typeRoots inputs for the final Checker: %s',
    async (variant) => {
      const compilerOptions = {
        ...managedOutputCompilerOptions(),
        types: ['./env'],
        typeRoots: ['./types'],
      };
      const fixture = await createFixture({
        'packages/a/package.json': json({ name: '@example/a', private: true }),
        'packages/b/package.json': json({ name: '@example/b', private: true }),
        'packages/c/package.json': json({ name: '@example/c', private: true }),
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
                compilerOptions: managedOutputCompilerOptions(),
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
      });
      try {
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
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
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
        const configs = [
          graph.sourceToDts.get('tsc')!.get(source)!,
          graph.configToOutputBuild.get('tsc')!.get(source)!.path,
        ];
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
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it('keeps a source type miss despite an unrelated declaration beside generated configs', async () => {
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({
        compilerOptions: { ...managedOutputCompilerOptions(), types: [] },
        files: ['src/index.ts'],
      }),
      'packages/a/src/index.ts': 'export const value = 1;',
    });
    try {
      const source = fixture.path('packages/a/tsconfig.json');
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const generated = graph.sourceToDts.get('tsc')!.get(source)!;
      await writeText(
        path.join(path.dirname(generated), 'env.d.ts'),
        'export interface Unrelated {}',
      );
      await writeText(
        source,
        json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            types: ['./env'],
            typeRoots: [],
          },
          files: ['src/index.ts'],
        }),
      );
      const preserved = await prepareGeneratedTsconfigGraph(fixture.config);
      const receipt = preserved.typeInputProjections!.find(
        (value) => value.sourceConfig === source,
      )!;
      expect(receipt.source.map((value) => value.target)).toEqual([null]);
      expect(receipt.generated.map((value) => value.target)).toEqual([null]);
    } finally {
      await fixture.cleanup();
    }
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
        ...managedOutputCompilerOptions(),
        target: sourceTarget,
        skipLibCheck: true,
      };
      const fixture = await createFixture({
        'packages/a/package.json': json({ name: '@output/a', type: 'module' }),
        'packages/b/package.json': json({ name: '@output/b', type: 'module' }),
        'packages/a/tsconfig.json': json({
          compilerOptions,
          include: ['src/**/*'],
          liminaOptions: { outputs: { rootDir: 'src', target: outputTarget } },
        }),
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['src/value.ts'],
          liminaOptions: { outputs: { rootDir: 'src', target: outputTarget } },
        }),
        'packages/b/src/value.ts': 'export const value: number = 1;',
        [component ? 'packages/a/src/App.vue' : 'packages/a/src/index.ts']:
          component
            ? '<script setup lang="ts">import {value} from "../../b/src/value.js";</script><template>{{value}}</template>'
            : 'export {value} from "../../b/src/value.js";',
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/**/tsconfig.json'] },
      };
      try {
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
          const preparation = prepareGeneratedTsconfigGraph(fixture.config);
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
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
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
        const build = await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
            '-b',
            output,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([false, true])(
    'keeps replacement library artifacts outside governance: explicit lib=%s',
    async (explicitLibrary) => {
      const fixture = await createFixture({
        'packages/a/package.json': json({ name: '@example/a', private: true }),
        'packages/b/package.json': json({ name: '@example/b', private: true }),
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
          types: 'index.d.ts',
        }),
        'node_modules/@typescript/lib-es2022/index.d.ts':
          '/// <reference lib="es2020" />\nimport type { Value } from "../../../packages/b/src/index"; export declare const value: Value;',
        'packages/b/tsconfig.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          files: ['src/index.ts'],
          liminaOptions: { outputs: { rootDir: './src' } },
        }),
        'packages/b/src/index.ts': 'export interface Value { value: number }',
      });
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyEdges).toEqual([]);
        const source = fixture.path('packages/a/tsconfig.json');
        const output = graph.configToOutputBuild.get('tsc')!.get(source)!.path;
        const parsed = parseProject(fixture.config, output);
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
        });
        // A public artifact boundary changes governance, not compiler inputs.
        expect(
          program.getSourceFile(fixture.path('packages/b/src/index.ts')),
        ).toBeDefined();
        expect(program.getRootFileNames()).toEqual([
          fixture.path('packages/a/src/index.ts'),
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

function declarationPolicyFiles(
  shared = 'export interface Value { value: string }\n',
): Record<string, string> {
  const options = {
    module: 'ESNext',
    moduleResolution: 'bundler',
    target: 'ES2023',
    types: [],
    strict: true,
  };
  return {
    'packages/a/package.json': json({ name: '@example/a', private: true }),
    'packages/b/package.json': json({ name: '@example/b', private: true }),
    'packages/a/tsconfig.json': json({
      compilerOptions: options,
      files: ['a.ts'],
    }),
    'packages/b/tsconfig.json': json({
      compilerOptions: options,
      files: ['b.d.ts'],
    }),
    'packages/a/a.ts':
      'import type { Value } from "../b/b"; export type Result = Value;\n',
    'packages/b/b.d.ts': shared,
  };
}

function sharedDeclarationPolicyFiles(): Record<string, string> {
  const files = declarationPolicyFiles();
  delete files['packages/b/package.json'];
  return {
    ...files,
    'packages/b2/tsconfig.json': json({
      compilerOptions: { types: [] },
      files: ['../b/b.d.ts'],
    }),
  };
}

describe('declaration configuration governance', () => {
  it('preserves framework checking of local ambient declarations without an external delegation', async () => {
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...managedOutputCompilerOptions(),
          skipLibCheck: true,
        },
        include: ['src/**/*'],
      }),
      'packages/a/src/App.vue':
        '<script setup lang="ts">import css from "./theme.css"; const value = css;</script><template>{{value}}</template>',
      'packages/a/src/theme.css': '.theme {}',
      'packages/a/src/client.d.ts':
        'declare module "*.css" { const value: string; export default value; }',
    });
    fixture.config.scope!.checkers = {
      'vue-tsc': { include: ['packages/a/tsconfig.json'] },
    };
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(graph.dependencyEdges).toEqual([]);
      expect(graph.dependencyAnalysis?.declarationContexts).toEqual([
        expect.objectContaining({
          selection: {
            state: 'local',
            config: fixture.path('packages/a/tsconfig.json'),
          },
        }),
      ]);
      await writeText(
        fixture.path('packages/a/tsconfig.json'),
        json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            skipLibCheck: true,
          },
          include: ['src/**/*'],
          liminaOptions: {
            declarationContexts: [
              { file: './src/client.d.ts', config: '../missing/tsconfig.json' },
            ],
          },
        }),
      );
      const fallback = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(fallback.dependencyAnalysis?.declarationContexts).toEqual(
        graph.dependencyAnalysis?.declarationContexts?.map((decision) =>
          expect.objectContaining({
            kind: decision.kind,
            selection: decision.selection,
          }),
        ),
      );
      expect(fallback.dependencyAnalysis?.diagnostics).toContainEqual(
        expect.stringContaining('invalid declarationContexts choice'),
      );
    } finally {
      await fixture.cleanup();
    }
  });
  it.each([false, true])(
    'references a unique pure declaration owner without manufacturing an emit obligation (outputs=%s)',
    async (outputs) => {
      const files = declarationPolicyFiles();
      const aConfig = JSON.parse(files['packages/a/tsconfig.json']!);
      aConfig.compilerOptions.skipLibCheck = true;
      aConfig.files.push('unconsumed.d.ts');
      if (outputs) {
        aConfig.liminaOptions = { outputs: {} };
        const bConfig = JSON.parse(files['packages/b/tsconfig.json']!);
        bConfig.liminaOptions = { outputs: {} };
        files['packages/b/tsconfig.json'] = json(bConfig);
      }
      files['packages/a/tsconfig.json'] = json(aConfig);
      files['packages/a/unconsumed.d.ts'] = 'export interface Unconsumed {}';
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(
          graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [
            fixture.path('packages/a/tsconfig.json'),
            fixture.path('packages/b/tsconfig.json'),
          ],
        ]);
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        const a = graph.dependencyAnalysis?.declarationContexts?.find(
          (decision) =>
            decision.consumerConfig ===
              fixture.path('packages/a/tsconfig.json') &&
            decision.file.lexicalPath === fixture.path('packages/b/b.d.ts'),
        );
        expect(a?.selection).toEqual({
          state: 'selected',
          config: fixture.path('packages/b/tsconfig.json'),
          basis: 'unique-coverage',
        });
        const snapshot = graph
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find(({ snapshot }) =>
            snapshot.contexts.some((context) => context.id === a!.contextId),
          )!.snapshot;
        expect(
          snapshot.resolutions.some(
            (resolution) =>
              resolution.target?.lexicalPath ===
                fixture.path('packages/b/b.d.ts') &&
              resolution.compilerLoad === 'loaded',
          ),
        ).toBe(false);
        expect(
          snapshot.obligations
            .filter(
              (obligation) => obligation.consumerContextId === a!.contextId,
            )
            .some(
              (obligation) =>
                summarizeCompilationObligation(obligation) !== 'not-required',
            ),
        ).toBe(false);
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-b',
            graph.checkerEntries.get('tsc')!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('uses the owner paths and keeps the implementation obligation on the owner', async () => {
    const files = declarationPolicyFiles(
      'import type { Value } from "@ctx"; export type { Value };\n',
    );
    files['packages/c/package.json'] = json({
      name: '@example/c',
      private: true,
    });
    files['packages/c/c.ts'] = 'export interface Value { value: string }\n';
    files['packages/c/tsconfig.json'] = json({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'bundler',
        types: [],
      },
      files: ['c.ts'],
    });
    for (const [name, target] of [
      ['a', '../wrong.ts'],
      ['b', '../c/c.ts'],
    ]) {
      const key = `packages/${name}/tsconfig.json`;
      const config = JSON.parse(files[key]!);
      config.compilerOptions.paths = { '@ctx': [target] };
      files[key] = json(config);
    }
    const fixture = await createFixture(files);
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(
        graph.dependencyEdges.map((edge) => [
          edge.fromConfigPath,
          edge.toConfigPath,
        ]),
      ).toEqual([
        [
          fixture.path('packages/a/tsconfig.json'),
          fixture.path('packages/b/tsconfig.json'),
        ],
        [
          fixture.path('packages/b/tsconfig.json'),
          fixture.path('packages/c/tsconfig.json'),
        ],
      ]);
      expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
        'admitted',
      );
      await execFileAsync(
        process.execPath,
        [
          requireFromTest.resolve('typescript/bin/tsc'),
          '-b',
          graph.checkerEntries.get('tsc')!,
          '--pretty',
          'false',
        ],
        { cwd: fixture.rootDir },
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['shared', 'direct', 'uncovered-shadow'])(
    'uses the chosen shared root environment and preserves an independent consumer request (%s)',
    async (input) => {
      const hasDirectRequest = input === 'direct';
      const shared = 'shared/env.d.ts';
      const unit = (name: string, target: string) =>
        json({
          compilerOptions: {
            ...managedOutputCompilerOptions(),
            paths: { logical: [`./${target}/index.ts`] },
          },
          files: [`${name}/index.ts`, shared],
          ...(name === 'a' && {
            liminaOptions: {
              declarationContexts: [
                { file: './shared/env.d.ts', config: './tsconfig.b.json' },
              ],
            },
          }),
        });
      const fixture = await createFixture({
        'tsconfig.json': json({
          files: [],
          references: ['a', 'b', 'c', 'd'].map((name) => ({
            path: `./tsconfig.${name}.json`,
          })),
        }),
        'tsconfig.a.json': unit(
          'a',
          input === 'uncovered-shadow' ? 'unowned' : 'c',
        ),
        'tsconfig.b.json': unit('b', 'd'),
        'tsconfig.c.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          files: ['c/index.ts'],
        }),
        'tsconfig.d.json': json({
          compilerOptions: managedOutputCompilerOptions(),
          files: ['d/index.ts'],
        }),
        [shared]:
          'import type { Value } from "logical"; declare global { type Shared = Value }',
        'a/index.ts': hasDirectRequest
          ? 'export type { Value } from "logical";'
          : 'export type Use = Shared;',
        'b/index.ts': 'export type Use = Shared;',
        'c/index.ts': 'export type Value = "c";',
        'unowned/index.ts': 'export type Value = 12;',
        'd/index.ts': 'export type Value = "d";',
      });
      fixture.config.scope!.checkers = { tsc: { include: ['tsconfig.json'] } };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyAnalysis?.complete).toBe(true);
        const config = (name: string) => fixture.path(`tsconfig.${name}.json`);
        expect(
          graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual(
          [
            ['a', 'b'],
            ...(hasDirectRequest ? [['a', 'c']] : []),
            ['b', 'd'],
          ].map(([from, to]) => [config(from!), config(to!)]),
        );
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (item) => item.sourceConfig === config('a'),
          )!;
        expect(receipt.mappings).toContainEqual(
          expect.objectContaining({
            file: fixture.path(shared),
            sourceConfig: config('b'),
            loaded: true,
          }),
        );
        expect(receipt.requests).toContainEqual(
          expect.objectContaining({
            file: fixture.path(shared),
            specifier: 'logical',
            target: fixture.path('d/index.ts'),
          }),
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('requires an explicit choice for shared declarations', async () => {
    const files = sharedDeclarationPolicyFiles();
    const fixture = await createFixture(files);
    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('Choose a declaration context');
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.liminaOptions = {
        declarationContexts: [
          { file: '../b/b.d.ts', config: '../b/tsconfig.json' },
        ],
      };
      await writeText(fixture.path('packages/a/tsconfig.json'), json(a));
      const selected = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(selected.dependencyAnalysis?.declarationValidation?.state).toBe(
        'admitted',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    ['consumer', 'a', 'b2'],
    ['owner', 'b2', 'b'],
  ])(
    'keeps selected providers after implicit references on the %s',
    async (_label, source, target) => {
      const files = sharedDeclarationPolicyFiles();
      files['packages/b/b.d.ts'] = 'export { value } from "model";';
      files['packages/a/a.ts'] =
        'import { value } from "../b/b"; export const result = value;';
      for (const name of ['a', 'b', 'b2']) {
        const key = `packages/${name}/tsconfig.json`;
        const config = JSON.parse(files[key]!);
        config.compilerOptions = {
          ...managedOutputCompilerOptions(),
          paths: { model: [`../../node_modules/model-${name}/index.d.ts`] },
        };
        config.liminaOptions = {
          outputs: { rootDir: name === 'b2' ? '..' : '.' },
        };
        files[key] = json(config);
        files[`node_modules/model-${name}/package.json`] = json({
          name: `model-${name}`,
          types: 'index.d.ts',
        });
        files[`node_modules/model-${name}/index.d.ts`] =
          `export declare const value: "${name}";`;
      }
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.liminaOptions = {
        ...a.liminaOptions,
        declarationContexts: [
          { file: '../b/b.d.ts', config: '../b/tsconfig.json' },
        ],
      };
      files['packages/a/tsconfig.json'] = json(a);
      const fixture = await createFixture(files);
      try {
        const selected = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(selected.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        const key = `packages/${source}/tsconfig.json`;
        const competing = JSON.parse(files[key]!);
        competing.liminaOptions = {
          ...competing.liminaOptions,
          implicitRefs: [
            {
              path: `../${target}/tsconfig.json`,
              reason: 'Additional required project',
            },
          ],
        };
        await writeText(fixture.path(key), json(competing));
        const candidate = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(candidate.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        if (source === 'a') {
          const config = (name: string) =>
            fixture.path(`packages/${name}/tsconfig.json`);
          const dts = (name: string) =>
            candidate.sourceToDts.get('tsc')!.get(config(name))!;
          const output = (name: string) =>
            candidate.configToOutputBuild.get('tsc')!.get(config(name))!.path;
          const compiler = requireFromTest.resolve('typescript/bin/tsc');
          for (const project of [dts, output]) {
            const generated = project('a');
            const parsed = parseProject(fixture.config, generated);
            expect([...parsed.references]).toEqual([
              project('b2'),
              project('b'),
            ]);
            await execFileAsync(
              process.execPath,
              [compiler, '-b', generated, '--pretty', 'false'],
              { cwd: fixture.rootDir },
            );
            const emitted = await readFile(
              path.join(parsed.options.declarationDir!, 'a.d.ts'),
              'utf8',
            );
            expect(emitted).toContain('const result: "b"');
          }
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

describe('declaration context candidate legality', () => {
  it.each(['configured', 'directive'] as const)(
    'preserves loaded declaration keys and nested requests for %s types',
    async (channel) => {
      const options = managedOutputCompilerOptions();
      const fixture = await createFixture({
        'a/tsconfig.json': json({
          compilerOptions: {
            ...options,
            types: channel === 'configured' ? ['../b'] : [],
          },
          files: ['index.ts'],
        }),
        'a/index.ts': `${channel === 'directive' ? '/// <reference types="../b" />\n' : ''}export const value: SharedValue = { n: 1 };`,
        'b/tsconfig.json': json({
          compilerOptions: { ...options, types: [] },
          files: ['index.d.ts', 'part.d.ts'],
        }),
        'b/index.d.ts':
          'import type { Value } from "./part"; declare global { type SharedValue = Value; }',
        'b/part.d.ts': 'export interface Value { n: number }',
      });
      fixture.config.scope!.checkers = {
        tsc: { include: ['a/tsconfig.json', 'b/tsconfig.json'] },
      };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyEdges).toEqual([
          expect.objectContaining({
            fromConfigPath: fixture.path('a/tsconfig.json'),
            toConfigPath: fixture.path('b/tsconfig.json'),
          }),
        ]);
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (item) => item.sourceConfig === fixture.path('a/tsconfig.json'),
          )!;
        expect(receipt.mappings).toContainEqual(
          expect.objectContaining({
            file: fixture.path('b/index.d.ts'),
            loaded: true,
          }),
        );
        expect(receipt.requests).toContainEqual(
          expect.objectContaining({
            file: fixture.path('b/index.d.ts'),
            specifier: './part',
            target: fixture.path('b/part.d.ts'),
          }),
        );
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-b',
            graph.checkerEntries.get('tsc')!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['skipLibCheck', 'noCheck', 'skipDefaultLibCheck'] as const)(
    'admits an external declaration context that configures %s',
    async (option) => {
      const files = declarationPolicyFiles(
        option === 'skipDefaultLibCheck'
          ? '/// <reference no-default-lib="true"/>\nexport interface Value { ok: true }\n'
          : undefined,
      );
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.compilerOptions[option] = true;
      files['packages/b/tsconfig.json'] = json(b);
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(
          graph.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [
            fixture.path('packages/a/tsconfig.json'),
            fixture.path('packages/b/tsconfig.json'),
          ],
        ]);
        expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            consumerConfig: fixture.path('packages/a/tsconfig.json'),
            selection: {
              state: 'selected',
              config: fixture.path('packages/b/tsconfig.json'),
              basis: 'unique-coverage',
            },
          }),
        );
        const generatedB = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/b/tsconfig.json'))!;
        const parsedB = ts.getParsedCommandLineOfConfigFile(
          generatedB,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(
                ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
              );
            },
          },
        );
        expect(parsedB?.options[option]).toBe(true);
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-b',
            graph.checkerEntries.get('tsc')!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it.each(['mts', 'cts'] as const)(
    'qualifies a .d.%s declaration input',
    async (extension) => {
      const files = declarationPolicyFiles();
      files[`packages/b/b.d.${extension}`] = files['packages/b/b.d.ts']!;
      delete files['packages/b/b.d.ts'];
      files['packages/a/a.ts'] =
        `import type { Value } from "../b/b.${extension === 'mts' ? 'mjs' : 'cjs'}"; export type Result = Value;`;
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.files = [`b.d.${extension}`];
      files['packages/b/tsconfig.json'] = json(b);
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(graph.dependencyEdges).toHaveLength(1);
      } finally {
        await fixture.cleanup();
      }
    },
  );
  it('rejects policy reference cycles before materialization', async () => {
    const files = declarationPolicyFiles(
      'import "../a/local"; export interface Value {}',
    );
    const a = JSON.parse(files['packages/a/tsconfig.json']!);
    a.files.push('local.d.ts');
    files['packages/a/tsconfig.json'] = json(a);
    files['packages/a/local.d.ts'] = 'export interface Local {}';
    const fixture = await createFixture(files);
    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('reference cycle');
      expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('declaration consumption responsibilities', () => {
  it.each(['skipLibCheck', 'noCheck'] as const)(
    'preserves %s checking policy across local and external selection while retaining mapping protection',
    async (option) => {
      const files = declarationPolicyFiles();
      delete files['packages/a/package.json'];
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.compilerOptions[option] = true;
      a.files.push('local.d.ts');
      files['packages/a/tsconfig.json'] = json(a);
      files['packages/a/local.d.ts'] = files['packages/b/b.d.ts']!;
      files['packages/a/a.ts'] =
        'import type { Value } from "./local"; export type Result = Value;';
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyEdges).toEqual([]);
        expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            selection: {
              state: 'local',
              config: fixture.path('packages/a/tsconfig.json'),
            },
          }),
        );
        await writeText(
          fixture.path('packages/b/b.d.ts'),
          'export type { Value } from "../a/local";',
        );
        const external = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(external.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
        expect(
          external.dependencyEdges.map((edge) => [
            edge.fromConfigPath,
            edge.toConfigPath,
          ]),
        ).toEqual([
          [
            fixture.path('packages/b/tsconfig.json'),
            fixture.path('packages/a/tsconfig.json'),
          ],
        ]);
        expect(external.dependencyAnalysis?.declarationContexts).toContainEqual(
          expect.objectContaining({
            consumerConfig: fixture.path('packages/b/tsconfig.json'),
            selection: {
              state: 'selected',
              config: fixture.path('packages/a/tsconfig.json'),
              basis: 'unique-coverage',
            },
          }),
        );
        await writeText(
          fixture.path('packages/a2/tsconfig.json'),
          json({
            compilerOptions: { types: [], [option]: true },
            files: ['../a/local.d.ts'],
          }),
        );
        const b = JSON.parse(files['packages/b/tsconfig.json']!);
        b.liminaOptions = {
          declarationContexts: [
            { file: '../a/local.d.ts', config: '../a/tsconfig.json' },
          ],
          implicitRefs: [
            {
              path: '../a2/tsconfig.json',
              reason: 'Competing declaration mapping',
            },
          ],
        };
        await writeText(fixture.path('packages/b/tsconfig.json'), json(b));
        const ordered = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(ordered.dependencyAnalysis?.declarationValidation?.state).toBe(
          'admitted',
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([false, true])(
    'compares upstream private declaration requests only when loaded (consumed=%s)',
    async (consumed) => {
      const files = declarationPolicyFiles();
      const b = JSON.parse(files['packages/b/tsconfig.json']!);
      b.files = ['b.ts', 'private.d.ts', 'part.d.ts'];
      files['packages/b/tsconfig.json'] = json(b);
      delete files['packages/b/b.d.ts'];
      files['packages/b/b.ts'] =
        'import type { Private } from "./private"; const hidden: Private = {value:"x"}; export const value = 1;';
      files['packages/b/private.d.ts'] =
        'import type { Part } from "./part"; export type Private = Part;';
      files['packages/b/part.d.ts'] = 'export interface Part { value: string }';
      files['packages/a/a.ts'] =
        `import { value } from "../b/b"; export const result = value;${
          consumed
            ? 'import type { Private } from "../b/private"; export type Result = Private;'
            : ''
        }`;
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) => candidate.generatedConfig === generated,
          );
        if (consumed)
          expect(receipt?.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/b/private.d.ts'),
              loaded: true,
            }),
          );
        expect(
          receipt?.requests.some(
            (request) =>
              request.file === fixture.path('packages/b/private.d.ts'),
          ) ?? false,
        ).toBe(consumed);
        expect(
          new Set(graph.dependencyEdges.map((edge) => edge.toConfigPath)),
        ).toEqual(new Set([fixture.path('packages/b/tsconfig.json')]));
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('typescript/bin/tsc'),
            '-b',
            graph.checkerEntries.get('tsc')!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        const parsed = ts.getParsedCommandLineOfConfigFile(
          generated,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(String(diagnostic.messageText));
            },
          },
        )!;
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
          projectReferences: parsed.projectReferences,
        });
        expect(
          program.getSourceFile(fixture.path('packages/b/private.d.ts')) !==
            undefined,
        ).toBe(consumed);
        expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['ambient', 'unresolved'] as const)(
    'preserves completed %s request evidence without inventing a redirect',
    async (state) => {
      const files = declarationPolicyFiles(
        `${
          state === 'ambient'
            ? 'declare module "ctx-base" { export interface Base { value: string } }\n'
            : ''
        }declare module "ctx-public" { import type { Base } from "ctx-base"; export type Public = Base; }`,
      );
      files['packages/a/a.ts'] =
        'import "../b/b"; import type { Public } from "ctx-public"; export type Result = Public;';
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) => candidate.generatedConfig === generated,
          )!;
        const request = receipt.requests.find(
          (item) => item.specifier === 'ctx-base',
        )!;
        expect(request).toMatchObject({ resolutionState: state, target: null });
        expect(request.redirects).toEqual(
          state === 'ambient'
            ? []
            : [
                graph.sourceToDts
                  .get('tsc')!
                  .get(fixture.path('packages/b/tsconfig.json'))!,
              ],
        );
        const parsed = ts.getParsedCommandLineOfConfigFile(
          generated,
          {},
          {
            ...ts.sys,
            onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
              throw new Error(String(diagnostic.messageText));
            },
          },
        )!;
        const program = ts.createProgram({
          rootNames: parsed.fileNames,
          options: parsed.options,
          projectReferences: parsed.projectReferences,
        });
        expect(
          ts
            .getPreEmitDiagnostics(program)
            .some((diagnostic) => diagnostic.code === 2307),
        ).toBe(state === 'unresolved');
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['none', 'root', 'types', 'types-with-owner-import'] as const)(
    'retains only independent declaration inputs under noResolve (%s)',
    async (source) => {
      const files = declarationPolicyFiles();
      const a = JSON.parse(files['packages/a/tsconfig.json']!);
      a.compilerOptions.noResolve = true;
      a.compilerOptions.noUncheckedSideEffectImports = false;
      if (source === 'root') {
        delete files['packages/a/package.json'];
        delete files['packages/b/package.json'];
        a.files.push('../b/b.d.ts');
        a.liminaOptions = {
          declarationContexts: [
            { file: '../b/b.d.ts', config: './tsconfig.json' },
          ],
        };
      }
      if (source.startsWith('types')) a.compilerOptions.types = ['../b/b'];
      files['packages/a/tsconfig.json'] = json(a);
      files['packages/a/a.ts'] = 'import "../b/b"; export const value = 1;';
      if (source === 'types-with-owner-import') {
        const b = JSON.parse(files['packages/b/tsconfig.json']!);
        b.files.push('part.d.ts');
        files['packages/b/tsconfig.json'] = json(b);
        files['packages/b/b.d.ts'] = 'export type { Value } from "./part";';
        files['packages/b/part.d.ts'] =
          'export interface Value { value: string }';
      }
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyEdges).toHaveLength(source === 'none' ? 0 : 1);
        const decisions = graph.dependencyAnalysis!.declarationContexts ?? [];
        const consumer = decisions.filter(
          (decision) =>
            decision.consumerConfig ===
            fixture.path('packages/a/tsconfig.json'),
        );
        if (source === 'none') expect(consumer).toEqual([]);
        else if (source === 'root') {
          expect(consumer).toContainEqual(
            expect.objectContaining({
              kind: 'root-input',
              selection: {
                state: 'local',
                config: fixture.path('packages/a/tsconfig.json'),
              },
            }),
          );
          expect(
            consumer.every((decision) => decision.selection.state === 'local'),
          ).toBe(true);
        } else expect(consumer).toHaveLength(1);
        if (source.startsWith('types')) {
          const snapshot = graph
            .dependencyAnalysis!.nativeEvidence!.map(observed)
            .find(({ snapshot }) =>
              snapshot.contexts.some(
                (context) => context.id === consumer[0]!.contextId,
              ),
            )!.snapshot;
          expect(
            consumer[0]!.requestIds.map(
              (id) =>
                snapshot.requests.find((request) => request.id === id)!.channel,
            ),
          ).toEqual(['type-directive']);
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (candidate) =>
                candidate.sourceConfig ===
                fixture.path('packages/a/tsconfig.json'),
            )!;
          expect(receipt.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/b/b.d.ts'),
              loaded: true,
            }),
          );
          if (source === 'types-with-owner-import')
            expect(receipt.requests).toContainEqual(
              expect.objectContaining({
                specifier: './part',
                resolutionState: 'resolved',
              }),
            );
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

it.each([
  { covered: false, expected: 'a' },
  { covered: true, expected: 'b' },
])(
  'emits the actual nested declaration type when its provider coverage is $covered',
  async ({ covered, expected }) => {
    const files = declarationPolicyFiles('export { get } from "./internal";');
    for (const name of ['a', 'b']) {
      const configPath = `packages/${name}/tsconfig.json`;
      const config = JSON.parse(files[configPath]!);
      config.compilerOptions.lib = ['ES5'];
      config.compilerOptions.paths = {
        model: [`../../node_modules/${name}-model/index.d.ts`],
      };
      if (name === 'b' && covered) config.files.push('internal.d.ts');
      files[configPath] = json(config);
      files[`node_modules/${name}-model/package.json`] = json({
        name: `${name}-model`,
        version: '1.0.0',
        types: 'index.d.ts',
      });
      files[`node_modules/${name}-model/index.d.ts`] =
        `export declare function get(): "${name}";`;
    }
    files['packages/a/a.ts'] =
      'import { get } from "../b/b"; export const answer = get();';
    files['packages/b/internal.d.ts'] = 'export { get } from "model";';

    const fixture = await createFixture(files);
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const consumer = fixture.path('packages/a/tsconfig.json');
      const provider = fixture.path('packages/b/tsconfig.json');
      const declaration = fixture.path('packages/b/b.d.ts');
      expect(graph.dependencyAnalysis?.declarationContexts).toContainEqual(
        expect.objectContaining({
          consumerConfig: consumer,
          file: expect.objectContaining({
            lexicalPath: declaration,
          }),
          selection: expect.objectContaining({
            state: 'selected',
            config: provider,
          }),
        }),
      );
      await execFileAsync(
        process.execPath,
        [
          requireFromTest.resolve('typescript/bin/tsc'),
          '-b',
          graph.checkerEntries.get('tsc')!,
          '--pretty',
          'false',
        ],
        { cwd: fixture.rootDir },
      );
      const output = fixture.path(
        '.limina/dts/checkers/tsc/packages/a/tsconfig.json/a.d.ts',
      );
      expect(await readFile(output, 'utf8')).toBe(
        `export declare const answer: "${expected}";\n`,
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

it('preserves a declaration path reference before and after its provider emits', async () => {
  const files = declarationPolicyFiles();
  const compilerOptions = { composite: true, lib: ['es5'], types: [] };
  files['packages/a/tsconfig.json'] = json({
    compilerOptions,
    files: ['a.ts', 'env.d.ts'],
  });
  files['packages/b/tsconfig.json'] = json({
    compilerOptions,
    files: ['provider.ts'],
  });
  files['packages/a/a.ts'] = 'export const value: ProviderValue = 1;';
  files['packages/a/env.d.ts'] = '/// <reference path="../b/provider.ts" />';
  files['packages/b/provider.ts'] =
    'declare global { type ProviderValue = 1 } export {};';
  const fixture = await createFixture(files);
  const source = fixture.path('packages/b/provider.ts');
  try {
    for (const isBuilt of [false, true]) {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const receipt =
        graph.dependencyAnalysis!.declarationValidation!.receipts.find(
          (item) =>
            item.sourceConfig === fixture.path('packages/a/tsconfig.json'),
        )!;
      const provider = graph.sourceToDts
        .get('tsc')!
        .get(fixture.path('packages/b/tsconfig.json'))!;
      const mapping = receipt.referenceMappings.find(
        (item) => item.file === source,
      )!;
      expect(mapping).toMatchObject({
        referenceConfig: provider,
        qualified: true,
      });
      expect(mapping.declarationOutput).toEqual(expect.any(String));
      expect(receipt.requests).toContainEqual(
        expect.objectContaining({
          file: fixture.path('packages/a/env.d.ts'),
          channel: 'path-directive',
          referencedPathInput: source,
          redirects: [provider],
          resolutionState: isBuilt ? 'resolved' : 'unresolved',
          target: isBuilt ? mapping.declarationOutput : null,
        }),
      );
      if (!isBuilt)
        await execFileAsync(process.execPath, [
          requireFromTest.resolve('typescript/bin/tsc'),
          '-b',
          graph.checkerEntries.get('tsc')!,
          '--force',
        ]);
    }
  } finally {
    await fixture.cleanup();
  }
});

it('keeps shared root authority undecided despite implicitRefs and skipLibCheck', async () => {
  const files = declarationPolicyFiles();
  delete files['packages/a/package.json'];
  delete files['packages/b/package.json'];
  const a = JSON.parse(files['packages/a/tsconfig.json']!);
  a.files.push('local.d.ts');
  a.compilerOptions.skipLibCheck = true;
  a.liminaOptions = {
    implicitRefs: [
      { path: '../b/tsconfig.json', reason: 'Required build ordering' },
    ],
  };
  const b = JSON.parse(files['packages/b/tsconfig.json']!);
  b.files = ['../a/local.d.ts'];
  files['packages/a/tsconfig.json'] = json(a);
  files['packages/b/tsconfig.json'] = json(b);
  files['packages/a/local.d.ts'] = files['packages/b/b.d.ts']!;
  files['packages/a/a.ts'] =
    'import type { Value } from "./local"; export type Result = Value;';
  const fixture = await createFixture(files);
  try {
    await expect(prepareGeneratedTsconfigGraph(fixture.config)).rejects.toThrow(
      'Choose a declaration context',
    );
  } finally {
    await fixture.cleanup();
  }
});

describe('compiler requests and final reference admission', () => {
  it.each([
    { framework: 'astro', noResolve: false },
    { framework: 'astro', noResolve: true },
    { framework: 'svelte', noResolve: false },
    { framework: 'svelte', noResolve: true },
  ] as const)(
    'qualifies generated $framework compiler inputs with noResolve=$noResolve',
    async ({ framework, noResolve }) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        skipLibCheck: true,
      };
      const specifier = framework === 'astro' ? 'astro/jsx-runtime' : 'tslib';
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            noResolve,
            importHelpers: framework === 'svelte',
            paths: { [specifier]: ['../b/runtime.ts'] },
          },
          files: [`App.${framework}`],
        }),
        [`packages/a/App.${framework}`]:
          framework === 'astro'
            ? '---\nexport const n = 1;\n---\n<p>{n}</p>'
            : '<script lang="ts">export const n = 1;</script><p>{n}</p>',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['runtime.ts'],
        }),
        'packages/b/runtime.ts': 'export const n = 1;',
      });
      fixture.config.scope!.checkers = {
        [framework === 'astro' ? 'astro' : 'svelte-check']: {
          include: ['packages/a/tsconfig.json'],
        },
        tsc: { include: ['packages/b/tsconfig.json'] },
      };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const edges = graph.dependencyEdges.filter(
          (edge) =>
            edge.fromConfigPath === fixture.path('packages/a/tsconfig.json') &&
            edge.toConfigPath === fixture.path('packages/b/tsconfig.json'),
        );
        expect(edges).toHaveLength(noResolve ? 0 : 1);
        if (!noResolve)
          expect(edges[0]).toMatchObject({
            kind: 'framework-schedule',
            importedSpecifier: specifier,
          });
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([
    { name: 'SFC-only JSX request', jsx: true, references: 1 },
    { name: 'SFC-only helper request', jsx: false, references: 1 },
    {
      name: 'SFC-only JSX noResolve',
      jsx: true,
      noResolve: true,
      references: 0,
    },
    {
      name: 'SFC-only helper noResolve',
      jsx: false,
      noResolve: true,
      references: 0,
    },
  ])('preserves $name', async (scenario) => {
    const compilerOptions = {
      composite: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      types: [],
    };
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...compilerOptions,
          noResolve: scenario.noResolve,
          ...(scenario.jsx
            ? { jsx: 'react-jsx', jsxImportSource: '../b' }
            : { importHelpers: true, paths: { tslib: ['../b/helper.ts'] } }),
        },
        files: ['App.vue'],
      }),
      'packages/a/App.vue': scenario.jsx
        ? '<script lang="tsx">export const view = <div />;</script>'
        : '<script lang="ts">export const value = 1;</script>',
      'packages/b/tsconfig.json': json({
        compilerOptions,
        files: [scenario.jsx ? 'jsx-runtime.ts' : 'helper.ts'],
      }),
      [`packages/b/${scenario.jsx ? 'jsx-runtime.ts' : 'helper.ts'}`]:
        scenario.jsx
          ? 'export namespace JSX { export interface Element {} export interface IntrinsicElements { div: {} } } export const jsx = () => ({}); export const jsxs = jsx;'
          : 'export const helper = 1;',
    });
    fixture.config.scope!.checkers = {
      'vue-tsc': { include: ['packages/*/tsconfig.json'] },
    };
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const generated = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/a/tsconfig.json'))!;
      expect(
        JSON.parse(await readFile(generated, 'utf8')).references,
      ).toHaveLength(scenario.references);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { language: 'js', allowJs: false, references: 0 },
    { language: 'js', allowJs: true, references: 1 },
    { language: 'ts', allowJs: false, references: 1 },
  ])(
    'qualifies $language service input with allowJs=$allowJs',
    async (scenario) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        noImplicitAny: false,
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions: { ...compilerOptions, allowJs: scenario.allowJs },
          files: ['a.ts'],
        }),
        'packages/a/a.ts':
          'import B from "../b/B.vue"; export const component = B;',
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            allowJs: scenario.language === 'js',
          },
          files: ['B.vue'],
        }),
        'packages/b/B.vue': `<script lang="${scenario.language}">export const b = 1;</script>`,
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const generated = graph.sourceToDts
          .get('vue-tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        expect(
          JSON.parse(await readFile(generated, 'utf8')).references,
        ).toHaveLength(scenario.references);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([false, true])(
    'does not turn an augmentation into declaration consumption (skipLibCheck=%s)',
    async (skipLibraryCheck) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        skipLibCheck: skipLibraryCheck,
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files: ['a.ts', 'env.d.ts'],
        }),
        'packages/a/a.ts': 'export interface A { value?: number }',
        'packages/a/env.d.ts':
          'export {}; declare module "../b/b" { interface Added {} }',
        'packages/b/tsconfig.json': json({
          compilerOptions: { ...compilerOptions, skipLibCheck: false },
          files: ['b.d.ts'],
        }),
        'packages/b/b.d.ts': 'export interface B {}',
      });
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const generated = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        expect(
          JSON.parse(await readFile(generated, 'utf8')).references,
        ).toEqual([]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([
    {
      name: 'TS runtime require',
      extension: 'ts',
      source: 'require("../b/b");',
      references: 0,
    },
    {
      name: 'TS dynamic import does not qualify require',
      extension: 'ts',
      source: 'require("../b/b"); void import("./local");',
      references: 0,
    },
    {
      name: 'JS require',
      extension: 'js',
      source: 'require("../b/b");',
      references: 1,
    },
    {
      name: 'JS shadowed require',
      extension: 'js',
      source:
        '/** @param {(id: string) => unknown} require */\nfunction f(require) { require("../b/b"); }',
      references: 1,
    },
    {
      name: 'import equals',
      extension: 'ts',
      source: 'import b = require("../b/b"); void b;',
      references: 1,
      module: 'Preserve',
    },
    {
      name: 'path directive',
      extension: 'ts',
      source: '/// <reference path="../b/b.ts" />',
      references: 1,
    },
    {
      name: 'noResolve path directive',
      extension: 'ts',
      source: '/// <reference path="../b/b.ts" />',
      references: 0,
      noResolve: true,
    },
    {
      name: 'TS SFC require',
      extension: 'vue',
      language: 'ts',
      source: 'require("../b/b.vue");',
      references: 0,
    },
    {
      name: 'JS SFC require',
      extension: 'vue',
      language: 'js',
      source: 'require("../b/b.vue");',
      references: 1,
    },
    {
      name: 'SFC import',
      extension: 'vue',
      language: 'ts',
      source: 'import B from "../b/b.vue";',
      references: 1,
    },
    {
      name: 'implicit JSX runtime',
      extension: 'tsx',
      source: 'export const view = <div />;',
      jsx: 'react-jsx',
      references: 1,
    },
    {
      name: 'JSON resource outside compiler roots',
      extension: 'ts',
      source: 'import value from "../../metadata.json"; void value;',
      references: 0,
      resolveJsonModule: true,
    },
    {
      name: 'SFC JSON resource outside compiler roots',
      extension: 'vue',
      language: 'ts',
      source: 'import value from "../../metadata.json"; void value;',
      references: 0,
      resolveJsonModule: true,
    },
    {
      name: 'static import',
      extension: 'ts',
      source: 'import "../b/b";',
      references: 1,
    },
    {
      name: 'noResolve input absence',
      extension: 'ts',
      source: 'import "../b/b";',
      references: 0,
      noResolve: true,
    },
  ])('uses Vue compiler obligations for $name', async (scenario) => {
    const files: Record<string, string> = { 'metadata.json': '{"value":1}' };
    for (const name of ['a', 'b']) {
      files[`packages/${name}/tsconfig.json`] = json({
        compilerOptions: {
          composite: true,
          module: scenario.module ?? 'ESNext',
          moduleResolution: 'Bundler',
          target: 'ES2022',
          jsx: scenario.jsx,
          jsxImportSource: scenario.jsx === undefined ? undefined : '../b',
          types: [],
          allowJs: scenario.extension === 'js' || scenario.language === 'js',
          noResolve: scenario.noResolve,
          resolveJsonModule: scenario.resolveJsonModule,
        },
        include: ['*'],
      });
      const code = `${name === 'a' ? scenario.source : ''}\nexport const ${name} = 1;`;
      files[`packages/${name}/${name}.${scenario.extension}`] =
        scenario.extension === 'vue'
          ? `<script lang="${scenario.language}">${code}</script><template><div /></template>`
          : code;
      files[`packages/${name}/env.d.ts`] =
        'declare function require(id: string): unknown;';
      files[`packages/${name}/local.ts`] = 'export const local = 1;';
    }
    if (scenario.jsx !== undefined)
      files['packages/b/jsx-runtime.ts'] =
        'export namespace JSX { export interface IntrinsicElements { div: {} } } export const jsx = () => null; export const jsxs = jsx;';
    const fixture = await createFixture(files);
    fixture.config.scope!.checkers = {
      'vue-tsc': { include: ['packages/*/tsconfig.json'] },
    };
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(
        new Set(
          graph.dependencyEdges.map((edge) =>
            JSON.stringify([edge.fromConfigPath, edge.toConfigPath]),
          ),
        ).size,
      ).toBe(scenario.references);
      const generated = graph.sourceToDts
        .get('vue-tsc')!
        .get(fixture.path('packages/a/tsconfig.json'))!;
      expect(
        JSON.parse(await readFile(generated, 'utf8')).references,
      ).toHaveLength(scenario.references);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['static', 'implicit'] as const)(
    'rejects a final %s reference cycle before materialization',
    async (kind) => {
      const files: Record<string, string> = {};
      for (const name of ['a', 'b']) {
        const other = name === 'a' ? 'b' : 'a';
        files[`packages/${name}/tsconfig.json`] = json({
          compilerOptions: {
            composite: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            target: 'ES2022',
            types: [],
          },
          include: ['*.ts'],
          ...(kind === 'implicit' && {
            liminaOptions: {
              implicitRefs: [
                {
                  path: `../${other}/tsconfig.json`,
                  reason: 'Fixture explicit relationship',
                },
              ],
            },
          }),
        });
        files[`packages/${name}/${name}.ts`] =
          `${kind === 'static' ? `import "../${other}/${other}";` : ''} export const ${name} = 1;`;
      }
      const fixture = await createFixture(files);
      try {
        await expect(
          prepareGeneratedTsconfigGraph(fixture.config),
        ).rejects.toMatchObject({
          issues: expect.arrayContaining([
            expect.objectContaining({
              checkerName: 'tsc',
              code: 'LIMINA_GRAPH_REFERENCE_CYCLE',
              filePath:
                '.limina/tsconfig/checkers/tsc/projects/packages/a/tsconfig.dts.json',
              reason: 'TypeScript project references must be acyclic.',
            }),
          ]),
        });
        expect(existsSync(fixture.path('.limina/tsconfig'))).toBe(false);
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

describe('checker-neutral declaration governance', () => {
  it.each(
    ['tsc', 'vue-tsc'].flatMap((checker) =>
      [false, true].map((differs) => ({ checker, differs })),
    ),
  )(
    'uses the selected provider for nested declaration requests ($checker, differs=$differs)',
    async ({ checker, differs }) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
      };
      const aConfig = {
        compilerOptions,
        files: [checker === 'tsc' ? 'main.ts' : 'App.vue'],
        liminaOptions: {
          declarationContexts: [
            { file: '../shared/api.d.ts', config: '../d/tsconfig.json' },
          ],
        },
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          ...aConfig,
          references: [{ path: '../b' }, { path: '../d' }],
        }),
        'packages/a/main.ts':
          'import type { Nested } from "../b/entry"; import type { Api } from "../shared/api"; let nested: Nested; let api: Api;',
        'packages/a/App.vue':
          '<script setup lang="ts">import type { Nested } from "../b/entry"; import type { Api } from "../shared/api"; let nested: Nested; let api: Api;</script>',
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { dep: ['../values/left.d.ts'] },
          },
          files: ['entry.d.ts', '../shared/api.d.ts'],
        }),
        'packages/d/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { dep: [`../values/${differs ? 'right' : 'left'}.d.ts`] },
          },
          files: ['../shared/api.d.ts'],
        }),
        'packages/b/entry.d.ts':
          'export type { Api as Nested } from "../shared/api";',
        'packages/shared/api.d.ts':
          'import type { Model } from "dep"; export type Api = Model;',
        'packages/values/left.d.ts': 'export interface Model { value: number }',
        'packages/values/right.d.ts':
          'export interface Model { value: number }',
      });
      fixture.config.scope!.checkers = {
        [checker]: { include: ['packages/*/tsconfig.json'] },
      };
      try {
        // Different Compiler keys must remain distinct even for one inode.
        await rm(fixture.path('packages/values/right.d.ts'));
        await link(
          fixture.path('packages/values/left.d.ts'),
          fixture.path('packages/values/right.d.ts'),
        );
        const a = fixture.path('packages/a/tsconfig.json');
        const bin = requireFromTest.resolve(
          checker === 'tsc' ? 'typescript/bin/tsc' : 'vue-tsc/bin/vue-tsc.js',
        );
        // Both spellings typecheck. The generated consumer must still retain
        // the actual selected provider's lexical target.
        await execFileAsync(
          process.execPath,
          [bin, '-b', a, '--pretty', 'false'],
          {
            cwd: fixture.rootDir,
          },
        );
        await writeText(a, json(aConfig));
        const preparation = prepareGeneratedTsconfigGraph(fixture.config);
        const graph = await preparation;
        expect(graph.dependencyAnalysis!.declarationValidation!.state).toBe(
          'admitted',
        );
        const receipt =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (candidate) => candidate.sourceConfig === a,
          )!;
        expect(receipt.mappings).toContainEqual(
          expect.objectContaining({
            file: fixture.path('packages/shared/api.d.ts'),
            sourceConfig: fixture.path('packages/d/tsconfig.json'),
            loaded: true,
          }),
        );
        expect(receipt.requests).toContainEqual(
          expect.objectContaining({
            file: fixture.path('packages/shared/api.d.ts'),
            specifier: 'dep',
            target: fixture.path(
              `packages/values/${differs ? 'right' : 'left'}.d.ts`,
            ),
          }),
        );
        await execFileAsync(
          process.execPath,
          [
            bin,
            '-b',
            graph.sourceToDts.get(checker)!.get(a)!,
            '--pretty',
            'false',
          ],
          {
            cwd: fixture.rootDir,
          },
        );
      } finally {
        await fixture.cleanup();
      }
    },
    60_000,
  );
  it.each([
    'unused',
    'private-consumption',
    'local-root',
    'selected',
    'conflicting',
  ] as const)(
    'requires a shared root context and validates the actual Vue mapping (%s)',
    async (variant) => {
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
      };
      const isSelected = variant === 'selected' || variant === 'conflicting';
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files:
            variant === 'local-root' ? ['App.vue', 'local.d.ts'] : ['App.vue'],
          ...(isSelected && {
            liminaOptions: {
              declarationContexts: [
                {
                  file: '../shared/api.d.ts',
                  config:
                    variant === 'selected'
                      ? '../d/tsconfig.json'
                      : '../b/tsconfig.json',
                },
              ],
            },
          }),
        }),
        'packages/a/App.vue': `<script setup lang="ts">import { b } from "../b/model"; import { d } from "../d/model"; ${isSelected ? 'import type { Api } from "../shared/api"; let api: Api;' : ''} ${variant === 'conflicting' ? 'import type { Side } from "../d/side"; let side: Side;' : ''} let value = b + d;</script>`,
        'packages/a/local.d.ts': 'export interface Local {}',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['model.ts', '../shared/api.d.ts'],
        }),
        'packages/d/tsconfig.json': json({
          compilerOptions,
          files: [
            'model.ts',
            '../shared/api.d.ts',
            ...(variant === 'conflicting' ? ['side.d.ts'] : []),
          ],
        }),
        'packages/d/side.d.ts': 'export interface Side {}',
        'packages/b/model.ts': `${variant === 'private-consumption' ? 'import type { Api } from "../shared/api";' : ''} export const b = 1;`,
        'packages/d/model.ts': `${variant === 'private-consumption' ? 'import type { Api } from "../shared/api";' : ''} export const d = 2;`,
        'packages/shared/api.d.ts': 'export interface Api { value: number }',
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };
      try {
        const preparation = prepareGeneratedTsconfigGraph(fixture.config);
        if (!isSelected) {
          await expect(preparation).rejects.toThrow(
            'Choose a declaration context',
          );
          return;
        }
        if (variant === 'conflicting') {
          await expect(preparation).rejects.toThrow(
            'Declaration context mismatch',
          );
          return;
        }
        const graph = await preparation;
        const a = fixture.path('packages/a/tsconfig.json');
        expect(
          [
            ...new Set(
              graph.dependencyEdges
                .filter((edge) => edge.fromConfigPath === a)
                .map((edge) => edge.toConfigPath),
            ),
          ].sort(compareCodeUnits),
        ).toEqual([
          fixture.path('packages/b/tsconfig.json'),
          fixture.path('packages/d/tsconfig.json'),
        ]);
        expect(graph.dependencyAnalysis!.declarationValidation!.state).toBe(
          'admitted',
        );
        const choices = graph.dependencyAnalysis!.declarationContexts!.filter(
          (decision) => decision.consumerConfig === a,
        );
        expect(
          choices.filter((decision) => decision.kind === 'consumption'),
        ).toHaveLength(isSelected ? 1 : 0);
        if (isSelected) {
          const receipt =
            graph.dependencyAnalysis!.declarationValidation!.receipts.find(
              (entry) => entry.sourceConfig === a,
            )!;
          expect(receipt.mappings).toContainEqual(
            expect.objectContaining({
              file: fixture.path('packages/shared/api.d.ts'),
              sourceConfig: fixture.path('packages/d/tsconfig.json'),
              loaded: true,
            }),
          );
        }
        await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
            '-b',
            graph.sourceToDts.get('vue-tsc')!.get(a)!,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
      } finally {
        await fixture.cleanup();
      }
    },
    60_000,
  );
  it.each([
    { kind: 'path', noResolve: false },
    { kind: 'path', noResolve: true },
    { kind: 'types', noResolve: false },
    { kind: 'types', noResolve: true },
  ])(
    'distinguishes suppressed declaration $kind directives with noResolve=$noResolve',
    async ({ kind, noResolve }) => {
      const targetName = kind === 'path' ? 'model.ts' : 'model.d.ts';
      const specifier = `../c/${targetName}`;
      const channel = kind === 'path' ? 'path-directive' : 'type-directive';
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
      };
      const fixture = await createFixture({
        'packages/b/tsconfig.json': json({
          compilerOptions: { ...compilerOptions, noResolve },
          files: ['api.d.ts'],
        }),
        'packages/b/api.d.ts': `/// <reference ${kind}="${specifier}"/>\nexport interface Api {}`,
        'packages/c/tsconfig.json': json({
          compilerOptions,
          files: [targetName],
        }),
        [`packages/c/${targetName}`]: 'export interface Model {}',
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };
      const manager = new VueSemanticContextManager();
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const source = fixture.path('packages/b/tsconfig.json');
        const context = manager.acquire(
          graph.governedSources.get('vue-tsc')!.get(source)!.context
            .vueSemanticIdentity!,
        );
        const candidate =
          graph.dependencyAnalysis!.declarationValidation!.receipts.find(
            (receipt) => receipt.sourceConfig === source,
          )!;
        const sourceTarget = fixture.path(`packages/c/${targetName}`);
        const sourceRequests = collectVueRequestInventory(context).requests;
        const sourceState = noResolve ? 'suppressed' : 'resolved';
        expect(
          sourceRequests.filter((request) => request.channel === channel),
        ).toEqual([
          expect.objectContaining({
            specifier,
            resolutionState: sourceState,
            target: noResolve ? null : sourceTarget,
          }),
        ]);
        const hasRedirectedPath = !noResolve && kind === 'path';
        expect(
          candidate.requests.filter((request) => request.channel === channel),
        ).toEqual([
          expect.objectContaining({
            specifier,
            resolutionState: hasRedirectedPath ? 'unresolved' : sourceState,
            target: noResolve || hasRedirectedPath ? null : sourceTarget,
            ...(hasRedirectedPath && {
              referencedPathInput: sourceTarget,
              inputEffect: 'implementation-reference',
            }),
          }),
        ]);
        const bin = requireFromTest.resolve('vue-tsc/bin/vue-tsc.js');
        const listed = await execFileAsync(
          process.execPath,
          [bin, '-p', source, '--listFilesOnly', '--pretty', 'false'],
          { cwd: fixture.rootDir },
        );
        expect(
          listed.stdout
            .trim()
            .split(/\r?\n/)
            .map(toPortablePath)
            .includes(fixture.path(`packages/c/${targetName}`)),
        ).toBe(!noResolve);
        const target = graph.sourceToDts.get('vue-tsc')!.get(source)!;
        await execFileAsync(
          process.execPath,
          [bin, '-b', target, '--pretty', 'false'],
          { cwd: fixture.rootDir },
        );
      } finally {
        manager.dispose();
        await fixture.cleanup();
      }
    },
    60_000,
  );
  it('keeps custom-plugin declaration delegation unavailable after a successful Vue checker control', async () => {
    const compilerOptions = {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      types: [],
    };
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({ compilerOptions, files: ['App.vue'] }),
      'packages/a/App.vue':
        '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
      'packages/b/tsconfig.json': json({
        compilerOptions,
        files: ['api.d.ts'],
        vueCompilerOptions: { plugins: ['./plugin.cjs'] },
      }),
      'packages/b/plugin.cjs': 'module.exports = () => ({version: 2.2});',
      'packages/b/api.d.ts': 'export interface Model { value: number }',
    });
    fixture.config.scope!.checkers = {
      'vue-tsc': { include: ['packages/*/tsconfig.json'] },
    };
    try {
      await execFileAsync(
        process.execPath,
        [
          requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          '-p',
          fixture.path('packages/b/tsconfig.json'),
          '--noEmit',
          '--pretty',
          'false',
        ],
        { cwd: fixture.rootDir },
      );
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow('custom plugins lacks input provenance qualification');
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);
  it.each([
    'typescript',
    'vue',
    'retained',
    'path',
    'automatic',
    'environment',
  ])(
    'delegates %s declaration requests with an actual Vue build',
    async (kind) => {
      const isButton = kind === 'vue';
      const compilerOptions = {
        composite: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        types: [],
        skipLibCheck: false,
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions:
            kind === 'automatic'
              ? { ...compilerOptions, types: ['../b/api'] }
              : compilerOptions,
          files: ['App.vue'],
        }),
        'packages/a/App.vue':
          kind === 'automatic'
            ? '<script setup lang="ts">let value: AuditModel;</script>'
            : '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: isButton ? ['api.d.ts', 'Button.vue'] : ['api.d.ts'],
        }),
        'packages/b/api.d.ts': isButton
          ? 'import Button from "./Button.vue"; export type Model = typeof Button;'
          : kind === 'retained'
            ? 'export type { Model } from "./internal";'
            : kind === 'path'
              ? '/// <reference path="../c/model.ts"/>\nexport interface Model {}'
              : kind === 'automatic'
                ? 'import type { Model } from "../c/model"; declare global { type AuditModel = Model; }'
                : kind === 'environment'
                  ? '/// <reference types="fixture-type" />\nexport type { Model } from "../c/model";'
                  : 'export type { Model } from "../c/model";',
        'node_modules/@types/fixture-type/package.json': json({
          name: '@types/fixture-type',
          version: '1.0.0',
          types: 'index.d.ts',
          type: 'commonjs',
        }),
        'node_modules/@types/fixture-type/index.d.ts':
          'declare module "fixture-own" { export const value: number; } declare module "node:fixture-own" { export * from "fixture-own"; }',
        'packages/b/internal.d.ts': 'export type { Model } from "../c/model";',
        'packages/b/Button.vue':
          '<script setup lang="ts">defineProps<{label: string}>();</script>',
        'packages/c/tsconfig.json': json({
          compilerOptions,
          files: ['model.ts'],
        }),
        'packages/c/model.ts': 'export interface Model { value: number }',
      });
      fixture.config.scope!.checkers = {
        'vue-tsc': { include: ['packages/*/tsconfig.json'] },
      };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const a = fixture.path('packages/a/tsconfig.json');
        const b = fixture.path('packages/b/tsconfig.json');
        const c = fixture.path('packages/c/tsconfig.json');
        expect(
          graph.dependencyEdges
            .filter((edge) => edge.fromConfigPath === a)
            .map((edge) => edge.toConfigPath),
        ).toEqual([b]);
        expect(
          graph.dependencyEdges.some(
            (edge) => edge.fromConfigPath === b && edge.toConfigPath === c,
          ),
        ).toBe(!isButton);
        const validation = graph.dependencyAnalysis!.declarationValidation!;
        expect(validation.state).toBe('admitted');
        const target = graph.sourceToDts.get('vue-tsc')!.get(a)!;
        const built = await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
            '-b',
            target,
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        expect(built.stderr).toBe('');
        const receipt = validation.receipts.find(
          (item) => item.sourceConfig === a,
        )!;
        expect(
          receipt.mappings.some(
            (item) =>
              item.file === fixture.path('packages/b/api.d.ts') &&
              item.sourceConfig === b &&
              item.loaded,
          ),
        ).toBe(true);
        const child =
          kind === 'retained'
            ? 'packages/b/internal.d.ts'
            : 'packages/b/api.d.ts';
        if (isButton) {
          const mapping = receipt.referenceMappings.find(
            (item) => item.file === fixture.path('packages/b/Button.vue'),
          )!;
          expect(mapping.referenceConfig).toBe(
            graph.sourceToDts.get('vue-tsc')!.get(b),
          );
          expect(mapping.declarationOutput?.endsWith('/Button.vue.d.ts')).toBe(
            true,
          );
          expect(existsSync(mapping.declarationOutput!)).toBe(true);
        } else
          expect(
            receipt.requests.some(
              (item) =>
                item.file === fixture.path(child) &&
                (item.referencedPathInput ?? item.target) ===
                  fixture.path('packages/c/model.ts'),
            ),
          ).toBe(true);
      } finally {
        await fixture.cleanup();
      }
    },
    60_000,
  );
  it('rejects an implementation reached through a retained Vue declaration without a reference', async () => {
    const compilerOptions = {
      composite: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      types: [],
    };
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...compilerOptions,
          paths: { model: ['../d/model.ts'] },
        },
        files: ['App.vue'],
      }),
      'packages/a/App.vue':
        '<script setup lang="ts">import type { Model } from "../b/api"; let value: Model;</script>',
      'packages/b/tsconfig.json': json({
        compilerOptions: {
          ...compilerOptions,
          paths: { model: ['../c/model.ts'] },
        },
        files: ['api.d.ts'],
      }),
      'packages/b/api.d.ts': 'export type { Model } from "./internal";',
      'packages/b/internal.d.ts': 'export type { Model } from "model";',
      'packages/c/tsconfig.json': json({
        compilerOptions,
        files: ['model.ts'],
      }),
      'packages/c/model.ts': 'export interface Model { fromC: number }',
      'packages/d/tsconfig.json': json({
        compilerOptions,
        files: ['model.ts'],
      }),
      'packages/d/model.ts': 'export interface Model { fromD: number }',
    });
    fixture.config.scope!.checkers = {
      'vue-tsc': { include: ['packages/*/tsconfig.json'] },
    };
    try {
      await expect(
        prepareGeneratedTsconfigGraph(fixture.config),
      ).rejects.toThrow(
        'Unproved necessary compilation relation from declaration consumer',
      );
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);
});

describe('declaration consumer frontier', () => {
  it.each([
    'cold implicitRefs',
    'warm implicitRefs',
    'sibling import',
    'no provider reference',
  ] as const)(
    'admits an uncovered declaration path only with a reachable provider (%s)',
    async (reference) => {
      const compilerOptions = {
        composite: true,
        lib: ['es5'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        target: 'ES2022',
        types: [],
      };
      const isWarm = reference === 'warm implicitRefs';
      const main = `${reference === 'sibling import' ? 'import "../x/other.js";\n' : ''}import { get } from "../b/public.js";\n`;
      const source = `${main}export const result = get();`;
      const fixture = await createFixture({
        'packages/a/package.json': json({
          name: 'a',
          private: true,
          type: 'module',
        }),
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { route: ['../b/path.d.ts'] },
          },
          files: ['main.ts'],
          ...((reference === 'cold implicitRefs' || isWarm) && {
            liminaOptions: {
              implicitRefs: [
                {
                  path: '../x/tsconfig.json',
                  reason: 'Require X declarations',
                },
              ],
            },
          }),
        }),
        'packages/a/main.ts': isWarm
          ? `import "../x/input.js";\n${main}export const seed = get();`
          : source,
        'packages/b/package.json': json({
          name: 'b',
          private: true,
          type: 'module',
        }),
        'packages/b/tsconfig.json': json({
          compilerOptions: {
            ...compilerOptions,
            paths: { route: ['./leaf.d.ts'] },
          },
          files: ['public.d.ts'],
        }),
        'packages/b/public.d.ts': 'export { get } from "./middle.js";',
        'packages/b/middle.d.ts': 'export { get } from "route";',
        'packages/b/leaf.d.ts': 'export declare function get(): "leaf";',
        'packages/b/path.d.ts':
          '/// <reference path="../x/input.ts" />\nexport declare function get(): FromX;',
        'packages/x/package.json': json({
          name: 'x',
          private: true,
          type: 'module',
        }),
        'packages/x/tsconfig.json': json({
          compilerOptions,
          files: ['input.ts', 'other.ts'],
        }),
        'packages/x/input.ts':
          'declare global { type FromX = "path-provider"; }\nexport {};',
        'packages/x/other.ts': 'export const other = 1;',
      });
      const consumerOutput = fixture.path(
        '.limina/dts/checkers/tsc/packages/a/tsconfig.json/main.d.ts',
      );
      const buildConsumer = async () => {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const consumer = graph.sourceToDts
          .get('tsc')!
          .get(fixture.path('packages/a/tsconfig.json'))!;
        await execFileAsync(
          process.execPath,
          [requireFromTest.resolve('typescript/bin/tsc'), '-b', consumer],
          { cwd: fixture.rootDir },
        );
      };
      try {
        if (reference === 'no provider reference') {
          const target = fixture.path('packages/x/input.ts');
          const consumer = fixture.path(
            '.limina/tsconfig/checkers/tsc/projects/packages/a/tsconfig.dts.json',
          );
          await expect(
            prepareGeneratedTsconfigGraph(fixture.config),
          ).rejects.toThrow(
            `Unproved necessary compilation relation from declaration consumer: ${target}; consumer: ${consumer}.`,
          );
          return;
        }
        if (isWarm) {
          await buildConsumer();
          const providerOutput = fixture.path(
            '.limina/dts/checkers/tsc/packages/x/tsconfig.json/input.d.ts',
          );
          expect(await readFile(providerOutput, 'utf8')).toContain(
            'type FromX = "path-provider";',
          );
          expect(await readFile(consumerOutput, 'utf8')).toContain(
            'export declare const seed: "path-provider";',
          );
          await writeText(fixture.path('packages/a/main.ts'), source);
        }
        await buildConsumer();
        expect(await readFile(consumerOutput, 'utf8')).toContain(
          'export declare const result: "path-provider";',
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('emits different conditional exports from one uncovered declaration in two consumers', async () => {
    const common = {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      target: 'ES2022',
      types: [],
      lib: ['es5'],
    };
    const source =
      'import { get } from "../b/public.mjs"; export const result = get();';
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          ...common,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        files: ['main.mts'],
      }),
      'packages/c/tsconfig.json': json({
        compilerOptions: common,
        files: ['main.mts'],
      }),
      'packages/b/tsconfig.json': json({
        compilerOptions: common,
        files: ['public.d.mts'],
      }),
      'packages/b/package.json': json({ name: 'provider', type: 'commonjs' }),
      'packages/b/public.d.mts': 'export { get } from "./helper.js";',
      'packages/b/helper.d.ts': 'export { get } from "conditions";',
      'packages/a/main.mts': source,
      'packages/c/main.mts': source,
      'node_modules/conditions/package.json': json({
        name: 'conditions',
        exports: {
          import: { types: './import.d.mts' },
          require: { types: './require.d.cts' },
        },
      }),
      'node_modules/conditions/import.d.mts':
        'export declare function get(): "imported";',
      'node_modules/conditions/require.d.cts':
        'export declare function get(): "required";',
    });
    try {
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(
        ts
          .createSolutionBuilder(
            ts.createSolutionBuilderHost(ts.sys),
            graph.checkerEntries.values().toArray(),
            {},
          )
          .build(),
      ).toBe(0);
      for (const [relative, expected] of [
        ['a', 'required'],
        ['c', 'imported'],
      ] as const) {
        const sourceConfig = fixture.path(`packages/${relative}/tsconfig.json`);
        const config = graph.sourceToDts.get('tsc')!.get(sourceConfig)!;
        const parsed = parseProject(fixture.config, config);
        const declaration = ts
          .getOutputFileNames(
            { ...parsed, errors: [] },
            fixture.path(`packages/${relative}/main.mts`),
            !ts.sys.useCaseSensitiveFileNames,
          )
          .find((file) => file.endsWith('.d.mts'))!;
        expect(await readFile(declaration, 'utf8')).toContain(
          `result: "${expected}"`,
        );
      }
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it.each(['module', 'library'] as const)(
    'rejects an unbound implementation reached through a new uncovered %s request with skipLibCheck',
    async (channel) => {
      const common = {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2022',
        types: [],
        lib: ['es5'],
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            ...common,
            skipLibCheck: true,
            libReplacement: channel === 'library',
            paths: {
              route: [`../b/${channel === 'library' ? 'leaf' : 'next'}.d.ts`],
              terminal: ['../x/input.ts'],
            },
          },
          files: ['main.ts'],
        }),
        'packages/a/main.ts':
          'import { get } from "../b/public"; export const result = get();',
        'packages/b/tsconfig.json': json({
          compilerOptions: { ...common, paths: { route: ['../b/leaf.d.ts'] } },
          files: ['public.d.ts'],
        }),
        'packages/b/public.d.ts': 'export { get } from "./middle";',
        'packages/b/middle.d.ts': `${channel === 'library' ? '/// <reference lib="es2020" />\n' : ''}export { get } from "route";`,
        'packages/b/leaf.d.ts': 'export declare function get(): "leaf";',
        ...(channel === 'library'
          ? {
              'node_modules/@typescript/lib-es2020/package.json': json({
                name: '@typescript/lib-es2020',
                version: '1.0.0',
                types: 'index.d.ts',
              }),
              'node_modules/@typescript/lib-es2020/index.d.ts':
                'export { get } from "terminal";',
            }
          : { 'packages/b/next.d.ts': 'export { get } from "terminal";' }),
        'packages/x/tsconfig.json': json({
          compilerOptions: common,
          files: ['input.ts'],
        }),
        'packages/x/input.ts':
          'export function get(): "implementation" { return "implementation"; }',
      });
      try {
        await expect(
          prepareGeneratedTsconfigGraph(fixture.config),
        ).rejects.toThrow(
          'Unproved necessary compilation relation from declaration consumer',
        );
        expect(existsSync(fixture.path('packages/x/input.d.ts'))).toBe(false);
      } finally {
        await fixture.cleanup();
      }
    },
    60_000,
  );
});

it.each(['missing', 'listed', 'declaration', 'noResolve'])(
  'qualifies local type implementation membership: %s',
  async (variant) => {
    const extension = variant === 'declaration' ? 'd.ts' : 'ts';
    const fixture = await createFixture({
      'package.json': json({
        name: 'root',
        private: true,
        type: 'commonjs',
        types: `./env/env.${extension}`,
      }),
      'src/tsconfig.json': json({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          types: [],
          rootDir: '..',
          noResolve: variant === 'noResolve',
        },
        files: ['main.ts', ...(variant === 'listed' ? ['../env/env.ts'] : [])],
      }),
      'src/main.ts': '/// <reference types="../" />\nexport const value=1;',
      [`env/env.${extension}`]: 'export interface Env {}',
    });
    fixture.config.scope!.checkers = {
      tsc: { include: ['src/tsconfig.json'] },
    };
    try {
      if (variant === 'missing') {
        await expect(
          prepareGeneratedTsconfigGraph(fixture.config),
        ).rejects.toThrow('Unproved necessary compilation relation');
      } else {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(
          ts
            .createSolutionBuilder(
              ts.createSolutionBuilderHost(ts.sys),
              graph.checkerEntries.values().toArray(),
              { force: true },
            )
            .build(),
        ).toBe(0);
      }
    } finally {
      await fixture.cleanup();
    }
  },
);

it.each([
  'divergent',
  'equivalent',
  'no-match',
  'relative',
  'nested-package',
  'exports',
])(
  'preserves host-selected typesVersions branches for tsgo: %s',
  async (variant) => {
    const fixture = await createFixture({
      'packages/a/package.json': json({ name: 'a', private: true }),
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
          types: [],
          paths: { shared: ['../shared'] },
        },
        files: ['main.ts'],
      }),
      'packages/a/main.ts': `import {value} from "${variant === 'relative' ? '../shared' : ['nested-package', 'exports'].includes(variant) ? 'versioned/sub' : 'shared'}"; export const result=value;`,
      'packages/shared/package.json': json({
        name: 'shared',
        private: true,
        types: 'v6.ts',
        typesVersions:
          variant === 'no-match'
            ? { '>=6.1': { '*': ['v7.ts'] } }
            : {
                '>=6.1': {
                  '*': [variant === 'equivalent' ? 'v6.ts' : 'v7.ts'],
                },
                '*': { '*': ['v6.ts'] },
              },
      }),
      'packages/shared/tsconfig.json': json({
        files: [],
        references: [
          { path: './tsconfig.v6.json' },
          { path: './tsconfig.v7.json' },
        ],
      }),
      ...Object.fromEntries(
        ['v6', 'v7'].flatMap((v) => [
          [`packages/shared/${v}.ts`, 'export const value=1;'],
          [
            `packages/shared/tsconfig.${v}.json`,
            json({
              compilerOptions: {
                module: 'ESNext',
                moduleResolution: 'Bundler',
                noEmit: true,
                types: [],
              },
              files: [`${v}.ts`],
            }),
          ],
        ]),
      ),
    });
    if (['nested-package', 'exports'].includes(variant)) {
      await writeText(
        fixture.path('node_modules/versioned/package.json'),
        json({
          name: 'versioned',
          typesVersions: { '*': { '*': ['same.d.ts'] } },
          ...(variant === 'exports' && {
            exports: { './sub': './stable.d.ts' },
          }),
        }),
      );
      await writeText(
        fixture.path('node_modules/versioned/stable.d.ts'),
        'export declare const value: number;',
      );
      await writeText(
        fixture.path('node_modules/versioned/sub/package.json'),
        json({
          types: 'v6.d.ts',
          typesVersions: {
            '>=6.1': { '*': ['v7.d.ts'] },
            '*': { '*': ['v6.d.ts'] },
          },
        }),
      );
      for (const version of ['v6', 'v7'])
        await writeText(
          fixture.path(`node_modules/versioned/sub/${version}.d.ts`),
          'export declare const value: number;',
        );
    }
    fixture.config.scope!.checkers = {
      tsgo: { include: ['packages/**/tsconfig.json'] },
    };
    try {
      await linkInstalledPackage({
        installedName: '@typescript/native-preview',
        packageName: '@typescript/native-preview',
        rootDir: fixture.rootDir,
      });
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      expect(
        graph.dependencyEdges.map((edge) => [
          edge.fromConfigPath,
          edge.toConfigPath,
        ]),
      ).toEqual(
        ['nested-package', 'exports'].includes(variant)
          ? []
          : [
              [
                fixture.path('packages/a/tsconfig.json'),
                fixture.path('packages/shared/tsconfig.v6.json'),
              ],
            ],
      );
    } finally {
      await fixture.cleanup();
    }
  },
);

describe('declaration compiler path identity', () => {
  it.skipIf(ts.sys.useCaseSensitiveFileNames).each(['tsc', 'vue-tsc'] as const)(
    'compares delegated paths by the actual %s Host key while retaining spelling',
    async (checker) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: [],
        skipDefaultLibCheck: true,
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files: ['main.ts'],
        }),
        'packages/a/main.ts':
          'import type {Value} from "../b/DECLARATIONS/API.js"; export const value: Value = 1;',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['declarations/api.d.ts'],
        }),
        'packages/b/declarations/api.d.ts':
          'export type {Value} from "./model.js";',
        'packages/b/declarations/model.d.ts':
          'export type {Value} from "./leaf.js";',
        'packages/b/declarations/leaf.d.ts': 'export type Value = number;',
      });
      fixture.config.scope!.checkers = {
        [checker]: { include: ['packages/*/tsconfig.json'] },
      };
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const validation = graph.dependencyAnalysis!.declarationValidation!;
        expect(validation.state, validation.diagnostics.join('\n')).toBe(
          'admitted',
        );
        const a = fixture.path('packages/a/tsconfig.json');
        const b = fixture.path('packages/b/tsconfig.json');
        const consumer = validation.receipts.find(
          (item) => item.sourceConfig === a,
        )!;
        const owner = validation.receipts.find(
          (item) => item.sourceConfig === b,
        )!;
        expect(consumer.mappings).toContainEqual(
          expect.objectContaining({
            file: fixture.path('packages/b/DECLARATIONS/API.d.ts'),
            sourceConfig: b,
            loaded: true,
          }),
        );
        for (const [receipt, directory, entry] of [
          [consumer, 'DECLARATIONS', 'API'],
          [owner, 'declarations', 'api'],
        ] as const) {
          const requests = [
            {
              file: fixture.path(`packages/b/${directory}/${entry}.d.ts`),
              target: fixture.path(`packages/b/${directory}/model.d.ts`),
              specifier: './model.js',
            },
            {
              file: fixture.path(`packages/b/${directory}/model.d.ts`),
              target: fixture.path(`packages/b/${directory}/leaf.d.ts`),
              specifier: './leaf.js',
            },
          ];
          for (const request of requests)
            expect(receipt.requests).toContainEqual(
              expect.objectContaining(request),
            );
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['tsc', 'vue-tsc'] as const)(
    'admits an uncovered consumer alias through the real %s candidate',
    async (checker) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: [],
        skipDefaultLibCheck: true,
      };
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files: ['main.ts', 'root.d.ts'],
        }),
        'packages/a/main.ts':
          'import type {Value} from "./root.js"; export const value: Value = 1;',
        'packages/a/root.d.ts': 'export type {Value} from "../real/api.js";',
        'packages/b/tsconfig.json': json({
          compilerOptions,
          files: ['alias/api.d.ts'],
        }),
        'packages/real/api.d.ts': 'export type Value = number;',
      });
      fixture.config.scope!.checkers = {
        [checker]: { include: ['packages/*/tsconfig.json'] },
      };
      try {
        await symlink(
          fixture.path('packages/real'),
          fixture.path('packages/b/alias'),
          'junction',
        );
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        const a = fixture.path('packages/a/tsconfig.json');
        const b = fixture.path('packages/b/tsconfig.json');
        const real = fixture.path('packages/real/api.d.ts');
        expect(
          graph.dependencyEdges.some(
            (edge) => edge.fromConfigPath === a && edge.toConfigPath === b,
          ),
        ).toBe(false);
        expect(
          graph.dependencyAnalysis!.declarationContexts!.some(
            (decision) => decision.file.lexicalPath === real,
          ),
        ).toBe(false);
        const validation = graph.dependencyAnalysis!.declarationValidation!;
        expect(validation.state, validation.diagnostics.join('\n')).toBe(
          'admitted',
        );
        const receipt = validation.receipts.find(
          (item) => item.sourceConfig === a,
        )!;
        expect(
          receipt.requests.some((request) => request.target === real),
        ).toBe(true);
        const target = graph.sourceToDts.get(checker)!.get(a)!;
        const build = await execFileAsync(
          process.execPath,
          [
            requireFromTest.resolve(
              checker === 'tsc'
                ? 'typescript/bin/tsc'
                : 'vue-tsc/bin/vue-tsc.js',
            ),
            '--build',
            target,
            '--force',
            '--pretty',
            'false',
          ],
          { cwd: fixture.rootDir },
        );
        expect(build.stderr).toBe('');
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('does not substitute another request Coverage sharing the same physical target', async () => {
    const compilerOptions = {
      composite: true,
      declaration: true,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      types: [],
      noLib: true,
    };
    const fixture = await createFixture({
      'packages/a/tsconfig.json': json({ compilerOptions, files: ['main.ts'] }),
      'packages/a/main.ts':
        'import {value as a} from "../b/real/value.js"; import {value as b} from "../b/alias/value.js"; export const sum = a+b;',
      'packages/b/tsconfig.json': json({
        compilerOptions,
        files: ['real/value.ts', 'alias/value.ts'],
      }),
      'packages/b/real/value.ts': 'export const value=1;',
    });
    try {
      await symlink(
        fixture.path('packages/b/real'),
        fixture.path('packages/b/alias'),
        'junction',
      );
      const graph = await prepareGeneratedTsconfigGraph(fixture.config);
      const analysis = graph.dependencyAnalysis!;
      const a = fixture.path('packages/a/tsconfig.json');
      const b = fixture.path('packages/b/tsconfig.json');
      const snapshot = analysis
        .nativeEvidence!.map(observed)
        .find((entry) =>
          entry.snapshot.contexts.some(
            (context) =>
              context.inputs.sourceConfig === a &&
              context.authority.phase === 'locked',
          ),
        )!.snapshot;
      const obligations = snapshot.obligations.filter(
        (item) => item.targetConfigId === b,
      );
      expect(obligations.length).toBeGreaterThan(0);
      for (const obligation of obligations) {
        const own = snapshot.resolutions
          .filter((resolution) =>
            obligation.requestIds.includes(resolution.requestId),
          )
          .map((resolution) => resolution.target!);
        const projected = projectCompilationPrerequisite(
          snapshot,
          obligation,
          analysis.candidate!,
        );
        expect(projected).toBeDefined();
        expect(projected!.targetIdentities).toEqual(own);
        expect(
          projected!.coverage.map((coverage) => coverage.target.lexicalPath),
        ).toEqual(own.map((target) => target.lexicalPath));
        const missing = {
          ...snapshot,
          coverage: snapshot.coverage.filter(
            (coverage) => coverage.target.lexicalPath !== own[0]!.lexicalPath,
          ),
        };
        expect(
          projectCompilationPrerequisite(
            missing,
            obligation,
            analysis.candidate!,
          ),
        ).toBeUndefined();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it
    .skipIf(ts.sys.useCaseSensitiveFileNames)
    .each([
      'module',
      'path',
      'json-module',
      'json-path',
      'json-transitive',
      'json-outputs',
    ] as const)(
    'matches case-variant consumer roots and listed JSON inputs by compiler host policy (%s)',
    async (variant) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        resolveJsonModule: true,
        forceConsistentCasingInFileNames: false,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        types: [],
      };
      const isJsonPath = variant === 'json-path';
      const jsonFile = isJsonPath ? 'src/Data.JSON' : 'src/Data.json';
      const isJson = variant.startsWith('json-');
      const files: Record<string, string> = {
        'packages/a/tsconfig.json': json({
          compilerOptions,
          files: ['src/index.ts', isJson ? jsonFile : 'src/Foo.ts'],
          ...(variant === 'json-outputs' && {
            liminaOptions: {
              outputs: { rootDir: './src', outDir: './out' },
            },
          }),
        }),
        'packages/a/src/Foo.ts': 'export const value = 1;\n',
        [`packages/a/${jsonFile}`]: '{"value":1}\n',
        'packages/a/src/bridge.d.ts':
          'import data from "./data.json"; export type Value = typeof data;\n',
        'packages/a/src/index.ts':
          variant === 'module'
            ? 'import { value } from "./foo.js"; export const result = value;\n'
            : variant === 'path'
              ? '/// <reference path="./FOO.ts" />\nexport const result = 1;\n'
              : variant === 'json-path'
                ? '/// <reference path="./data.json" />\nexport const result = 1;\n'
                : variant === 'json-transitive'
                  ? 'import type { Value } from "./bridge.js"; export const result: Value = { value: 1 };\n'
                  : 'import data from "./data.json"; export const result: number = data.value;\n',
      };
      const fixture = await createFixture(files);
      try {
        const graph = await prepareGeneratedTsconfigGraph(fixture.config);
        expect(graph.dependencyEdges).toEqual([]);
        const sourceConfig = fixture.path('packages/a/tsconfig.json');
        const snapshot = graph
          .dependencyAnalysis!.nativeEvidence!.map(observed)
          .find((entry) =>
            entry.snapshot.contexts.some(
              (context) =>
                context.inputs.sourceConfig === sourceConfig &&
                context.authority.phase === 'locked',
            ),
          )!.snapshot;
        expect(
          snapshot.obligations.some(
            (obligation) =>
              obligation.existence.state === 'absent' &&
              obligation.existence.proof.ruleOrObservation ===
                'consumer-root-has-no-cross-unit-obligation',
          ),
        ).toBe(true);
        const entry = graph.sourceToDts.get('tsc')!.get(sourceConfig)!;
        const entries =
          variant === 'json-outputs'
            ? [
                entry,
                graph.configToOutputBuild.get('tsc')!.get(sourceConfig)!.path,
              ]
            : [entry];
        expect(
          ts
            .createSolutionBuilder(
              ts.createSolutionBuilderHost(ts.sys),
              entries,
              { force: true },
            )
            .build(),
        ).toBe(0);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.skipIf(ts.sys.useCaseSensitiveFileNames)(
    'rejects an unlisted uppercase .JSON path directive on case-insensitive hosts',
    async () => {
      const fixture = await createFixture({
        'packages/a/tsconfig.json': json({
          compilerOptions: {
            composite: true,
            declaration: true,
            resolveJsonModule: true,
            forceConsistentCasingInFileNames: false,
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            target: 'ES2022',
            types: [],
          },
          files: ['src/index.ts'],
        }),
        'packages/a/src/Data.JSON': '{"value":1}\n',
        'packages/a/src/index.ts':
          '/// <reference path="./Data.JSON" />\nexport const result = 1;\n',
      });
      try {
        await expect(
          prepareGeneratedTsconfigGraph(fixture.config),
        ).rejects.toThrow('Generated JSON input is outside source membership');
      } finally {
        await fixture.cleanup();
      }
    },
  );
});
