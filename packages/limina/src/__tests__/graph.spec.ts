import type { GraphConfig, ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { parseProject } from '#core/import-graph/context';
import { normalizeAbsolutePath } from '#utils/path';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { readCheckIssueSnapshot } from '../check-reporting/snapshot';
import {
  isRunGraphCheck,
  type RunGraphCheckOptions,
  runGraphExport,
} from '../commands/graph';
import { collectDependencyGraph } from '../dependency-graph/runner';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { createCheckCounter } from '../execution/stats';
import { addTypecheckParityProblems } from '../graph-check/dts-typecheck-parity';
import type { GraphFinding } from '../graph-check/findings';
import * as graphPhases from '../graph-check/phases';
import { isRunGraphCheckImpl } from '../graph-check/runner';
import * as runtimeGovernance from '../graph-check/runtime-dependency-governance';
import { GraphLogger } from '../logger';
import { LiminaPreflightManager, resolvePreflight } from '../preflight';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import {
  addFixtureEntryConfigs,
  solutionConfig,
} from './helpers/fixture-config';
import {
  createTemporaryDirectory,
  stringifyConfig,
  writeFiles,
} from './helpers/fixture-files';
import { createFixtureToolchain } from './helpers/fixture-toolchain';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';
import { stripAnsi } from './helpers/terminal';

const requireFromTest = createRequire(import.meta.url);
const { linkVueToolchain } = createFixtureToolchain(requireFromTest);
const defaultCheckers: NonNullable<
  ResolvedLiminaConfig['regions']
>['checkers'] = {
  tsc: {
    include: ['tsconfig.json', '**/tsconfig.json'],
  },
};
const vueCheckers: NonNullable<ResolvedLiminaConfig['regions']>['checkers'] = {
  'vue-tsc': {
    include: ['packages/app/tsconfig.json', 'packages/internal/tsconfig.json'],
  },
};
const PACKAGES_WORKSPACE_YAML = '\npackages:\n  - packages/*\n';

interface GraphFixture {
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  path: (...segments: string[]) => string;
  rootDir: string;
}

async function createFixture(
  files: Record<string, string>,
  graph?: GraphConfig,
  checkers: NonNullable<
    ResolvedLiminaConfig['regions']
  >['checkers'] = defaultCheckers,
): Promise<GraphFixture> {
  const rootDirectory = await createTemporaryDirectory('limina-graph-');
  const fixtureFiles = addFixtureEntryConfigs({
    'package.json': stringifyConfig({
      name: 'root',
      private: true,
    }),
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  });

  await writeFiles(rootDirectory, fixtureFiles);
  await linkVueToolchain(rootDirectory);

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
      regions: { checkers },
      ...(graph !== undefined && { graph }),
    }),
    rootDir: rootDirectory,
    path: createFixturePathResolver(rootDirectory),
  };
}

async function withFixture<T>(
  files: Record<string, string>,
  run: (fixture: GraphFixture) => Promise<T>,
  options?: {
    checkers?: NonNullable<ResolvedLiminaConfig['regions']>['checkers'];
    graph?: GraphConfig;
  },
): Promise<T> {
  const fixture = await createFixture(files, options?.graph, options?.checkers);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function withGraphErrorSpy<T>(
  files: Record<string, string>,
  run: (fixture: GraphFixture, getErrors: () => string) => Promise<T>,
  options?: {
    checkers?: NonNullable<ResolvedLiminaConfig['regions']>['checkers'];
    graph?: GraphConfig;
  },
): Promise<T> {
  const errorSpy = vi.spyOn(GraphLogger, 'error').mockImplementation(() => {});
  try {
    return await withFixture(
      files,
      (fixture) => run(fixture, () => errorSpy.mock.calls.join('\n')),
      options,
    );
  } finally {
    errorSpy.mockRestore();
  }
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

function linkInternalPackage(rootDirectory: string): Promise<void> {
  return linkWorkspacePackage(
    rootDirectory,
    'packages/app',
    'packages/internal',
    '@example/internal',
  );
}

const buildCompilerOptions = {
  composite: true,
  declaration: true,
  emitDeclarationOnly: true,
  incremental: true,
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: false,
  outDir: './.tsbuild',
  resolveJsonModule: true,
  strict: true,
  target: 'ES2023',
  types: [],
};

function typecheckConfig(
  include: string[],
  compilerOptions: Record<string, unknown> = {},
  _limina?: unknown,
): string {
  return stringifyConfig({
    compilerOptions: {
      ...buildCompilerOptions,
      noEmit: true,
      ...compilerOptions,
    },
    include,
  });
}

function buildConfig(options: {
  include: string[];
  compilerOptions?: Record<string, unknown>;
  limina?: unknown;
  references?: string[];
  tsBuildInfoFile: string;
}): string {
  return stringifyConfig({
    compilerOptions: {
      ...buildCompilerOptions,
      declarationDir: './.tsbuild',
      rootDir: '.',
      tsBuildInfoFile: options.tsBuildInfoFile,
      ...options.compilerOptions,
    },
    include: options.include,
    ...(options.references && {
      references: options.references.map((reference) => ({
        path: reference,
      })),
    }),
  });
}

function generatedDtsConfig(options: {
  compilerOptions?: Record<string, unknown>;
  include: string[];
  references?: string[];
  sourceConfig: string;
  tsBuildInfoFile: string;
}): string {
  return stringifyConfig({
    compilerOptions: {
      ...buildCompilerOptions,
      declarationDir: './.tsbuild',
      rootDir: '.',
      tsBuildInfoFile: options.tsBuildInfoFile,
      ...options.compilerOptions,
    },
    include: options.include,
    liminaOptions: {
      sourceConfig: options.sourceConfig,
    },
    ...(options.references && {
      references: options.references.map((reference) => ({
        path: reference,
      })),
    }),
  });
}

function createManualGeneratedGraph(
  rootDirectory: string,
  entryRelativePath = '.limina/manual/tsconfig.build.json',
): GeneratedTsconfigGraphResult {
  const artifactNamespace = createLiminaArtifactNamespace({
    generation: 0,
    rootDir: rootDirectory,
  });
  return {
    purpose: 'complete',
    artifactPlan: createEmptyFixtureArtifactPlan(artifactNamespace),
    changed: false,
    checkerEntries: new Map([
      [
        'tsc',
        normalizeAbsolutePath(path.join(rootDirectory, entryRelativePath)),
      ],
    ]),
    checkers: [
      {
        exclude: [],
        extensions: [],
        include: [entryRelativePath],
        name: 'tsc',
      },
    ],
    configToOutputBuild: new Map(),
    dtsToSource: new Map(),
    generatedKnipConfigs: [],
    generatedKnipDiagnostics: [],
    generatedFiles: new Map(),
    governedSources: new Map(),
    manifest: {
      checkers: {},
      generatedBy: 'limina',
      knip: {
        diagnostics: [],
        packages: [],
      },
      ownedArtifacts: [],
      ownership: { configs: [], solutions: [] },
      targets: { build: [], framework: [] },
      dependencyEdges: [],
      version: 7,
      purpose: 'complete',
    },
    manifestPath: path.join(rootDirectory, '.limina/manifest.json'),
    outputDeclarationCopies: new Map(),
    ownershipPlan: {
      dependencyFacts: [],
      sourceConfigPathsByEntry: new Map(),
      solutions: new Map(),
      typeConfigs: new Map(),
    },
    dependencyEdges: [],
    sourceToBuild: new Map(),
    sourceToDts: new Map(),
  };
}

async function runGraphCheckWithIssues(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckOptions = {},
): Promise<{
  issues: NonNullable<RunGraphCheckOptions['issues']>;
  passed: boolean;
}> {
  const issues: NonNullable<RunGraphCheckOptions['issues']> = [];
  const isPassed = await isRunGraphCheck(config, {
    clearScreen: false,
    deferSnapshot: true,
    report: {
      defer: true,
    },
    ...options,
    issues,
  });

  return {
    issues,
    passed: isPassed,
  };
}

function createInternalPackageFiles(options: {
  extraFiles?: Record<string, string>;
  include?: string[];
  manifest: Record<string, unknown>;
  sourceFile?: [string, string];
}): Record<string, string> {
  const include = options.include ?? ['src/**/*.ts'];
  const [sourcePath, sourceText] = options.sourceFile ?? [
    'packages/internal/src/index.ts',
    'export const value = 1;\n',
  ];

  return {
    ...options.extraFiles,
    'packages/internal/package.json': stringifyConfig({
      name: '@example/internal',
      type: 'module',
      ...options.manifest,
    }),
    [sourcePath]: sourceText,
    'packages/internal/tsconfig.lib.dts.json': buildConfig({
      include,
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/internal/tsconfig.lib.json': typecheckConfig(include),
    'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
    'tsconfig.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
    ]),
  };
}

function createLocalBoundaryFiles(options: {
  limina?: unknown;
  runtimeReferences?: string[];
  runtimeSource?: string;
}): Record<string, string> {
  return {
    'app/node.ts': 'export const nodeValue = 1;\n',
    'app/runtime.ts':
      options.runtimeSource ??
      "import { nodeValue } from './node';\nexport const runtimeValue = nodeValue;\n",
    'app/tsconfig.node.dts.json': buildConfig({
      include: ['node.ts'],
      tsBuildInfoFile: './.tsbuild/node.tsbuildinfo',
    }),
    'app/tsconfig.node.json': typecheckConfig(['node.ts']),
    'app/tsconfig.runtime.dts.json': buildConfig({
      include: ['runtime.ts'],
      limina: options.limina,
      references: options.runtimeReferences,
      tsBuildInfoFile: './.tsbuild/runtime.tsbuildinfo',
    }),
    'app/tsconfig.runtime.json': typecheckConfig(
      ['runtime.ts'],
      {},
      options.limina,
    ),
    'tsconfig.build.json': solutionConfig([
      './app/tsconfig.node.dts.json',
      './app/tsconfig.runtime.dts.json',
    ]),
  };
}

function createWorkspacePackageFiles(options: {
  appReferences?: string[];
  appSource: string;
}): Record<string, string> {
  return {
    'packages/app/package.json': stringifyConfig({
      dependencies: {
        '@example/internal': 'workspace:*',
      },
      name: '@example/app',
      type: 'module',
    }),
    'packages/app/src/index.ts': options.appSource,
    'packages/app/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
      limina: 'runtime',
      references: options.appReferences,
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/app/tsconfig.lib.json': typecheckConfig(
      ['src/**/*.ts'],
      {},
      'runtime',
    ),
    'packages/internal/package.json': stringifyConfig({
      exports: {
        '.': './src/index.ts',
      },
      name: '@example/internal',
      type: 'module',
    }),
    'packages/internal/src/index.ts': 'export const internalValue = 1;\n',
    'packages/internal/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
    'tsconfig.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
      './packages/app/tsconfig.lib.dts.json',
    ]),
  };
}

function createManualWorkspacePackageFiles(options: {
  appReferences?: string[];
  appSource: string;
}): Record<string, string> {
  return {
    ...createWorkspacePackageFiles(options),
    '.limina/manual/packages/app/tsconfig.lib.dts.json': generatedDtsConfig({
      compilerOptions: {
        rootDir: '../../../../packages/app',
      },
      include: ['../../../../packages/app/src/**/*.ts'],
      references: options.appReferences,
      sourceConfig: '../../../../packages/app/tsconfig.lib.json',
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    '.limina/manual/packages/internal/tsconfig.lib.dts.json':
      generatedDtsConfig({
        compilerOptions: {
          rootDir: '../../../../packages/internal',
        },
        include: ['../../../../packages/internal/src/**/*.ts'],
        sourceConfig: '../../../../packages/internal/tsconfig.lib.json',
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
    '.limina/manual/tsconfig.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
      './packages/app/tsconfig.lib.dts.json',
    ]),
  };
}

function createManagedOutputWorkspacePackageFiles(
  options: {
    appReferences?: string[];
    providerOwnedSource?: boolean;
    providerOutputs?: boolean;
  } = {},
): Record<string, string> {
  const isProviderOwnedSource = options.providerOwnedSource ?? true;
  const isProviderOutputs = options.providerOutputs ?? true;

  return {
    'packages/app/package.json': stringifyConfig({
      dependencies: {
        '@example/internal': 'workspace:*',
      },
      name: '@example/app',
      type: 'module',
    }),
    'packages/app/src/index.ts':
      "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
    'packages/app/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
      references: options.appReferences,
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'packages/internal/dist/index.d.ts':
      'export declare const internalValue: number;\n',
    'packages/internal/dist/index.js': 'export const internalValue = 1;\n',
    'packages/internal/package.json': stringifyConfig({
      exports: {
        '.': {
          types: './dist/index.d.ts',
          default: './dist/index.js',
        },
      },
      name: '@example/internal',
      type: 'module',
    }),
    ...(isProviderOwnedSource
      ? {
          'packages/internal/src/index.ts': 'export const internalValue = 1;\n',
        }
      : {
          'packages/internal/src/other.ts': 'export const otherValue = 1;\n',
        }),
    'packages/internal/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/internal/tsconfig.lib.json': stringifyConfig({
      compilerOptions: {
        ...buildCompilerOptions,
        noEmit: true,
      },
      include: ['src/**/*.ts'],
      ...(isProviderOutputs && {
        liminaOptions: {
          outputs: {
            rootDir: 'src',
            outDir: 'dist',
          },
        },
      }),
    }),
    'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
    'tsconfig.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
      './packages/app/tsconfig.lib.dts.json',
    ]),
  };
}

const denyNodeReference: GraphConfig = {
  rules: [
    {
      from: 'app/tsconfig.runtime.json',
      deny: {
        refs: [
          {
            path: 'app/tsconfig.node.json',
            reason: 'runtime code must not depend on node internals',
          },
        ],
      },
    },
  ],
};

const denyInternalDependency: GraphConfig = {
  rules: [
    {
      from: 'packages/app/tsconfig.lib.json',
      deny: {
        deps: [
          {
            name: '@example/internal',
            reason: 'runtime package must not consume internal directly',
          },
        ],
      },
    },
  ],
};

function createVueWorkspacePackageFiles(options: {
  appReferences?: string[];
  appSource: string;
  limina?: unknown;
}): Record<string, string> {
  return {
    ...createWorkspacePackageFiles({
      appReferences: options.appReferences,
      appSource: 'export const fallback = 1;\n',
    }),
    'packages/app/src/App.vue': options.appSource,
    'packages/app/tsconfig.vue.dts.json': buildConfig({
      include: ['src/**/*.vue'],
      limina: options.limina,
      references: options.appReferences,
      tsBuildInfoFile: './.tsbuild/vue.tsbuildinfo',
    }),
    'packages/app/tsconfig.vue.json': typecheckConfig(
      ['src/**/*.vue'],
      {},
      options.limina,
    ),
    'tsconfig.vue.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
      './packages/app/tsconfig.vue.dts.json',
    ]),
  };
}

function createVueExportWorkspacePackageFiles(
  options: {
    appReferences?: string[];
  } = {},
): Record<string, string> {
  return {
    'packages/app/package.json': stringifyConfig({
      dependencies: {
        '@example/internal': 'workspace:*',
      },
      name: '@example/app',
      type: 'module',
    }),
    'packages/app/src/App.vue':
      '<script setup lang="ts">\nimport Internal from \'@example/internal\';\nvoid Internal;\n</script>\n',
    'packages/app/tsconfig.vue.dts.json': buildConfig({
      include: ['src/**/*.vue'],
      references: options.appReferences,
      tsBuildInfoFile: './.tsbuild/vue.tsbuildinfo',
    }),
    'packages/app/tsconfig.vue.json': typecheckConfig(['src/**/*.vue']),
    'packages/internal/package.json': stringifyConfig({
      exports: {
        '.': './src/Internal.vue',
      },
      name: '@example/internal',
      type: 'module',
    }),
    'packages/internal/src/Internal.vue':
      '<script setup lang="ts">\nconst value = 1;\nvoid value;\n</script>\n',
    'packages/internal/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.vue'],
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.vue']),
    'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
    'tsconfig.vue.build.json': solutionConfig([
      './packages/internal/tsconfig.lib.dts.json',
      './packages/app/tsconfig.vue.dts.json',
    ]),
  };
}

interface ConditionProjectFixture {
  customConditions?: string[];
  name: string;
  references?: string[];
  source: string;
}

function createNativeConditionFiles(
  projects: ConditionProjectFixture[],
): Record<string, string> {
  const files: Record<string, string> = {
    'tsconfig.build.json': solutionConfig(
      projects.map((project) => `./app/tsconfig.${project.name}.dts.json`),
    ),
  };

  for (const project of projects) {
    const compilerOptions =
      project.customConditions === undefined
        ? {}
        : { customConditions: project.customConditions };

    files[`app/${project.name}.ts`] = project.source;
    files[`app/tsconfig.${project.name}.dts.json`] = buildConfig({
      compilerOptions,
      include: [`${project.name}.ts`],
      references: project.references?.map(
        (reference) => `./tsconfig.${reference}.dts.json`,
      ),
      tsBuildInfoFile: `./.tsbuild/${project.name}.tsbuildinfo`,
    });
    files[`app/tsconfig.${project.name}.json`] = typecheckConfig(
      [`${project.name}.ts`],
      compilerOptions,
    );
  }

  return files;
}

describe('runGraphExport workspace validation', () => {
  it('fails validation before creating an export for a same-root overlap', async () => {
    await withFixture(
      {
        'app/package.json': stringifyConfig({
          name: '@example/app',
          private: true,
        }),
        'app/pnpm-workspace.yaml': 'packages: []\n',
      },
      async (fixture) => {
        const outputPath = path.join(fixture.rootDir, 'output', 'graph.json');
        await expect(
          runGraphExport(fixture.config, { outputPath }),
        ).rejects.toMatchObject({
          issues: [
            expect.objectContaining({
              code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
              task: 'workspace:validate',
            }),
          ],
        });
        await expect(readFile(outputPath, 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );
  });
});

describe('runGraphCheck checker entry', () => {
  it.each([
    { declarationDir: './.tsbuild', outDir: undefined, passed: true },
    { declarationDir: undefined, outDir: './.tsbuild', passed: false },
  ])(
    'checks the declaration write directory with outDir=$outDir',
    async (options) => {
      await withFixture(
        {
          'app/src/index.ts': 'export const answer = 1;\n',
          '.limina/manual/app/tsconfig.lib.dts.json': generatedDtsConfig({
            compilerOptions: {
              declarationDir: options.declarationDir,
              outDir: options.outDir,
              rootDir: '../../../app',
            },
            include: ['../../../app/src/**/*.ts'],
            sourceConfig: '../../../app/tsconfig.lib.json',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          }),
          'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
          '.limina/manual/tsconfig.build.json': solutionConfig([
            './app/tsconfig.lib.dts.json',
          ]),
        },
        async (fixture) => {
          const result = await runGraphCheckWithIssues(fixture.config, {
            generatedGraphProvider: async () =>
              createManualGeneratedGraph(fixture.rootDir),
          });
          expect(result.passed).toBe(options.passed);
          if (!options.passed) {
            expect(result.issues).toMatchObject([
              {
                code: 'LIMINA_GRAPH_CONFIG_INVALID',
                evidence: [{ value: 'compilerOptions.declarationDir' }],
              },
            ]);
          }
        },
      );
    },
  );

  it.each(['data.json', 'index.ts'] as const)(
    'only follows TypeScript reference directives when the comment is in %s',
    async (fileName) => {
      const directive = '/// <reference path="../../types/src/shape.d.ts" />\n';
      const compilerOptions = {
        ...buildCompilerOptions,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
      };
      await withFixture(
        {
          'packages/app/package.json': stringifyConfig({
            name: '@example/app',
            private: true,
            type: 'module',
          }),
          'packages/app/tsconfig.json': stringifyConfig({
            compilerOptions,
            files: ['src/index.ts', 'src/data.json', 'package.json'],
          }),
          'packages/app/src/index.ts': `${fileName === 'index.ts' ? directive : ''}import data from './data.json' with { type: 'json' };\nexport const value = data.value;\n`,
          'packages/app/src/data.json': `${fileName === 'data.json' ? directive : ''}{"value":1}\n`,
          'packages/types/package.json': stringifyConfig({
            name: '@example/types',
            private: true,
            type: 'module',
          }),
          'packages/types/tsconfig.json': stringifyConfig({
            compilerOptions,
            files: ['src/shape.d.ts'],
          }),
          'packages/types/src/shape.d.ts':
            'export interface Shape { x: number }\n',
        },
        async (fixture) => {
          const preflight = new LiminaPreflightManager({
            config: fixture.config,
          });
          try {
            const result = await runGraphCheckWithIssues(fixture.config, {
              preflight,
            });
            expect(result).toEqual({ passed: true, issues: [] });
            const graph = await collectDependencyGraph(fixture.config, {
              providers: preflight.providers,
              view: 'source',
            });
            const crossPackageEdges = graph.edges.filter(
              (edge) =>
                edge.from === 'pkg:@example/app' &&
                edge.to === 'pkg:@example/types',
            );
            expect(crossPackageEdges).toHaveLength(
              Number(fileName === 'index.ts'),
            );
          } finally {
            preflight.dispose();
          }
        },
      );
    },
  );

  it('does not duplicate source-owned diagnostics for physical or missing resources', async () => {
    await withFixture(
      {
        'app/src/index.ts': [
          "import './style.css';",
          "import './missing.css';",
          'export const value = true;',
          '',
        ].join('\n'),
        'app/src/style.css': '.root { color: green; }\n',
        'app/tsconfig.lib.dts.json': generatedDtsConfig({
          include: ['src/**/*.ts'],
          sourceConfig: './tsconfig.lib.json',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'tsconfig.build.json': solutionConfig(['./app/tsconfig.lib.dts.json']),
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );

        expect(passed).toBe(true);
        expect(
          issues.filter((issue) => issue.code.includes('RESOURCE_MODULE')),
        ).toEqual([]);
      },
    );
  });

  it('accepts reordered object keys and custom condition sets in companion configs', async () => {
    await withFixture(
      {
        'app/src/index.ts': 'export const value = 1;\n',
        'app/tsconfig.lib.dts.json': generatedDtsConfig({
          compilerOptions: {
            baseUrl: '.',
            customConditions: ['source', 'browser', 'source'],
            paths: {
              '@example/first': ['./src/first.ts'],
              '@example/second': ['./src/second.ts'],
            },
          },
          include: ['src/**/*.ts'],
          sourceConfig: './tsconfig.lib.json',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
          baseUrl: '.',
          customConditions: ['browser', 'source'],
          paths: {
            '@example/second': ['./src/second.ts'],
            '@example/first': ['./src/first.ts'],
          },
        }),
        'tsconfig.build.json': solutionConfig(['./app/tsconfig.lib.dts.json']),
      },
      async (fixture) => {
        const findings: GraphFinding[] = [];
        addTypecheckParityProblems(
          fixture.config,
          parseProject(
            fixture.config,
            fixture.path('app/tsconfig.lib.dts.json'),
          ),
          findings,
          createCheckCounter(),
        );
        expect(findings).toEqual([]);
      },
    );
  });

  it.each([
    ['implicit allowance', true, undefined, true, 0],
    ['explicit false with rewriting', true, false, true, 0],
    ['permission lost', true, undefined, undefined, 1],
    ['permission added', false, false, true, 1],
  ] as const)(
    'compares effective TS extension import permission: %s',
    async (
      _,
      sourceRewrite,
      sourceAllow,
      declarationAllow,
      expectedFindings,
    ) => {
      await withFixture(
        {
          'app/src/index.ts': 'export const value = 1;\n',
          '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.lib.dts.json':
            generatedDtsConfig({
              compilerOptions: {
                allowImportingTsExtensions: declarationAllow,
                rewriteRelativeImportExtensions: false,
                rootDir: '../../../../../../app',
              },
              include: ['../../../../../../app/src/**/*.ts'],
              sourceConfig: '../../../../../../app/tsconfig.lib.json',
              tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
            }),
          'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
            allowImportingTsExtensions: sourceAllow,
            rewriteRelativeImportExtensions: sourceRewrite,
          }),
        },
        async (fixture) => {
          const findings: GraphFinding[] = [];
          addTypecheckParityProblems(
            fixture.config,
            parseProject(
              fixture.config,
              fixture.path(
                '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.lib.dts.json',
              ),
            ),
            findings,
            createCheckCounter(),
          );
          expect(findings).toHaveLength(expectedFindings);
          if (expectedFindings > 0) {
            expect(findings[0]?.facts).toMatchObject({
              kind: 'typecheck-parity',
              optionName: 'allowImportingTsExtensions',
            });
          }
        },
      );
    },
  );

  it('keeps compiler option target arrays order-sensitive', async () => {
    await withFixture(
      {
        'app/src/index.ts': 'export const value = 1;\n',
        '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.lib.dts.json':
          generatedDtsConfig({
            compilerOptions: {
              baseUrl: '../../../../../../app',
              paths: {
                '@example/shared': ['./src/first.ts', './src/second.ts'],
              },
              rootDir: '../../../../../../app',
            },
            include: ['../../../../../../app/src/**/*.ts'],
            sourceConfig: '../../../../../../app/tsconfig.lib.json',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          }),
        'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
          baseUrl: '.',
          paths: {
            '@example/shared': ['./src/second.ts', './src/first.ts'],
          },
        }),
        '.limina/tsconfig/checkers/tsc/tsconfig.build.json': solutionConfig([
          './projects/app/tsconfig.lib.dts.json',
        ]),
      },
      async (fixture) => {
        const findings: GraphFinding[] = [];
        addTypecheckParityProblems(
          fixture.config,
          parseProject(
            fixture.config,
            fixture.path(
              '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.lib.dts.json',
            ),
          ),
          findings,
          createCheckCounter(),
        );
        expect(
          findings
            .flatMap((finding) => finding.presentation.detailLines)
            .join('\n'),
        ).toContain('option: compilerOptions.paths');
      },
    );
  });

  it('reports generated reference cycles from mutual source imports', async () => {
    await withFixture(
      {
        'packages/a/package.json': stringifyConfig({
          dependencies: { '@example/b': 'workspace:*' },
          name: '@example/a',
          type: 'module',
        }),
        'packages/a/src/index.ts':
          "import { bValue } from '../../b/src/index';\nexport const aValue = bValue;\n",
        'packages/a/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'packages/b/package.json': stringifyConfig({
          dependencies: { '@example/a': 'workspace:*' },
          name: '@example/b',
          type: 'module',
        }),
        'packages/b/src/index.ts':
          "import { aValue } from '../../a/src/index';\nexport const bValue = aValue;\n",
        'packages/b/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );
        const cycleIssues = issues.filter(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        );
        const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

        expect(passed).toBe(false);
        expect(cycleIssues).toHaveLength(1);
        expect(detailText).toContain('references in cycle:');
        expect(detailText).toContain('packages/a/tsconfig.lib.dts.json');
        expect(detailText).toContain('packages/b/tsconfig.lib.dts.json');
      },
    );
  });

  it('reports self-cycles in generated declaration references', async () => {
    const selfDtsRelativePath = '.limina/manual/app/tsconfig.self.dts.json';
    await withFixture(
      {
        'app/self.ts': 'export const self = 1;\n',
        [selfDtsRelativePath]: generatedDtsConfig({
          compilerOptions: { rootDir: '../../../app' },
          include: ['../../../app/self.ts'],
          references: ['./tsconfig.self.dts.json'],
          sourceConfig: '../../../app/tsconfig.self.json',
          tsBuildInfoFile: './.tsbuild/self.tsbuildinfo',
        }),
        'app/tsconfig.self.json': typecheckConfig(['self.ts']),
        '.limina/manual/tsconfig.build.json': solutionConfig([
          './app/tsconfig.self.dts.json',
        ]),
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          {
            generatedGraphProvider: async () =>
              createManualGeneratedGraph(fixture.rootDir),
          },
        );
        const cycleIssues = issues.filter(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        );
        const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

        expect(passed).toBe(false);
        expect(cycleIssues).toHaveLength(1);
        expect(cycleIssues[0]?.filePath).toBe(selfDtsRelativePath);
        expect(detailText).toContain(
          `${selfDtsRelativePath} -> ${selfDtsRelativePath}`,
        );
      },
    );
  });

  it('reports each generated reference SCC once', async () => {
    const dtsA = '.limina/manual/app/tsconfig.a.dts.json';
    const dtsB = '.limina/manual/app/tsconfig.b.dts.json';
    const dtsC = '.limina/manual/app/tsconfig.c.dts.json';
    await withFixture(
      {
        'app/a.ts': 'export const a = 1;\n',
        'app/b.ts': 'export const b = 1;\n',
        'app/c.ts': 'export const c = 1;\n',
        [dtsA]: generatedDtsConfig({
          compilerOptions: { rootDir: '../../../app' },
          include: ['../../../app/a.ts'],
          references: ['./tsconfig.b.dts.json', './tsconfig.c.dts.json'],
          sourceConfig: '../../../app/tsconfig.a.json',
          tsBuildInfoFile: './.tsbuild/a.tsbuildinfo',
        }),
        'app/tsconfig.a.json': typecheckConfig(['a.ts']),
        [dtsB]: generatedDtsConfig({
          compilerOptions: { rootDir: '../../../app' },
          include: ['../../../app/b.ts'],
          references: ['./tsconfig.c.dts.json'],
          sourceConfig: '../../../app/tsconfig.b.json',
          tsBuildInfoFile: './.tsbuild/b.tsbuildinfo',
        }),
        'app/tsconfig.b.json': typecheckConfig(['b.ts']),
        [dtsC]: generatedDtsConfig({
          compilerOptions: { rootDir: '../../../app' },
          include: ['../../../app/c.ts'],
          references: ['./tsconfig.a.dts.json'],
          sourceConfig: '../../../app/tsconfig.c.json',
          tsBuildInfoFile: './.tsbuild/c.tsbuildinfo',
        }),
        'app/tsconfig.c.json': typecheckConfig(['c.ts']),
        '.limina/manual/tsconfig.build.json': solutionConfig([
          './app/tsconfig.a.dts.json',
          './app/tsconfig.b.dts.json',
          './app/tsconfig.c.dts.json',
        ]),
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          {
            generatedGraphProvider: async () =>
              createManualGeneratedGraph(fixture.rootDir),
          },
        );
        const cycleIssues = issues.filter(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        );
        const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

        expect(passed).toBe(false);
        expect(cycleIssues).toHaveLength(1);
        for (const expectedText of [
          dtsA,
          dtsB,
          dtsC,
          `${dtsA} -> ${dtsB}`,
          `${dtsA} -> ${dtsC}`,
          `${dtsC} -> ${dtsA}`,
        ]) {
          expect(detailText).toContain(expectedText);
        }
      },
    );
  });

  it('accepts acyclic generated declaration references', async () => {
    await withFixture(
      {
        'app/app.ts':
          "import { core } from './core';\nexport const app = core;\n",
        'app/core.ts':
          "import { shared } from './shared';\nexport const core = shared;\n",
        'app/shared.ts': 'export const shared = 1;\n',
        'app/tsconfig.app.json': typecheckConfig(['app.ts']),
        'app/tsconfig.core.json': typecheckConfig(['core.ts']),
        'app/tsconfig.shared.json': typecheckConfig(['shared.ts']),
        'tsconfig.json': solutionConfig([
          './app/tsconfig.app.json',
          './app/tsconfig.core.json',
          './app/tsconfig.shared.json',
        ]),
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );
        const cycleIssues = issues.filter(
          (issue) =>
            issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
        );

        expect(passed).toBe(true);
        expect(cycleIssues).toHaveLength(0);
      },
    );
  });

  it.each<{
    checkers?: NonNullable<ResolvedLiminaConfig['regions']>['checkers'];
    checkEmptyIssues?: boolean;
    files: () => Record<string, string>;
    link?: (rootDirectory: string) => Promise<void>;
    name: string;
  }>([
    {
      files: () =>
        createNativeConditionFiles([
          {
            name: 'dep',
            source: 'export const dep = 1;\n',
            customConditions: [],
          },
          {
            name: 'app',
            references: ['dep'],
            source: "import { dep } from './dep';\nexport const value = dep;\n",
          },
        ]),
      name: 'accepts empty custom conditions across declaration references',
    },
    {
      files: () => {
        const customConditions = ['browser', 'source'];
        return createNativeConditionFiles([
          {
            name: 'leaf',
            source: 'export const leaf = 1;\n',
            customConditions,
          },
          {
            name: 'shared',
            references: ['leaf'],
            source:
              "import { leaf } from './leaf';\nexport const shared = leaf;\n",
            customConditions,
          },
          {
            name: 'app',
            references: ['shared'],
            source:
              "import { shared } from './shared';\nexport const value = shared;\n",
            customConditions,
          },
        ]);
      },
      name: 'accepts matching custom conditions across transitive declaration references',
    },
    {
      files: () =>
        createNativeConditionFiles([
          {
            name: 'dep',
            source: 'export const dep = 1;\n',
            customConditions: ['source', 'browser', 'source'],
          },
          {
            name: 'web',
            references: ['dep'],
            source: "import { dep } from './dep';\nexport const value = dep;\n",
            customConditions: ['browser', 'source'],
          },
        ]),
      name: 'preserves reordered native condition sets across references',
    },
    {
      checkEmptyIssues: true,
      files: () =>
        createNativeConditionFiles([
          {
            name: 'dep',
            source: 'export const dep = 1;\n',
            customConditions: ['node', 'source'],
          },
          {
            name: 'app',
            references: ['dep'],
            source: "import { dep } from './dep';\nexport const value = dep;\n",
            customConditions: ['browser', 'source'],
          },
        ]),
      name: 'allows distinct native conditions across direct declaration references',
    },
    {
      checkEmptyIssues: true,
      files: () =>
        createNativeConditionFiles([
          {
            name: 'leaf',
            source: 'export const leaf = 1;\n',
            customConditions: ['node', 'source'],
          },
          {
            name: 'shared',
            references: ['leaf'],
            source:
              "import { leaf } from './leaf';\nexport const shared = leaf;\n",
            customConditions: ['browser', 'source'],
          },
          {
            name: 'app',
            references: ['shared'],
            source:
              "import { shared } from './shared';\nexport const value = shared;\n",
            customConditions: ['browser', 'source'],
          },
        ]),
      name: 'allows distinct native conditions across transitive declaration references',
    },
    {
      checkEmptyIssues: true,
      files: () =>
        createNativeConditionFiles([
          {
            name: 'leaf',
            source: 'export const leaf = 1;\n',
            customConditions: ['node', 'source'],
          },
          {
            name: 'shared',
            references: ['leaf'],
            source:
              "import { leaf } from './leaf';\nexport const shared = leaf;\n",
            customConditions: ['browser', 'source'],
          },
          {
            name: 'first',
            references: ['shared'],
            source:
              "import { shared } from './shared';\nexport const first = shared;\n",
            customConditions: ['browser', 'source'],
          },
          {
            name: 'second',
            references: ['shared'],
            source:
              "import { shared } from './shared';\nexport const second = shared;\n",
            customConditions: ['browser', 'source'],
          },
        ]),
      name: 'allows distinct native conditions in shared declaration subtrees',
    },
    {
      files: () =>
        createInternalPackageFiles({
          extraFiles: {
            'packages/internal/dist/index.d.ts':
              'export declare const value: number;\n',
            'packages/internal/dist/index.js': 'export const value = 1;\n',
          },
          manifest: { exports: { '.': './dist/index.js' } },
        }),
      name: 'allows artifact-facing exports when no workspace source import selects them',
    },
    {
      files: () => ({
        ...createWorkspacePackageFiles({
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
        'packages/internal/dist/index.d.ts':
          'export declare const internalValue: number;\n',
        'packages/internal/dist/index.js': 'export const internalValue = 1;\n',
        'packages/internal/package.json': stringifyConfig({
          exports: { '.': './dist/index.js' },
          name: '@example/internal',
          type: 'module',
        }),
      }),
      link: linkInternalPackage,
      name: 'allows workspace imports that resolve through exports to dist declarations',
    },
    {
      files: () => ({
        ...createWorkspacePackageFiles({
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
        'packages/internal/package.json': stringifyConfig({
          exports: { '.': { types: './src/index.d.ts' } },
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/src/index.d.ts':
          'export declare const internalValue: number;\n',
        'packages/internal/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.d.ts'],
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'packages/internal/tsconfig.lib.json': typecheckConfig([
          'src/**/*.d.ts',
        ]),
      }),
      link: linkInternalPackage,
      name: 'does not require project references for declaration-family package providers',
    },
    {
      files: () =>
        createManagedOutputWorkspacePackageFiles({
          providerOwnedSource: false,
        }),
      link: linkInternalPackage,
      name: 'preserves graph-check declaration boundaries for unattributed output declarations',
    },
    {
      checkEmptyIssues: true,
      files: () =>
        createInternalPackageFiles({
          manifest: {
            exports: { '.': './lib/index.js' },
            main: 'lib/index.js',
            types: 'lib/index.d.ts',
          },
        }),
      name: 'ignores unconsumed broken workspace exports',
    },
    {
      checkEmptyIssues: true,
      files: () =>
        createInternalPackageFiles({
          manifest: { exports: { '.': { types: './src/index.ts' } } },
        }),
      name: 'accepts source package exports resolved by TypeScript without consulting Oxc',
    },
    {
      files: () =>
        createInternalPackageFiles({
          include: ['src/**/*.d.ts'],
          manifest: { exports: { './types': { types: './src/index.d.ts' } } },
          sourceFile: [
            'packages/internal/src/index.d.ts',
            'export declare const value: number;\n',
          ],
        }),
      name: 'uses TypeScript declaration resolutions for type-only exports unresolved by Oxc',
    },
    {
      files: () => {
        const runtimeExportNames = [
          'file-00',
          'file-01',
          'file-02',
          'file-03',
          'file-04',
          'file-05',
        ];
        return createInternalPackageFiles({
          extraFiles: Object.fromEntries(
            runtimeExportNames.map((exportName) => [
              `packages/internal/dist/${exportName}.js`,
              'export const value = 1;\n',
            ]),
          ),
          manifest: {
            exports: Object.fromEntries(
              runtimeExportNames.map((exportName, index) => [
                index === 0 ? '.' : `./${exportName}`,
                `./dist/${exportName}.js`,
              ]),
            ),
          },
        });
      },
      name: 'allows runtime JavaScript package exports when governed source does not import them',
    },
    {
      files: () =>
        createWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
      link: linkInternalPackage,
      name: 'accepts referenced source package exports selected by workspace imports',
    },
    {
      checkers: { tsc: { include: ['app/tsconfig.json'] } },
      files: () => ({
        'app/package.json': stringifyConfig({
          name: '@fixture/app',
          private: true,
        }),
        'app/src/index.ts': 'export const value = 1;\n',
        'app/src/Page.astro': [
          '---',
          "import { value } from './index.ts';",
          'void value;',
          '---',
          '<h1>Astro</h1>',
          '',
        ].join('\n'),
        'app/tsconfig.json': typecheckConfig(['src/**/*']),
      }),
      name: 'does not analyze an Astro file outside an explicit tsc owner observation set',
    },
    {
      files: () => ({
        ...createWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource:
            "import { featureValue } from '@example/internal/features/a';\nexport const value = featureValue;\n",
        }),
        'packages/internal/package.json': stringifyConfig({
          exports: { './features/*': './src/features/*.ts' },
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/src/features/a.ts':
          'export const featureValue = 1;\n',
      }),
      link: linkInternalPackage,
      name: 'expands wildcard package exports before graph reference checks',
    },
    {
      files: () =>
        createInternalPackageFiles({
          manifest: {
            exports: { '.': './src/index.ts', './types/internal/*': null },
          },
        }),
      name: 'skips null wildcard package exports because they deny access',
    },
    {
      files: () => ({
        'packages/a/package.json': stringifyConfig({
          dependencies: { '@example/b': 'link:../b/dist' },
          name: '@example/a',
          type: 'module',
        }),
        'packages/a/src/index.ts':
          "import { value } from '@example/b';\nexport const result = value;\n",
        'packages/a/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
          references: ['../b/tsconfig.lib.dts.json'],
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'packages/a/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'packages/b/package.json': stringifyConfig({
          exports: { '.': './src/index.ts' },
          name: '@example/b',
          type: 'module',
        }),
        'packages/b/src/index.ts': 'export const value = 1;\n',
        'packages/b/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'packages/b/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
        'tsconfig.build.json': solutionConfig([
          './packages/b/tsconfig.lib.dts.json',
          './packages/a/tsconfig.lib.dts.json',
        ]),
      }),
      link: (rootDirectory) =>
        linkWorkspacePackage(
          rootDirectory,
          'packages/a',
          'packages/b',
          '@example/b',
        ),
      name: 'allows cross-package source references with any declared dependency protocol',
    },
    {
      files: () =>
        createInternalPackageFiles({
          manifest: {
            exports: {
              '.': './src/index.ts',
              './package.json': './package.json',
            },
          },
        }),
      name: 'accepts source package exports',
    },
    {
      files: () =>
        createInternalPackageFiles({
          extraFiles: {
            'packages/internal/schemas/schema.json':
              '{ "title": "Internal" }\n',
          },
          include: ['src/**/*.ts', 'schemas/schema.json'],
          manifest: {
            exports: {
              '.': './src/index.ts',
              './schema.json': './schemas/schema.json',
            },
          },
        }),
      name: 'accepts tsconfig-owned json package exports',
    },
    {
      files: () =>
        createInternalPackageFiles({
          extraFiles: {
            'packages/internal/schemas/schema.json':
              '{ "title": "Internal" }\n',
          },
          manifest: {
            exports: {
              '.': './src/index.ts',
              './schema.json': './schemas/schema.json',
            },
          },
        }),
      name: 'does not inspect unselected package exports outside checker-reachable tsconfigs',
    },
  ])('$name', async ({ checkers, checkEmptyIssues, files, link }) => {
    await withFixture(
      files(),
      async (fixture) => {
        if (link) await link(fixture.rootDir);
        if (checkEmptyIssues) {
          const result = await runGraphCheckWithIssues(fixture.config);
          expect(result.passed).toBe(true);
          expect(result.issues).toEqual([]);
        } else {
          await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
        }
      },
      { checkers },
    );
  });

  it('does not reverse-map managed declarations into project references', async () => {
    await withFixture(
      createManagedOutputWorkspacePackageFiles(),
      async (fixture) => {
        await linkInternalPackage(fixture.rootDir);

        const generatedGraph = await prepareGeneratedTsconfigGraph(
          fixture.config,
        );
        const appGeneratedConfig = JSON.parse(
          await readFile(
            path.join(
              fixture.rootDir,
              '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.lib.dts.json',
            ),
            'utf8',
          ),
        ) as { references: { path: string }[] };

        expect(generatedGraph.manifest.dependencyEdges).toEqual([]);
        expect(appGeneratedConfig.references).toEqual([]);
        await expect(
          isRunGraphCheck(fixture.config, {
            generatedGraphProvider: async () => generatedGraph,
          }),
        ).resolves.toBe(true);
      },
    );
  });

  it('validates the graph snapshot instead of mutable generated files', async () => {
    await withFixture(
      createManagedOutputWorkspacePackageFiles(),
      async (fixture) => {
        await linkInternalPackage(fixture.rootDir);

        const generatedGraph = await prepareGeneratedTsconfigGraph(
          fixture.config,
        );
        const appGeneratedConfigPath = path.join(
          fixture.rootDir,
          '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.lib.dts.json',
        );
        const appGeneratedConfig = JSON.parse(
          await readFile(appGeneratedConfigPath, 'utf8'),
        ) as {
          references?: { path: string }[];
        };

        await writeFile(
          appGeneratedConfigPath,
          stringifyConfig({
            ...appGeneratedConfig,
            references: [],
          }),
        );

        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          { generatedGraphProvider: async () => generatedGraph },
        );

        expect(passed).toBe(true);
        expect(issues).toEqual([]);
      },
    );
  });

  it.each([
    { entry: 'a', passes: true },
    { entry: 'broken', passes: false },
    { entry: 'pattern/index', passes: true },
    { entry: 'pattern/missing', passes: false },
    { entry: 'blocked', passes: false },
  ])(
    'shares consumed $entry facts across graph check/export and ATTW settings',
    async ({ entry, passes }) => {
      const files = createWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource: `import { internalValue } from '@example/internal/${entry}';\nexport const value = internalValue;\n`,
      });
      files['packages/internal/package.json'] = stringifyConfig({
        name: '@example/internal',
        type: 'module',
        exports: {
          './a': './src/index.ts',
          './broken': './src/missing.ts',
          './pattern/*': './src/*.ts',
          './blocked': { types: null, default: './src/index.ts' },
          './future': './src/index.ts',
        },
      });
      await withFixture(files, async (fixture) => {
        await linkInternalPackage(fixture.rootDir);
        const results = [];
        for (const checks of [['boundary'], ['boundary', 'attw']] as const) {
          fixture.config.package = {
            entries: [
              {
                name: '@example/internal',
                outDir: 'packages/internal/dist',
                checks: [...checks],
              },
            ],
          };
          // Each ATTW setting owns a run shared by graph check and export.
          const preflight = new LiminaPreflightManager({
            config: fixture.config,
          });
          try {
            const result = await runGraphCheckWithIssues(fixture.config, {
              preflight,
            });
            expect(result.passed).toBe(passes);
            if (passes) {
              expect(result.issues).toEqual([]);
              const graph = await collectDependencyGraph(fixture.config, {
                providers: preflight.providers,
              });
              expect(graph.edges).toContainEqual(
                expect.objectContaining({
                  from: 'pkg:@example/app',
                  to: 'pkg:@example/internal',
                  kind: 'source',
                  evidence: [
                    expect.objectContaining({
                      specifier: `@example/internal/${entry}`,
                      resolvedPath: 'packages/internal/src/index.ts',
                    }),
                  ],
                }),
              );
              results.push({ result, graph });
            } else {
              expect(result.issues).toContainEqual(
                expect.objectContaining({
                  code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
                  filePath: 'packages/app/src/index.ts',
                }),
              );
              const views =
                entry === 'broken' && checks.length === 1
                  ? (['all', 'source', 'artifact'] as const)
                  : (['all'] as const);
              for (const view of views) {
                await expect(
                  collectDependencyGraph(fixture.config, {
                    providers: preflight.providers,
                    view,
                  }),
                ).rejects.toThrow(
                  `imported specifier: @example/internal/${entry}`,
                );
              }
              results.push({ result });
            }
          } finally {
            preflight.dispose();
          }
        }
        expect(results[1]).toEqual(results[0]);
      });
    },
  );

  it('reports governed source imports that use package exports without type entries', async () => {
    await withGraphErrorSpy(
      {
        ...createWorkspacePackageFiles({
          appSource:
            "import { value } from '@example/internal/file-00';\nexport const result = value;\n",
        }),
        'packages/internal/dist/file-00.js': 'export const value = 1;\n',
        'packages/internal/package.json': stringifyConfig({
          exports: { './file-00': './dist/file-00.js' },
          name: '@example/internal',
          type: 'module',
        }),
      },
      async (fixture, getErrors) => {
        await linkInternalPackage(fixture.rootDir);

        await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
        expect(getErrors()).toContain(
          'Workspace source import uses package export without a type entry',
        );

        const snapshot = await readCheckIssueSnapshot(fixture.rootDir);
        const issue = snapshot?.issues.find(
          (item) =>
            item.title ===
            'Workspace source import uses package export without a type entry',
        );

        expect(snapshot?.issues).toContainEqual(
          expect.objectContaining({
            filePath: 'packages/app/src/index.ts',
            packageName: '@example/internal',
            task: 'graph:check',
            title:
              'Workspace source import uses package export without a type entry',
          }),
        );
        expect(issue?.detailLines).toContain(
          '  imported specifier: @example/internal/file-00',
        );
        expect(issue?.detailLines).toContain('  export: ./file-00');
        expect(issue?.detailLines).toContain(
          '  TypeScript resolved file: packages/internal/dist/file-00.js',
        );
      },
    );
  });

  it('reports missing references at the validated generated-graph seam', async () => {
    await withFixture(
      createManualWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
      }),
      async (fixture) => {
        await linkInternalPackage(fixture.rootDir);

        const graph = createManualGeneratedGraph(fixture.rootDir);
        graph.sourceConfigCoverage = readFixtureSourceCoverage([
          fixture.path('packages/app/tsconfig.lib.json'),
          fixture.path('packages/internal/tsconfig.lib.json'),
        ]);
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          { generatedGraphProvider: async () => graph },
        );

        expect(passed).toBe(false);
        expect(issues).toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
            task: 'graph:check',
          }),
        );
      },
    );
  });

  it('reports a generated target outside checker reachability', async () => {
    const files = createManualWorkspacePackageFiles({
      appSource:
        "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
    });
    const generatedAppDtsRelativePath =
      '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.lib.dts.json';
    const generatedInternalDtsRelativePath =
      '.limina/manual/packages/internal/tsconfig.lib.dts.json';
    files[generatedAppDtsRelativePath] = generatedDtsConfig({
      compilerOptions: {
        rootDir: '../../../../../../../packages/app',
      },
      include: ['../../../../../../../packages/app/src/**/*.ts'],
      sourceConfig: '../../../../../../../packages/app/tsconfig.lib.json',
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    });
    files['.limina/manual/tsconfig.build.json'] = solutionConfig([
      `../../${generatedAppDtsRelativePath}`,
      './packages/internal/tsconfig.lib.dts.json',
    ]);
    await withFixture(files, async (fixture) => {
      await linkInternalPackage(fixture.rootDir);

      const generatedGraph = createManualGeneratedGraph(fixture.rootDir);
      generatedGraph.sourceConfigCoverage = readFixtureSourceCoverage([
        fixture.path('packages/app/tsconfig.lib.json'),
        fixture.path('packages/internal/tsconfig.lib.json'),
      ]);
      const appSourceConfigPath = fixture.path(
        'packages/app/tsconfig.lib.json',
      );
      const appDtsConfigPath = fixture.path(generatedAppDtsRelativePath);
      const internalSourceConfigPath = fixture.path(
        'packages/internal/tsconfig.lib.json',
      );
      const internalDtsConfigPath = fixture.path(
        generatedInternalDtsRelativePath,
      );
      const unreachableInternalDtsConfigPath = fixture.path(
        '.limina/tsconfig/checkers/tsc/projects/packages/internal/tsconfig.lib.dts.json',
      );
      generatedGraph.sourceToDts.set(
        'tsc',
        new Map([
          [appSourceConfigPath, appDtsConfigPath],
          [internalSourceConfigPath, unreachableInternalDtsConfigPath],
        ]),
      );
      generatedGraph.dtsToSource.set(
        'tsc',
        new Map([
          [appDtsConfigPath, appSourceConfigPath],
          [internalDtsConfigPath, internalSourceConfigPath],
        ]),
      );

      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () => generatedGraph,
      });

      expect(passed).toBe(false);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: LIMINA_CHECK_ISSUE_CODES.graphTargetUnreachable,
          task: 'graph:check',
        }),
      );
    });
  });

  it.each([
    { origin: 'relative', file: 'index.ts', deny: false, code: undefined },
    {
      origin: 'mixed',
      file: 'index.ts',
      deny: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    },
    {
      origin: 'mixed',
      file: 'index.d.ts',
      deny: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    },
    {
      origin: 'relative',
      file: 'index.ts',
      deny: true,
      code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    },
  ])(
    'checks generated references by request origin ($origin, $file, deny=$deny)',
    async ({ origin, file, deny, code }) => {
      await withFixture(
        {
          'packages/a/package.json': stringifyConfig({
            name: '@fixture/a',
            private: true,
          }),
          'packages/b/package.json': stringifyConfig({
            name: '@fixture/b',
            private: true,
          }),
          'packages/a/tsconfig.lib.json': stringifyConfig({
            compilerOptions: {
              ...buildCompilerOptions,
              types: [],
              paths: { '@fixture/b': [`../b/src/${file}`] },
            },
            files: ['src/index.ts'],
          }),
          'packages/b/tsconfig.lib.json': typecheckConfig(['src']),
          'packages/a/src/index.ts': [
            'import type { B } from "../../b/src/index";',
            ...(origin === 'mixed'
              ? ['export type { B as Other } from "@fixture/b";']
              : []),
            'export type A = B;',
          ].join('\n'),
          [`packages/b/src/${file}`]: 'export interface B { value: number }',
        },
        async (fixture) => {
          const graph = await prepareGeneratedTsconfigGraph(fixture.config);
          expect(graph.dependencyEdges).toContainEqual(
            expect.objectContaining({
              fromConfigPath: fixture.path('packages/a/tsconfig.lib.json'),
              toConfigPath: fixture.path('packages/b/tsconfig.lib.json'),
            }),
          );
          const result = await runGraphCheckWithIssues(fixture.config);
          const codes = result.issues.map((issue) => issue.code);
          if (code === undefined) expect(result.issues).toEqual([]);
          else expect(codes).toContain(code);
          expect(
            codes.includes(
              LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
            ),
          ).toBe(origin === 'mixed');
        },
        {
          graph: {
            rules: deny
              ? [
                  {
                    from: 'packages/a/tsconfig.lib.json',
                    deny: {
                      deps: [
                        {
                          name: '@fixture/b',
                          reason: 'application may not depend on b',
                        },
                      ],
                    },
                  },
                ]
              : [],
          },
        },
      );
    },
  );

  it.each<{ name: string; overrides: Record<string, string> }>([
    {
      name: 'reports only the extra reference when an injected edge has no package request',
      overrides: {
        'packages/app/package.json': stringifyConfig({
          name: '@example/app',
          type: 'module',
        }),
      },
    },
    {
      name: 'reports only the extra reference for an injected edge into an unnamed scope',
      overrides: {
        'packages/internal/package.json': stringifyConfig({
          exports: { '.': './src/index.ts' },
          type: 'module',
        }),
      },
    },
  ])('$name', async ({ overrides }) => {
    await withFixture(
      {
        ...createManualWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource: 'export const value = 1;\n',
        }),
        ...overrides,
      },
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          {
            generatedGraphProvider: async () =>
              createManualGeneratedGraph(fixture.rootDir),
          },
        );

        expect(passed).toBe(false);
        expect(issues).toEqual([
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphReferenceExtra,
            task: 'graph:check',
          }),
        ]);
      },
    );
  });

  it('does not require project references for require.resolve workspace imports', async () => {
    await withFixture(
      createWorkspacePackageFiles({
        appSource:
          "export const internalPath = require.resolve('@example/internal/runtime');\n",
      }),
      async (fixture) => {
        await linkInternalPackage(fixture.rootDir);

        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );

        expect(passed).toBe(true);
        expect(issues).not.toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
          }),
        );
        expect(issues).not.toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
          }),
        );
      },
    );
  });

  it('rejects cross-checker declaration-provider components', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/index';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'packages/theme/src/index.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(
          'Build checker ownership conflict',
        );
      },
      {
        checkers: {
          tsc: { include: ['packages/app/tsconfig.json'] },
          tsgo: { include: ['packages/theme/tsconfig.json'] },
        },
      },
    );
  });
});

describe('runGraphCheck graph rules', () => {
  it('reports invalid graph rule entries', async () => {
    await withGraphErrorSpy(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      async (fixture, getErrors) => {
        await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
        const errors = stripAnsi(getErrors());

        for (const expectedText of [
          'Graph check summary',
          '│ Found 1 check issue.',
          '│ Top rules: LIMINA_GRAPH_CONFIG_INVALID (1)',
          'Invalid graph rule config:',
          'field: graph.rules[0].deny.refs[0].reason',
          'value: ""',
          'reason: deny.refs reason is required and must be a non-empty string.',
        ]) {
          expect(errors).toContain(expectedText);
        }

        const snapshot = await readCheckIssueSnapshot(fixture.rootDir);

        expect(snapshot?.issues).toContainEqual(
          expect.objectContaining({
            code: 'LIMINA_GRAPH_CONFIG_INVALID',
            detailLines: expect.arrayContaining(['Invalid graph rule config:']),
            reason:
              'deny.refs reason is required and must be a non-empty string.',
            task: 'graph:check',
            title: 'Invalid graph rule config',
          }),
        );
      },
      {
        graph: {
          rules: [
            {
              from: 'app/tsconfig.runtime.json',
              deny: {
                refs: [{ path: 'app/tsconfig.node.json', reason: '' }],
              },
            },
          ],
        },
      },
    );
  });

  it.each([
    {
      field: 'graph.rules[0].experimental',
      graph: {
        rules: [{ from: 'app/tsconfig.runtime.json', experimental: true }],
      } as unknown as GraphConfig,
      reason: 'unknown graph rule field',
      structure: 'rule',
    },
    {
      field: 'graph.rules[0].allow.experimental',
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            allow: { experimental: true },
          },
        ],
      } as unknown as GraphConfig,
      reason: 'unknown graph rule allow field',
      structure: 'allow',
    },
    {
      field: 'graph.rules[0].deny.experimental',
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: { experimental: true },
          },
        ],
      } as unknown as GraphConfig,
      reason: 'unknown graph rule deny field',
      structure: 'deny',
    },
  ])(
    'rejects neutral unknown graph $structure fields',
    async ({ field, graph }) => {
      await withFixture(
        createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource: 'export const runtimeValue = 1;\n',
        }),
        async (fixture) => {
          await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(field);
        },
        { graph },
      );
    },
  );

  it.each([false, true])(
    'reports reference reduction errors in phase order (late preparation failure: %s)',
    async (failSecondProject) => {
      await withFixture(createLocalBoundaryFiles({}), async (fixture) => {
        const preflight = new LiminaPreflightManager({
          config: fixture.config,
        });
        const spies: { mockRestore: () => void }[] = [];
        try {
          await preflight.ensureGeneratedGraph();
          const facts = preflight.providers.facts;
          const collect = facts.prepareSemanticProjectDependencies.bind(facts);
          const preparationError = new Error('second project unavailable');
          const referenceError = new Error('reference governance failed');
          const prepared = vi.spyOn(
            facts,
            'prepareSemanticProjectDependencies',
          );
          spies.push(prepared);
          prepared.mockImplementation((request) => {
            if (failSecondProject && prepared.mock.calls.length === 2) {
              throw preparationError;
            }
            return collect(request);
          });
          spies.push(
            vi
              .spyOn(runtimeGovernance, 'recordRuntimeDependencyGovernance')
              .mockImplementation(() => {
                throw referenceError;
              }),
          );
          const route = vi.spyOn(graphPhases, 'runGraphRoutePhase');
          const projectReferences = vi.spyOn(
            graphPhases,
            'runProjectReferencePhase',
          );
          const completeness = vi.spyOn(
            graphPhases,
            'runReferenceCompletenessPhase',
          );
          spies.push(route, projectReferences, completeness);

          await expect(
            isRunGraphCheckImpl(fixture.config, { preflight }),
          ).rejects.toBe(failSecondProject ? preparationError : referenceError);
          expect(prepared).toHaveBeenCalledTimes(2);
          for (const phase of [route, projectReferences, completeness]) {
            expect(phase).toHaveBeenCalledTimes(failSecondProject ? 0 : 1);
          }
        } finally {
          for (const spy of spies) spy.mockRestore();
          preflight.dispose();
        }
      });
    },
  );

  it('formats thrown graph check errors as summary reports in flow mode', async () => {
    const task = {
      fail: vi.fn(),
      info: vi.fn(),
      pass: vi.fn(),
      skip: vi.fn(),
      warn: vi.fn(),
    };
    const flow = {
      interactive: false,
      start: vi.fn(() => task),
    } as unknown as NonNullable<RunGraphCheckOptions['flow']>;
    await withGraphErrorSpy({}, async (fixture, getErrors) => {
      await expect(
        isRunGraphCheck(fixture.config, {
          clearScreen: false,
          flow,
          generatedGraphProvider: async () => {
            throw new Error(
              [
                'Unsupported auto checker source file extension:',
                '  scope: packages/create-vite/template-svelte-ts/tsconfig.json',
                '  extension: .svelte',
                '  example: packages/create-vite/template-svelte-ts/src/App.svelte',
                '  reason: auto checker mode can only route TypeScript, JavaScript, JSON, and Vue source scopes.',
                '  fix: move this file to an explicit checker scope or configure regions.checkers manually.',
              ].join('\n'),
            );
          },
        }),
      ).resolves.toBe(false);

      const errors = stripAnsi(getErrors());

      for (const expectedText of [
        'Graph check summary',
        '│ Found 1 check issue.',
        '│ Top rules: LIMINA_GRAPH_CHECK_FAILED (1)',
        'Unsupported auto checker source file extension:',
        'scope: packages/create-vite/template-svelte-ts/tsconfig.json',
        'extension: .svelte',
        'example: packages/create-vite/template-svelte-ts/src/App.svelte',
        'reason: auto checker mode can only route',
      ]) {
        expect(errors).toContain(expectedText);
      }
      expect(errors).not.toContain('graph check failed: Unsupported');
      expect(task.fail).toHaveBeenCalledWith('graph check failed');
    });
  });

  it('reports extra references at the validated generated-graph seam', async () => {
    await withFixture(
      createManualWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource: 'export const value = 1;\n',
      }),
      async (fixture) => {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
          {
            generatedGraphProvider: async () =>
              createManualGeneratedGraph(fixture.rootDir),
          },
        );

        expect(passed).toBe(false);
        expect(issues).toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphReferenceExtra,
            task: 'graph:check',
          }),
        );
      },
    );
  });

  it.each([
    {
      name: 'declared dependency',
      declared: true,
      targetNamed: true,
      sourceNamed: true,
      deny: false,
      rootActive: false,
      code: undefined,
    },
    {
      name: 'undeclared dependency',
      declared: false,
      targetNamed: true,
      sourceNamed: true,
      deny: false,
      rootActive: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    },
    {
      name: 'nameless target',
      declared: true,
      targetNamed: false,
      sourceNamed: true,
      deny: false,
      rootActive: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspacePackageNameMissing,
    },
    {
      name: 'nameless source',
      declared: true,
      targetNamed: true,
      sourceNamed: false,
      deny: false,
      rootActive: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspacePackageNameMissing,
    },
    {
      name: 'denied dependency',
      declared: true,
      targetNamed: true,
      sourceNamed: true,
      deny: true,
      rootActive: false,
      code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
    },
    {
      name: 'activated root package',
      declared: false,
      targetNamed: true,
      sourceNamed: true,
      deny: false,
      rootActive: true,
      code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceDependencyUndeclared,
    },
  ])(
    'keeps original package identity for an implicit reference: $name',
    async (variant) => {
      await withFixture(
        {
          'pnpm-workspace.yaml': variant.rootActive
            ? 'packages: [".", "packages/*"]'
            : 'packages: ["packages/*"]',
          'packages/a/package.json': stringifyConfig({
            ...(variant.sourceNamed && { name: '@fixture/a' }),
            private: true,
            ...(variant.declared && {
              dependencies: { '@fixture/b': 'workspace:*' },
            }),
          }),
          'packages/b/package.json': stringifyConfig({
            ...(variant.targetNamed && { name: '@fixture/b' }),
            private: true,
          }),
          'packages/a/src/index.ts': 'export const a = 1;',
          'packages/b/src/index.ts': 'export const b = 2;',
          'packages/a/tsconfig.lib.json': stringifyConfig({
            compilerOptions: { ...buildCompilerOptions, noEmit: true },
            include: ['src'],
            liminaOptions: {
              implicitRefs: [
                {
                  path: '../b/tsconfig.lib.json',
                  reason: 'Loaded by a generated runtime manifest.',
                },
              ],
            },
          }),
          'packages/b/tsconfig.lib.json': typecheckConfig(['src']),
        },
        async (fixture) => {
          const { issues, passed } = await runGraphCheckWithIssues(
            fixture.config,
          );
          expect(passed).toBe(variant.code === undefined);
          if (variant.code !== undefined) {
            expect(issues).toContainEqual(
              expect.objectContaining({
                code: variant.code,
                task: 'graph:check',
              }),
            );
          }
        },
        {
          graph: {
            rules: variant.deny
              ? [
                  {
                    from: 'packages/a/tsconfig.lib.json',
                    deny: {
                      deps: [
                        {
                          name: '@fixture/b',
                          reason: 'runtime must not depend on node internals',
                        },
                      ],
                    },
                  },
                ]
              : [],
          },
        },
      );
    },
  );

  it.each<{
    checkers?: NonNullable<ResolvedLiminaConfig['regions']>['checkers'];
    expected: boolean;
    files: () => Record<string, string>;
    graph?: GraphConfig;
    linkInternal?: boolean;
    name: string;
  }>([
    {
      expected: false,
      files: () => createLocalBoundaryFiles({ limina: 'runtime' }),
      graph: denyNodeReference,
      name: 'denies imports to configured declaration refs for labeled projects',
    },
    {
      expected: true,
      files: () => createLocalBoundaryFiles({}),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.node.json',
            deny: {
              refs: [
                {
                  path: 'app/tsconfig.runtime.json',
                  reason: 'only applies to node project',
                },
              ],
            },
          },
        ],
      },
      name: 'does not apply graph rules to non-matching source projects',
    },
    {
      expected: true,
      files: () => createLocalBoundaryFiles({}),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            allow: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'Loaded through generated runtime declarations.',
                },
              ],
            },
          },
        ],
      },
      name: 'allows references matched by allow.refs whitelist',
    },
    {
      expected: true,
      files: () => createLocalBoundaryFiles({}),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            allow: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'Generated declaration references runtime internals.',
                },
              ],
            },
          },
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              deps: [
                {
                  name: 'node:*',
                  reason: 'runtime code must not import Node builtins',
                },
              ],
            },
          },
        ],
      },
      name: 'applies multiple matching graph rules in conjunction',
    },
    {
      expected: false,
      files: () =>
        createLocalBoundaryFiles({
          runtimeSource: 'export const runtimeValue = 1;\n',
        }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            allow: {
              refs: [{ path: 'app/tsconfig.node.json', reason: '' }],
            },
          },
        ],
      },
      name: 'rejects invalid graph rule allow refs',
    },
    {
      expected: true,
      files: () => ({
        'app/node.ts': 'export const nodeValue = 1;\n',
        'app/runtime.ts': 'export const runtimeValue = 1;\n',
        'app/tsconfig.node.json': typecheckConfig(['node.ts']),
        'app/tsconfig.runtime.json': stringifyConfig({
          compilerOptions: { ...buildCompilerOptions, noEmit: true },
          include: ['runtime.ts'],
          liminaOptions: {
            implicitRefs: [
              {
                path: './tsconfig.node.json',
                reason: 'Loaded by a generated runtime manifest.',
              },
            ],
          },
        }),
      }),
      name: 'accepts implicit references not proven by static imports',
    },
    {
      expected: false,
      files: () => ({
        'app/node.ts': 'export const nodeValue = 1;\n',
        'app/runtime.ts': 'export const runtimeValue = 1;\n',
        'app/tsconfig.node.json': typecheckConfig(['node.ts']),
        'app/tsconfig.runtime.json': stringifyConfig({
          compilerOptions: { ...buildCompilerOptions, noEmit: true },
          include: ['runtime.ts'],
          liminaOptions: {
            implicitRefs: [
              {
                path: './tsconfig.node.json',
                reason: 'Loaded by a generated runtime manifest.',
              },
            ],
          },
        }),
      }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'runtime must not depend on node internals',
                },
              ],
            },
          },
        ],
      },
      name: 'keeps deny refs authoritative over implicit references',
    },
    {
      expected: false,
      files: () =>
        createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { z } from 'zod/v4';\nexport const runtimeValue = z;\n",
        }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              deps: [
                {
                  name: 'zod',
                  reason: 'runtime code must not import validation packages',
                },
              ],
            },
          },
        ],
      },
      name: 'denies raw third-party package subpath imports configured in deps',
    },
    {
      expected: false,
      files: () => ({
        ...createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { internalValue } from '#internal/value';\nexport const runtimeValue = internalValue;\n",
        }),
        'app/package.json': stringifyConfig({
          imports: { '#internal/*': './internal/*.ts' },
          name: '@example/app',
          type: 'module',
        }),
      }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              deps: [
                {
                  name: '#internal/*',
                  reason: 'runtime code must not import internal aliases',
                },
              ],
            },
          },
        ],
      },
      name: 'denies raw package.json imports configured in deps',
    },
    {
      expected: false,
      files: () =>
        createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { readFileSync } from 'node:fs';\nexport const runtimeValue = readFileSync;\n",
        }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              deps: [
                {
                  name: 'node:*',
                  reason: 'runtime code must not import Node builtins',
                },
              ],
            },
          },
        ],
      },
      name: 'denies Node builtin imports configured in deps',
    },
    {
      expected: false,
      files: () => ({
        ...createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { nodeValue } from '#node';\nexport const runtimeValue = nodeValue;\n",
        }),
        'app/package.json': stringifyConfig({
          imports: { '#node': './node.ts' },
          name: '@example/app',
          type: 'module',
        }),
      }),
      graph: denyNodeReference,
      name: 'denies package.json imports that resolve to configured declaration refs',
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      graph: {
        rules: [
          {
            from: 'packages/app/tsconfig.lib.json',
            deny: {
              refs: [
                {
                  path: 'packages/app/tsconfig.missing.json',
                  reason: 'missing ref should be rejected',
                },
              ],
            },
          },
        ],
      },
      name: 'reports graph ref rule targets outside the graph',
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
      graph: denyInternalDependency,
      linkInternal: true,
      name: 'denies imports to configured workspace deps',
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({
          appSource:
            "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
        }),
      graph: denyInternalDependency,
      name: 'denies relative imports into configured workspace deps',
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource:
            "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
        }),
      name: 'allows cross-package relative imports when declaration references are aligned',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () => createVueExportWorkspacePackageFiles(),
      linkInternal: true,
      name: 'requires project references for vue package exports selected by vue checker',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () =>
        createVueExportWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
        }),
      linkInternal: true,
      name: 'accepts referenced vue package exports selected by vue checker',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () =>
        createVueWorkspacePackageFiles({
          appSource:
            '<script setup lang="ts">\nimport { internalValue } from \'@example/internal\';\nconst value = internalValue;\n</script>\n',
        }),
      linkInternal: true,
      name: 'requires project references for workspace imports from Vue scripts',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () =>
        createVueWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource:
            '<script setup lang="ts">\nimport { internalValue } from \'@example/internal\';\nconst value = internalValue;\n</script>\n',
        }),
      linkInternal: true,
      name: 'accepts referenced workspace imports from Vue scripts',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () =>
        createVueWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource:
            '<script setup lang="ts">\nimport { internalValue } from \'../../internal/src/index\';\nconst value = internalValue;\n</script>\n',
        }),
      name: 'allows cross-package relative imports from Vue scripts when declaration references are aligned',
    },
    {
      checkers: vueCheckers,
      expected: true,
      files: () =>
        createVueWorkspacePackageFiles({
          appSource:
            "<script lang=\"ts\">\nexport { internalValue } from '@example/internal';\nvoid import('@example/internal');\n</script>\n",
        }),
      linkInternal: true,
      name: 'collects export-from and dynamic imports from Vue scripts',
    },
  ])('$name', async ({ checkers, expected, files, graph, linkInternal }) => {
    await withFixture(
      files(),
      async (fixture) => {
        if (linkInternal) await linkInternalPackage(fixture.rootDir);
        await expect(isRunGraphCheck(fixture.config)).resolves.toBe(expected);
      },
      { checkers, graph },
    );
  });

  it.each<{
    checkers?: NonNullable<ResolvedLiminaConfig['regions']>['checkers'];
    error: string | RegExp;
    files: () => Record<string, string>;
    graph?: GraphConfig;
    name: string;
  }>([
    {
      error: 'graph.rules[0].deny.workspaceDeps',
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      graph: {
        rules: [
          {
            from: 'packages/app/tsconfig.lib.json',
            deny: {
              workspaceDeps: [
                {
                  name: '@example/internal',
                  reason: 'runtime package must not consume internal directly',
                },
              ],
            },
          },
        ],
      } as unknown as GraphConfig,
      name: 'rejects removed deny.workspaceDeps graph rule config',
    },
    {
      error: 'graph.rules[0].deny.nodeBuiltins',
      files: () =>
        createLocalBoundaryFiles({
          runtimeSource: 'export const runtimeValue = 1;\n',
        }),
      graph: {
        rules: [
          {
            from: 'app/tsconfig.runtime.json',
            deny: {
              nodeBuiltins: [
                {
                  name: 'not-a-node-builtin',
                  reason: 'source check owns Node builtin deny rules',
                },
              ],
            },
          },
        ],
      } as unknown as GraphConfig,
      name: 'rejects removed deny.nodeBuiltins graph rule config',
    },
    {
      checkers: {
        tsc: { include: ['packages/ts/tsconfig.json'] },
        'vue-tsc': { include: ['packages/vue/tsconfig.json'] },
      },
      error:
        /Checker ownership conflict[\s\S]*checker: tsc[\s\S]*checker: vue-tsc/u,
      files: () => ({
        'packages/ts/tsconfig.json': solutionConfig([
          '../shared/tsconfig.json',
        ]),
        'packages/vue/tsconfig.json': solutionConfig([
          '../shared/tsconfig.json',
        ]),
        'packages/shared/package.json': stringifyConfig({
          name: '@example/shared',
          version: '0.0.0',
        }),
        'packages/shared/src/a.ts':
          "import { b } from './b';\nexport const a = b;\n",
        'packages/shared/src/b.ts': 'export const b = 1;\n',
        'packages/shared/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      }),
      name: 'rejects different primary checker owners reached through separate entries',
    },
  ])('$name', async ({ checkers, error, files, graph }) => {
    await withFixture(
      files(),
      async (fixture) => {
        await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(error);
      },
      { checkers, graph },
    );
  });

  it('denies require.resolve workspace deps configured in deps', async () => {
    await withFixture(
      createWorkspacePackageFiles({
        appSource:
          "export const internalPath = require.resolve('@example/internal');\n",
      }),
      async (fixture) => {
        await linkInternalPackage(fixture.rootDir);

        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );

        expect(passed).toBe(false);
        expect(issues).toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
            packageName: '@example/internal',
            title: 'Denied graph access',
          }),
        );
        expect(issues).not.toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
          }),
        );
      },
      { graph: denyInternalDependency },
    );
  });

  it.each([
    { specifier: '../../internal/src/index', passed: false },
    { specifier: '@example/internal', passed: false },
  ])(
    'applies Vue deny.refs to compilation obligations for $specifier',
    async ({ specifier, passed }) => {
      await withFixture(
        createVueWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource: `<script setup lang="ts">\nimport { internalValue } from '${specifier}';\nconst value = internalValue;\n</script>\n`,
          limina: 'runtime',
        }),
        async (fixture) => {
          await linkInternalPackage(fixture.rootDir);

          // Both direct relative imports and workspace package-source symlinks
          // resolving to governed source files produce project references.
          await expect(isRunGraphCheck(fixture.config)).resolves.toBe(passed);
        },
        {
          checkers: vueCheckers,
          graph: {
            rules: [
              {
                from: 'packages/app/tsconfig.vue.json',
                deny: {
                  refs: [
                    {
                      path: 'packages/internal/tsconfig.lib.json',
                      reason: 'runtime Vue code must not depend on internal',
                    },
                  ],
                },
              },
            ],
          },
        },
      );
    },
  );

  it.each(['new', 'changed', 'removed'])(
    'checks a %s declaration leaf without treating missing references as satisfied',
    async (state) => {
      await withFixture(
        createLocalBoundaryFiles({ limina: 'runtime' }),
        async (fixture) => {
          const config = { ...fixture.config, cache: false as const };
          const preflight = resolvePreflight(config, {}, 'graph:check');
          try {
            const graph = await preflight.ensureGeneratedGraph();
            const source = fixture.path('app/tsconfig.node.json');
            const leaf = graph.sourceToDts.get('tsc')!.get(source)!;
            if (state === 'removed') {
              await preflight.ensureGeneratedArtifactsMaterialized();
              await rm(leaf);
            } else if (state === 'changed') {
              await mkdir(path.dirname(leaf), { recursive: true });
              await writeFile(leaf, `${graph.generatedFiles.get(leaf)!}\n`);
            }
            const prepare = vi.spyOn(
              preflight.providers.facts,
              'prepareSemanticProjectDependencies',
            );
            const { issues, passed } = await runGraphCheckWithIssues(config, {
              preflight,
            });
            expect(passed).toBe(false);
            const denied = issues.filter(
              (issue) =>
                issue.code === LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
            );
            expect(denied).toHaveLength(2);
            const evidence = denied.flatMap((issue) => issue.evidence ?? []);
            expect(evidence.map((item) => item.label)).toEqual(
              expect.arrayContaining(['import', 'referenced project']),
            );
            const contexts = prepare.mock.calls.map(
              ([request]) => request.context.configPath,
            );
            if (state === 'new') {
              expect(contexts).toContain(source);
              expect(contexts).not.toContain(leaf);
              await expect(readFile(leaf)).rejects.toMatchObject({
                code: 'ENOENT',
              });
            } else {
              expect(contexts).toContain(leaf);
            }
          } finally {
            preflight.dispose();
          }
        },
        { graph: denyNodeReference },
      );
    },
  );

  it('reuses locked source Native context for unmodified generated dts leaves without duplicating denied findings, and falls back when a dts leaf is tampered on disk', async () => {
    await withFixture(
      {
        'packages/app/package.json': stringifyConfig({
          dependencies: { '@example/internal': 'workspace:*' },
          name: '@example/app',
          type: 'module',
        }),
        'packages/app/src/index.ts':
          "import { value } from '../../internal/src/index';\nexport const appValue = value + 1;\n",
        'packages/app/tsconfig.json': stringifyConfig({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            noLib: true,
            strict: true,
            target: 'ESNext',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/internal/package.json': stringifyConfig({
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/src/index.ts': 'export const value = 1;\n',
        'packages/internal/tsconfig.json': stringifyConfig({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            noLib: true,
            strict: true,
            target: 'ESNext',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
        'tsconfig.json': solutionConfig([
          './packages/app/tsconfig.json',
          './packages/internal/tsconfig.json',
        ]),
      },
      async (fixture) => {
        const preflight = new LiminaPreflightManager({
          config: fixture.config,
        });
        try {
          const receipt =
            await preflight.ensureGeneratedArtifactsMaterialized();
          const appSourceConfig = fixture.path('packages/app/tsconfig.json');
          const appDtsConfig = receipt.graph.sourceToDts
            .get('tsc')!
            .get(appSourceConfig)!;

          // Positive control: graph:check reuses the source Native context without
          // creating any .dts.json Native context or emitting duplicate denied-import findings.
          const prepareSpy = vi.spyOn(
            preflight.providers.facts,
            'prepareSemanticProjectDependencies',
          );
          const issues: NonNullable<RunGraphCheckOptions['issues']> = [];
          const isPassed = await isRunGraphCheckImpl(fixture.config, {
            issues,
            preflight,
            report: { defer: true },
          });
          expect(isPassed).toBe(false);
          const deniedIssues = issues.filter(
            (issue) =>
              issue.code === LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
          );
          expect(deniedIssues).toHaveLength(1);
          expect(deniedIssues[0]).toMatchObject({
            code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
            title: 'Denied graph access',
          });
          expect(deniedIssues[0]?.evidence).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ label: 'referenced project' }),
              expect.objectContaining({ label: 'denied reference' }),
            ]),
          );
          const preparedConfigs = prepareSpy.mock.calls.map(([request]) =>
            normalizeAbsolutePath(request.context.configPath),
          );
          expect(preparedConfigs).toContain(
            normalizeAbsolutePath(appSourceConfig),
          );
          expect(preparedConfigs).not.toContain(
            normalizeAbsolutePath(appDtsConfig),
          );

          // Negative control: tampering with the generated .dts.json on disk after
          // materialization removes its project reference; graph:check must detect
          // the mismatch, fall back to direct .dts.json Native collection, and report
          // the denied import finding.
          const tamperedPreflight = new LiminaPreflightManager({
            config: fixture.config,
          });
          try {
            await tamperedPreflight.ensureGeneratedArtifactsMaterialized();
            const dtsJson = JSON.parse(
              await readFile(appDtsConfig, 'utf8'),
            ) as {
              references?: unknown[];
            };
            dtsJson.references = [];
            await writeFile(appDtsConfig, JSON.stringify(dtsJson, null, 2));

            const tamperedPrepareSpy = vi.spyOn(
              tamperedPreflight.providers.facts,
              'prepareSemanticProjectDependencies',
            );
            const tamperedIssues: NonNullable<RunGraphCheckOptions['issues']> =
              [];
            const isTamperedPassed = await isRunGraphCheckImpl(fixture.config, {
              issues: tamperedIssues,
              preflight: tamperedPreflight,
              report: { defer: true },
            });
            expect(isTamperedPassed).toBe(false);
            const expectedImportDeniedEvidence = expect.arrayContaining([
              expect.objectContaining({ label: 'import' }),
              expect.objectContaining({ label: 'denied reference' }),
            ]);
            expect(tamperedIssues).toContainEqual(
              expect.objectContaining({
                code: LIMINA_CHECK_ISSUE_CODES.graphAccessDenied,
                evidence: expectedImportDeniedEvidence,
              }),
            );
            const tamperedPreparedConfigs = tamperedPrepareSpy.mock.calls.map(
              ([request]) => normalizeAbsolutePath(request.context.configPath),
            );
            expect(tamperedPreparedConfigs).toContain(
              normalizeAbsolutePath(appDtsConfig),
            );
          } finally {
            tamperedPreflight.dispose();
          }
        } finally {
          preflight.dispose();
        }
      },
      {
        graph: {
          rules: [
            {
              from: 'packages/app/tsconfig.json',
              deny: {
                refs: [
                  {
                    path: 'packages/internal/tsconfig.json',
                    reason: 'runtime must not reference internal',
                  },
                ],
              },
            },
          ],
        },
      },
    );
  });
});
