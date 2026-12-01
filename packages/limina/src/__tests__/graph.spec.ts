import type { GraphConfig, ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { parseProject } from '#core/import-graph/context';
import { normalizeAbsolutePath } from '#utils/path';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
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
import { LiminaPreflightManager } from '../preflight';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { readFixtureSourceCoverage } from './helpers/native-coverage';
import { createFixturePathResolver } from './helpers/path';

const requireFromTest = createRequire(import.meta.url);
const ANSI_ESCAPE = String.fromCodePoint(0x1b);
const ANSI_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[[\d:;<=>?]*[\u0020-\u002F]*[\u0040-\u007E]`,
  'gu',
);
const defaultCheckers: NonNullable<ResolvedLiminaConfig['scope']>['checkers'] =
  {
    tsc: {
      include: ['tsconfig.json', '**/tsconfig.json'],
    },
  };

function stripAnsi(value: string): string {
  return value.replaceAll(ANSI_PATTERN, '');
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

function isFixtureSourceLeafConfig(relativePath: string): boolean {
  const fileName = path.posix.basename(relativePath);

  return (
    /^tsconfig(?:\..+)?\.json$/u.test(fileName) &&
    fileName !== 'tsconfig.json' &&
    !/\.dts\.json$/u.test(fileName) &&
    !/\.build\.json$/u.test(fileName) &&
    !/\.base\.json$/u.test(fileName) &&
    !/\.check\.json$/u.test(fileName)
  );
}

function addFixtureEntryConfigs(
  files: Record<string, string>,
): Record<string, string> {
  const output = { ...files };
  const referencesByDirectory = new Map<string, string[]>();

  for (const relativePath of Object.keys(files)) {
    if (!isFixtureSourceLeafConfig(relativePath)) {
      continue;
    }

    const directory = path.posix.dirname(relativePath);
    const references = referencesByDirectory.get(directory) ?? [];

    references.push(`./${path.posix.basename(relativePath)}`);
    referencesByDirectory.set(directory, references);
  }

  for (const [directory, references] of referencesByDirectory) {
    const entryPath =
      directory === '.'
        ? 'tsconfig.json'
        : path.posix.join(directory, 'tsconfig.json');

    if (Object.hasOwn(output, entryPath)) {
      continue;
    }

    output[entryPath] = stringifyConfig({
      files: [],
      references: references
        .sort((left, right) => Number(left > right) - Number(left < right))
        .map((reference) => ({ path: reference })),
    });
  }

  return output;
}

async function createFixture(
  files: Record<string, string>,
  graph?: GraphConfig,
  checkers: NonNullable<
    ResolvedLiminaConfig['scope']
  >['checkers'] = defaultCheckers,
): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  rootDir: string;
  path: (...segments: string[]) => string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-graph-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  const fixtureFiles = addFixtureEntryConfigs({
    'package.json': stringifyConfig({
      name: 'root',
      private: true,
    }),
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  });

  for (const [relativePath, text] of Object.entries(fixtureFiles)) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }
  const vueTscPackagePath = requireFromTest.resolve('vue-tsc/package.json');
  const nodeModulesDirectory = path.join(rootDirectory, 'node_modules');
  await mkdir(nodeModulesDirectory, { recursive: true });
  await symlink(
    path.dirname(vueTscPackagePath),
    path.join(nodeModulesDirectory, 'vue-tsc'),
    'junction',
  );

  return {
    cleanup: async () => {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    },
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
      scope: { checkers },
      ...(graph !== undefined && { graph }),
    }),
    rootDir: rootDirectory,
    path: createFixturePathResolver(rootDirectory),
  };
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

function stringifyConfig(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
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
  limina?: unknown,
): string {
  return stringifyConfig({
    ...(limina !== undefined && {
      liminaOptions: {
        graphRules: Array.isArray(limina) ? limina : [limina],
      },
    }),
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
    ...(options.limina !== undefined && {
      liminaOptions: {
        graphRules: Array.isArray(options.limina)
          ? options.limina
          : [options.limina],
      },
    }),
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
  entryRelativePath = 'tsconfig.build.json',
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
    'tsconfig.build.json': stringifyConfig({
      files: [],
      references: [
        {
          path: './app/tsconfig.node.dts.json',
        },
        {
          path: './app/tsconfig.runtime.dts.json',
        },
      ],
    }),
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
    'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
    'tsconfig.build.json': stringifyConfig({
      files: [],
      references: [
        {
          path: './packages/internal/tsconfig.lib.dts.json',
        },
        {
          path: './packages/app/tsconfig.lib.dts.json',
        },
      ],
    }),
  };
}

function createManualWorkspacePackageFiles(options: {
  appReferences?: string[];
  appSource: string;
}): Record<string, string> {
  return {
    ...createWorkspacePackageFiles(options),
    'packages/app/tsconfig.lib.dts.json': generatedDtsConfig({
      include: ['src/**/*.ts'],
      references: options.appReferences,
      sourceConfig: './tsconfig.lib.json',
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/internal/tsconfig.lib.dts.json': generatedDtsConfig({
      include: ['src/**/*.ts'],
      sourceConfig: './tsconfig.lib.json',
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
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
    'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
    'tsconfig.build.json': stringifyConfig({
      files: [],
      references: [
        {
          path: './packages/internal/tsconfig.lib.dts.json',
        },
        {
          path: './packages/app/tsconfig.lib.dts.json',
        },
      ],
    }),
  };
}

const denyNodeReference: GraphConfig = {
  rules: {
    runtime: {
      deny: {
        refs: [
          {
            path: 'app/tsconfig.node.json',
            reason: 'runtime code must not depend on node internals',
          },
        ],
      },
    },
  },
};

const denyInternalDependency: GraphConfig = {
  rules: {
    runtime: {
      deny: {
        deps: [
          {
            name: '@example/internal',
            reason: 'runtime package must not consume internal directly',
          },
        ],
      },
    },
  },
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
    'tsconfig.vue.build.json': stringifyConfig({
      files: [],
      references: [
        {
          path: './packages/internal/tsconfig.lib.dts.json',
        },
        {
          path: './packages/app/tsconfig.vue.dts.json',
        },
      ],
    }),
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
    'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
    'tsconfig.vue.build.json': stringifyConfig({
      files: [],
      references: [
        {
          path: './packages/internal/tsconfig.lib.dts.json',
        },
        {
          path: './packages/app/tsconfig.vue.dts.json',
        },
      ],
    }),
  };
}

interface ConditionProjectFixture {
  customConditions?: string[];
  name: string;
  references?: string[];
  source: string;
}

function conditionCompilerOptions(
  customConditions: string[] | undefined,
): Record<string, unknown> {
  return customConditions === undefined
    ? {}
    : {
        customConditions,
      };
}

function createNativeConditionFiles(
  projects: ConditionProjectFixture[],
): Record<string, string> {
  const files: Record<string, string> = {
    'tsconfig.build.json': stringifyConfig({
      files: [],
      references: projects.map((project) => ({
        path: `./app/tsconfig.${project.name}.dts.json`,
      })),
    }),
  };

  for (const project of projects) {
    const compilerOptions = conditionCompilerOptions(project.customConditions);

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

function _createRootWorkspaceDependencyFiles(options: {
  rootDependencies?: Record<string, string>;
  rootSource: string;
  rootTsconfigInclude?: string[];
}): Record<string, string> {
  return {
    'package.json': stringifyConfig({
      devDependencies: options.rootDependencies ?? {
        '@example/internal': 'workspace:*',
      },
      name: '@example/root',
      private: true,
      type: 'module',
    }),
    'packages/internal/package.json': stringifyConfig({
      exports: {
        '.': './src/index.ts',
      },
      name: '@example/internal',
      type: 'module',
    }),
    'packages/internal/src/index.ts':
      'export type InternalValue = number;\nexport const internalValue = 1;\n',
    'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
    'scripts/index.ts': options.rootSource,
    'tsconfig.build.json': stringifyConfig({
      files: [],
      references: [],
    }),
    'tsconfig.json': typecheckConfig(
      options.rootTsconfigInclude ?? ['scripts/**/*.ts'],
    ),
  };
}

describe('runGraphExport workspace validation', () => {
  it('fails validation before creating an export for a same-root overlap', async () => {
    const fixture = await createFixture({
      'app/package.json': stringifyConfig({
        name: '@example/app',
        private: true,
      }),
      'app/pnpm-workspace.yaml': 'packages: []\n',
    });
    const outputPath = path.join(fixture.rootDir, 'output', 'graph.json');

    try {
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
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('runGraphCheck checker entry', () => {
  it.each([
    { declarationDir: './.tsbuild', outDir: undefined, passed: true },
    { declarationDir: undefined, outDir: './.tsbuild', passed: false },
  ])(
    'checks the declaration write directory with outDir=$outDir',
    async (options) => {
      const fixture = await createFixture({
        'app/src/index.ts': 'export const answer = 1;\n',
        'app/tsconfig.lib.dts.json': generatedDtsConfig({
          compilerOptions: {
            declarationDir: options.declarationDir,
            outDir: options.outDir,
          },
          include: ['src/**/*.ts'],
          sourceConfig: './tsconfig.lib.json',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'tsconfig.build.json': stringifyConfig({
          files: [],
          references: [{ path: './app/tsconfig.lib.dts.json' }],
        }),
      });
      try {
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
      } finally {
        await fixture.cleanup();
      }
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
      const fixture = await createFixture({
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
      });
      const preflight = new LiminaPreflightManager({ config: fixture.config });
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
        expect(crossPackageEdges).toHaveLength(Number(fileName === 'index.ts'));
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('does not duplicate source-owned diagnostics for physical or missing resources', async () => {
    const fixture = await createFixture({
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
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [{ path: './app/tsconfig.lib.dts.json' }],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);

      expect(passed).toBe(true);
      expect(
        issues.filter((issue) => issue.code.includes('RESOURCE_MODULE')),
      ).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts reordered object keys and custom condition sets in companion configs', async () => {
    const fixture = await createFixture({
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
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './app/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      const findings: GraphFinding[] = [];

      addTypecheckParityProblems(
        fixture.config,
        parseProject(
          fixture.config,
          path.join(fixture.rootDir, 'app/tsconfig.lib.dts.json'),
        ),
        findings,
        createCheckCounter(),
      );

      expect(findings).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'app/src/index.ts': 'export const value = 1;\n',
        'app/tsconfig.lib.dts.json': generatedDtsConfig({
          compilerOptions: {
            allowImportingTsExtensions: declarationAllow,
            rewriteRelativeImportExtensions: false,
          },
          include: ['src/**/*.ts'],
          sourceConfig: './tsconfig.lib.json',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
          allowImportingTsExtensions: sourceAllow,
          rewriteRelativeImportExtensions: sourceRewrite,
        }),
      });

      try {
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
        expect(findings).toHaveLength(expectedFindings);
        if (expectedFindings > 0) {
          expect(findings[0]?.facts).toMatchObject({
            kind: 'typecheck-parity',
            optionName: 'allowImportingTsExtensions',
          });
        }
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('keeps compiler option target arrays order-sensitive', async () => {
    const fixture = await createFixture({
      'app/src/index.ts': 'export const value = 1;\n',
      'app/tsconfig.lib.dts.json': generatedDtsConfig({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@example/shared': ['./src/first.ts', './src/second.ts'],
          },
        },
        include: ['src/**/*.ts'],
        sourceConfig: './tsconfig.lib.json',
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
        baseUrl: '.',
        paths: {
          '@example/shared': ['./src/second.ts', './src/first.ts'],
        },
      }),
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './app/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      const findings: GraphFinding[] = [];

      addTypecheckParityProblems(
        fixture.config,
        parseProject(
          fixture.config,
          path.join(fixture.rootDir, 'app/tsconfig.lib.dts.json'),
        ),
        findings,
        createCheckCounter(),
      );

      expect(
        findings
          .flatMap((finding) => finding.presentation.detailLines)
          .join('\n'),
      ).toContain('option: compilerOptions.paths');
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports generated reference cycles from mutual source imports', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': stringifyConfig({
        dependencies: {
          '@example/b': 'workspace:*',
        },
        name: '@example/a',
        type: 'module',
      }),
      'packages/a/src/index.ts':
        "import { bValue } from '../../b/src/index';\nexport const aValue = bValue;\n",
      'packages/a/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'packages/b/package.json': stringifyConfig({
        dependencies: {
          '@example/a': 'workspace:*',
        },
        name: '@example/b',
        type: 'module',
      }),
      'packages/b/src/index.ts':
        "import { aValue } from '../../a/src/index';\nexport const bValue = aValue;\n",
      'packages/b/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);
      const cycleIssues = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
      );
      const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

      expect(passed).toBe(false);
      expect(cycleIssues).toHaveLength(1);
      expect(detailText).toContain('references in cycle:');
      expect(detailText).toContain('packages/a/tsconfig.lib.dts.json');
      expect(detailText).toContain('packages/b/tsconfig.lib.dts.json');
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports self-cycles in generated declaration references', async () => {
    const fixture = await createFixture({
      'app/self.ts': 'export const self = 1;\n',
      'app/tsconfig.self.dts.json': generatedDtsConfig({
        include: ['self.ts'],
        references: ['./tsconfig.self.dts.json'],
        sourceConfig: './tsconfig.self.json',
        tsBuildInfoFile: './.tsbuild/self.tsbuildinfo',
      }),
      'app/tsconfig.self.json': typecheckConfig(['self.ts']),
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './app/tsconfig.self.dts.json',
          },
        ],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () =>
          createManualGeneratedGraph(fixture.rootDir),
      });
      const cycleIssues = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
      );
      const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

      expect(passed).toBe(false);
      expect(cycleIssues).toHaveLength(1);
      expect(cycleIssues[0]?.filePath).toBe('app/tsconfig.self.dts.json');
      expect(detailText).toContain(
        'app/tsconfig.self.dts.json -> app/tsconfig.self.dts.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports each generated reference SCC once', async () => {
    const fixture = await createFixture({
      'app/a.ts': 'export const a = 1;\n',
      'app/b.ts': 'export const b = 1;\n',
      'app/c.ts': 'export const c = 1;\n',
      'app/tsconfig.a.dts.json': generatedDtsConfig({
        include: ['a.ts'],
        references: ['./tsconfig.b.dts.json', './tsconfig.c.dts.json'],
        sourceConfig: './tsconfig.a.json',
        tsBuildInfoFile: './.tsbuild/a.tsbuildinfo',
      }),
      'app/tsconfig.a.json': typecheckConfig(['a.ts']),
      'app/tsconfig.b.dts.json': generatedDtsConfig({
        include: ['b.ts'],
        references: ['./tsconfig.c.dts.json'],
        sourceConfig: './tsconfig.b.json',
        tsBuildInfoFile: './.tsbuild/b.tsbuildinfo',
      }),
      'app/tsconfig.b.json': typecheckConfig(['b.ts']),
      'app/tsconfig.c.dts.json': generatedDtsConfig({
        include: ['c.ts'],
        references: ['./tsconfig.a.dts.json'],
        sourceConfig: './tsconfig.c.json',
        tsBuildInfoFile: './.tsbuild/c.tsbuildinfo',
      }),
      'app/tsconfig.c.json': typecheckConfig(['c.ts']),
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './app/tsconfig.a.dts.json',
          },
          {
            path: './app/tsconfig.b.dts.json',
          },
          {
            path: './app/tsconfig.c.dts.json',
          },
        ],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () =>
          createManualGeneratedGraph(fixture.rootDir),
      });
      const cycleIssues = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
      );
      const detailText = cycleIssues[0]?.detailLines?.join('\n') ?? '';

      expect(passed).toBe(false);
      expect(cycleIssues).toHaveLength(1);
      expect(detailText).toContain('app/tsconfig.a.dts.json');
      expect(detailText).toContain('app/tsconfig.b.dts.json');
      expect(detailText).toContain('app/tsconfig.c.dts.json');
      expect(detailText).toContain(
        'app/tsconfig.a.dts.json -> app/tsconfig.b.dts.json',
      );
      expect(detailText).toContain(
        'app/tsconfig.a.dts.json -> app/tsconfig.c.dts.json',
      );
      expect(detailText).toContain(
        'app/tsconfig.c.dts.json -> app/tsconfig.a.dts.json',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts acyclic generated declaration references', async () => {
    const fixture = await createFixture({
      'app/app.ts':
        "import { core } from './core';\nexport const app = core;\n",
      'app/core.ts':
        "import { shared } from './shared';\nexport const core = shared;\n",
      'app/shared.ts': 'export const shared = 1;\n',
      'app/tsconfig.app.json': typecheckConfig(['app.ts']),
      'app/tsconfig.core.json': typecheckConfig(['core.ts']),
      'app/tsconfig.shared.json': typecheckConfig(['shared.ts']),
      'tsconfig.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './app/tsconfig.app.json',
          },
          {
            path: './app/tsconfig.core.json',
          },
          {
            path: './app/tsconfig.shared.json',
          },
        ],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);
      const cycleIssues = issues.filter(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
      );

      expect(passed).toBe(true);
      expect(cycleIssues).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts empty custom conditions across declaration references', async () => {
    const fixture = await createFixture(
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
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts matching custom conditions across transitive declaration references', async () => {
    const customConditions = ['browser', 'source'];
    const fixture = await createFixture(
      createNativeConditionFiles([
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
      ]),
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves reordered native condition sets across references', async () => {
    const fixture = await createFixture(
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
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows distinct native conditions across direct declaration references', async () => {
    const fixture = await createFixture(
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
    );

    try {
      const result = await runGraphCheckWithIssues(fixture.config);
      expect(result.passed).toBe(true);
      expect(result.issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows distinct native conditions across transitive declaration references', async () => {
    const fixture = await createFixture(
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
    );

    try {
      const result = await runGraphCheckWithIssues(fixture.config);
      expect(result.passed).toBe(true);
      expect(result.issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows distinct native conditions in shared declaration subtrees', async () => {
    const fixture = await createFixture(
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
    );

    try {
      const result = await runGraphCheckWithIssues(fixture.config);
      expect(result.passed).toBe(true);
      expect(result.issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows artifact-facing exports when no workspace source import selects them', async () => {
    const fixture = await createFixture({
      'packages/internal/dist/index.d.ts':
        'export declare const value: number;\n',
      'packages/internal/dist/index.js': 'export const value = 1;\n',
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './dist/index.js',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows workspace imports that resolve through exports to dist declarations', async () => {
    const fixture = await createFixture({
      ...createWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
      'packages/internal/dist/index.d.ts':
        'export declare const internalValue: number;\n',
      'packages/internal/dist/index.js': 'export const internalValue = 1;\n',
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './dist/index.js',
        },
        name: '@example/internal',
        type: 'module',
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not require project references for declaration-family package providers', async () => {
    const fixture = await createFixture({
      ...createWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': {
            types: './src/index.d.ts',
          },
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.d.ts':
        'export declare const internalValue: number;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.d.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.d.ts']),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not reverse-map managed declarations into project references', async () => {
    const fixture = await createFixture(
      createManagedOutputWorkspacePackageFiles(),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('validates the graph snapshot instead of mutable generated files', async () => {
    const fixture = await createFixture(
      createManagedOutputWorkspacePackageFiles(),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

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

      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () => generatedGraph,
      });

      expect(passed).toBe(true);
      expect(issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('preserves graph-check declaration boundaries for unattributed output declarations', async () => {
    const fixture = await createFixture(
      createManagedOutputWorkspacePackageFiles({
        providerOwnedSource: false,
      }),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture(files);
      try {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/app',
          'packages/internal',
          '@example/internal',
        );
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('ignores unconsumed broken workspace exports', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        main: 'lib/index.js',
        types: 'lib/index.d.ts',
        exports: {
          '.': './lib/index.js',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);
      expect(passed).toBe(true);
      expect(issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts source package exports resolved by TypeScript without consulting Oxc', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': {
            types: './src/index.ts',
          },
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);
      expect(passed).toBe(true);
      expect(issues).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses TypeScript declaration resolutions for type-only exports unresolved by Oxc', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          './types': {
            types: './src/index.d.ts',
          },
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.d.ts':
        'export declare const value: number;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.d.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.d.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows runtime JavaScript package exports when governed source does not import them', async () => {
    const runtimeExportNames = [
      'file-00',
      'file-01',
      'file-02',
      'file-03',
      'file-04',
      'file-05',
    ];
    const runtimeExportFiles = Object.fromEntries(
      runtimeExportNames.map((exportName) => [
        `packages/internal/dist/${exportName}.js`,
        'export const value = 1;\n',
      ]),
    );
    const runtimeExports = Object.fromEntries(
      runtimeExportNames.map((exportName, index) => [
        index === 0 ? '.' : `./${exportName}`,
        `./dist/${exportName}.js`,
      ]),
    );
    const fixture = await createFixture({
      ...runtimeExportFiles,
      'packages/internal/package.json': stringifyConfig({
        exports: runtimeExports,
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports governed source imports that use package exports without type entries', async () => {
    const errorSpy = vi
      .spyOn(GraphLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      ...createWorkspacePackageFiles({
        appSource:
          "import { value } from '@example/internal/file-00';\nexport const result = value;\n",
      }),
      'packages/internal/dist/file-00.js': 'export const value = 1;\n',
      'packages/internal/package.json': stringifyConfig({
        exports: {
          './file-00': './dist/file-00.js',
        },
        name: '@example/internal',
        type: 'module',
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
      const errors = errorSpy.mock.calls.join('\n');

      expect(errors).toContain(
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
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reports missing references at the validated generated-graph seam', async () => {
    const fixture = await createFixture(
      createManualWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
      }),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      const graph = createManualGeneratedGraph(fixture.rootDir);
      graph.sourceConfigCoverage = readFixtureSourceCoverage([
        fixture.path('packages/app/tsconfig.lib.json'),
        fixture.path('packages/internal/tsconfig.lib.json'),
      ]);
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () => graph,
      });

      expect(passed).toBe(false);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
          task: 'graph:check',
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports a generated target outside checker reachability', async () => {
    const files = createManualWorkspacePackageFiles({
      appSource:
        "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
    });
    const generatedAppDtsRelativePath =
      '.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.lib.dts.json';
    files[generatedAppDtsRelativePath] = generatedDtsConfig({
      include: ['../../../../../../packages/app/src/**/*.ts'],
      sourceConfig: '../../../../../../packages/app/tsconfig.lib.json',
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    });
    files['tsconfig.build.json'] = stringifyConfig({
      files: [],
      references: [
        { path: `./${generatedAppDtsRelativePath}` },
        { path: './packages/internal/tsconfig.lib.dts.json' },
      ],
    });
    const fixture = await createFixture(files);

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      const generatedGraph = createManualGeneratedGraph(fixture.rootDir);
      generatedGraph.sourceConfigCoverage = readFixtureSourceCoverage([
        fixture.path('packages/app/tsconfig.lib.json'),
        fixture.path('packages/internal/tsconfig.lib.json'),
      ]);
      const appSourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/app/tsconfig.lib.json'),
      );
      const appDtsConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, generatedAppDtsRelativePath),
      );
      const internalSourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/internal/tsconfig.lib.json'),
      );
      const internalDtsConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/internal/tsconfig.lib.dts.json'),
      );
      const unreachableInternalDtsConfigPath = normalizeAbsolutePath(
        path.join(
          fixture.rootDir,
          '.limina/tsconfig/checkers/tsc/projects/packages/internal/tsconfig.lib.dts.json',
        ),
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
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture(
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
            liminaOptions: { graphRules: ['runtime'] },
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
        {
          rules: {
            runtime: deny
              ? {
                  deny: {
                    deps: [
                      {
                        name: '@fixture/b',
                        reason: 'application may not depend on b',
                      },
                    ],
                  },
                }
              : {},
          },
        },
      );
      try {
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
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('reports only the extra reference when an injected edge has no package request', async () => {
    const files = createManualWorkspacePackageFiles({
      appReferences: ['../internal/tsconfig.lib.dts.json'],
      appSource: 'export const value = 1;\n',
    });
    files['packages/app/package.json'] = stringifyConfig({
      name: '@example/app',
      type: 'module',
    });
    const fixture = await createFixture(files);

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () =>
          createManualGeneratedGraph(fixture.rootDir),
      });

      expect(passed).toBe(false);
      expect(issues).toEqual([
        expect.objectContaining({
          code: LIMINA_CHECK_ISSUE_CODES.graphReferenceExtra,
          task: 'graph:check',
        }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports only the extra reference for an injected edge into an unnamed scope', async () => {
    const files = createManualWorkspacePackageFiles({
      appReferences: ['../internal/tsconfig.lib.dts.json'],
      appSource: 'export const value = 1;\n',
    });
    files['packages/internal/package.json'] = stringifyConfig({
      exports: {
        '.': './src/index.ts',
      },
      type: 'module',
    });
    const fixture = await createFixture(files);

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () =>
          createManualGeneratedGraph(fixture.rootDir),
      });

      expect(passed).toBe(false);
      expect(issues).toEqual([
        expect.objectContaining({
          code: LIMINA_CHECK_ISSUE_CODES.graphReferenceExtra,
          task: 'graph:check',
        }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not require project references for require.resolve workspace imports', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource:
          "export const internalPath = require.resolve('@example/internal/runtime');\n",
      }),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts referenced source package exports selected by workspace imports', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource:
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects cross-checker declaration-provider components', async () => {
    const fixture = await createFixture(
      {
        'packages/app/src/index.ts':
          "import { themeValue } from '../../theme/src/index';\nexport const value = themeValue;\n",
        'packages/app/tsconfig.json': stringifyConfig({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'packages/theme/src/index.ts': 'export const themeValue = 1;\n',
        'packages/theme/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      undefined,
      {
        tsc: {
          include: ['packages/app/tsconfig.json'],
        },
        tsgo: {
          include: ['packages/theme/tsconfig.json'],
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(
        'Build checker ownership conflict',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not analyze an Astro file outside an explicit tsc owner observation set', async () => {
    const fixture = await createFixture(
      {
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
      },
      undefined,
      {
        tsc: {
          include: ['app/tsconfig.json'],
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('expands wildcard package exports before graph reference checks', async () => {
    const fixture = await createFixture({
      ...createWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource:
          "import { featureValue } from '@example/internal/features/a';\nexport const value = featureValue;\n",
      }),
      'packages/internal/package.json': stringifyConfig({
        exports: {
          './features/*': './src/features/*.ts',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/features/a.ts': 'export const featureValue = 1;\n',
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips null wildcard package exports because they deny access', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './src/index.ts',
          './types/internal/*': null,
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows cross-package source references with any declared dependency protocol', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': stringifyConfig({
        dependencies: {
          '@example/b': 'link:../b/dist',
        },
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
        exports: {
          '.': './src/index.ts',
        },
        name: '@example/b',
        type: 'module',
      }),
      'packages/b/src/index.ts': 'export const value = 1;\n',
      'packages/b/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/b/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/b/tsconfig.lib.dts.json',
          },
          {
            path: './packages/a/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/a',
        'packages/b',
        '@example/b',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts source package exports', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './src/index.ts',
          './package.json': './package.json',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts tsconfig-owned json package exports', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './src/index.ts',
          './schema.json': './schemas/schema.json',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/schemas/schema.json': '{ "title": "Internal" }\n',
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts', 'schemas/schema.json'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig([
        'src/**/*.ts',
        'schemas/schema.json',
      ]),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not inspect unselected package exports outside checker-reachable tsconfigs', async () => {
    const fixture = await createFixture({
      'packages/internal/package.json': stringifyConfig({
        exports: {
          '.': './src/index.ts',
          './schema.json': './schemas/schema.json',
        },
        name: '@example/internal',
        type: 'module',
      }),
      'packages/internal/schemas/schema.json': '{ "title": "Internal" }\n',
      'packages/internal/src/index.ts': 'export const value = 1;\n',
      'packages/internal/tsconfig.lib.dts.json': buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      'pnpm-workspace.yaml': `
packages:
  - packages/*
`,
      'tsconfig.build.json': stringifyConfig({
        files: [],
        references: [
          {
            path: './packages/internal/tsconfig.lib.dts.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('runGraphCheck graph rules', () => {
  it('denies imports to configured declaration refs for labeled projects', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
      }),
      denyNodeReference,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not apply graph rules to unlabeled declaration projects', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        runtimeReferences: ['./tsconfig.node.dts.json'],
      }),
      denyNodeReference,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports invalid graph rule entries', async () => {
    const errorSpy = vi
      .spyOn(GraphLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      {
        rules: {
          runtime: {
            deny: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: '',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
      const errors = stripAnsi(errorSpy.mock.calls.join('\n'));

      expect(errors).toContain('Graph check summary');
      expect(errors).toContain('│ Found 1 check issue.');
      expect(errors).toContain('│ Top rules: LIMINA_GRAPH_CONFIG_INVALID (1)');
      expect(errors).toContain('Invalid graph rule config:');
      expect(errors).toContain(
        'field: graph.rules.runtime.deny.refs[0].reason',
      );
      expect(errors).toContain('value: ""');
      expect(errors).toContain(
        'reason: deny.refs reason is required and must be a non-empty string.',
      );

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
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it.each([
    {
      field: 'graph.rules.runtime.experimental',
      graph: {
        rules: {
          runtime: {
            experimental: true,
          },
        },
      } as unknown as GraphConfig,
      reason: 'unknown graph rule field',
      structure: 'rule',
    },
    {
      field: 'graph.rules.runtime.allow.experimental',
      graph: {
        rules: {
          runtime: {
            allow: {
              experimental: true,
            },
          },
        },
      } as unknown as GraphConfig,
      reason: 'unknown graph rule allow field',
      structure: 'allow',
    },
    {
      field: 'graph.rules.runtime.deny.experimental',
      graph: {
        rules: {
          runtime: {
            deny: {
              experimental: true,
            },
          },
        },
      } as unknown as GraphConfig,
      reason: 'unknown graph rule deny field',
      structure: 'deny',
    },
  ])(
    'rejects neutral unknown graph $structure fields',
    async ({ field, graph }) => {
      const fixture = await createFixture(
        createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource: 'export const runtimeValue = 1;\n',
        }),
        graph,
      );

      try {
        await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(field);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([false, true])(
    'reports reference reduction errors in phase order (late preparation failure: %s)',
    async (failSecondProject) => {
      const fixture = await createFixture(createLocalBoundaryFiles({}));
      const preflight = new LiminaPreflightManager({ config: fixture.config });
      try {
        await preflight.ensureGeneratedGraph();
        const facts = preflight.providers.facts;
        const collect = facts.prepareSemanticProjectDependencies.bind(facts);
        const preparationError = new Error('second project unavailable');
        const referenceError = new Error('reference governance failed');
        const prepared = vi.spyOn(facts, 'prepareSemanticProjectDependencies');
        prepared.mockImplementation((request) => {
          if (failSecondProject && prepared.mock.calls.length === 2)
            throw preparationError;
          return collect(request);
        });
        vi.spyOn(
          runtimeGovernance,
          'recordRuntimeDependencyGovernance',
        ).mockImplementation(() => {
          throw referenceError;
        });
        const route = vi.spyOn(graphPhases, 'runGraphRoutePhase');
        const projectReferences = vi.spyOn(
          graphPhases,
          'runProjectReferencePhase',
        );
        const completeness = vi.spyOn(
          graphPhases,
          'runReferenceCompletenessPhase',
        );

        await expect(
          isRunGraphCheckImpl(fixture.config, { preflight }),
        ).rejects.toBe(failSecondProject ? preparationError : referenceError);
        expect(prepared).toHaveBeenCalledTimes(2);
        for (const phase of [route, projectReferences, completeness])
          expect(phase).toHaveBeenCalledTimes(failSecondProject ? 0 : 1);
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('formats thrown graph check errors as summary reports in flow mode', async () => {
    const errorSpy = vi
      .spyOn(GraphLogger, 'error')
      .mockImplementation(() => {});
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
    const fixture = await createFixture({});

    try {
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
                '  fix: move this file to an explicit checker scope or configure scope.checkers manually.',
              ].join('\n'),
            );
          },
        }),
      ).resolves.toBe(false);

      const errors = stripAnsi(errorSpy.mock.calls.join('\n'));

      expect(errors).toContain('Graph check summary');
      expect(errors).toContain('│ Found 1 check issue.');
      expect(errors).toContain('│ Top rules: LIMINA_GRAPH_CHECK_FAILED (1)');
      expect(errors).toContain(
        'Unsupported auto checker source file extension:',
      );
      expect(errors).toContain(
        'scope: packages/create-vite/template-svelte-ts/tsconfig.json',
      );
      expect(errors).toContain('extension: .svelte');
      expect(errors).toContain(
        'example: packages/create-vite/template-svelte-ts/src/App.svelte',
      );
      expect(errors).toContain('reason: auto checker mode can only route');
      expect(errors).not.toContain('graph check failed: Unsupported');
      expect(task.fail).toHaveBeenCalledWith('graph check failed');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reports extra references at the validated generated-graph seam', async () => {
    const fixture = await createFixture(
      createManualWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource: 'export const value = 1;\n',
      }),
    );

    try {
      const { issues, passed } = await runGraphCheckWithIssues(fixture.config, {
        generatedGraphProvider: async () =>
          createManualGeneratedGraph(fixture.rootDir),
      });

      expect(passed).toBe(false);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: LIMINA_CHECK_ISSUE_CODES.graphReferenceExtra,
          task: 'graph:check',
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows extra declaration references documented by graph rules', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeReferences: ['./tsconfig.node.dts.json'],
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      {
        rules: {
          runtime: {
            allow: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'Loaded through generated runtime declarations.',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('merges graph rules from multiple declaration labels', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: ['runtime', 'generated'],
        runtimeReferences: ['./tsconfig.node.dts.json'],
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      {
        rules: {
          generated: {
            allow: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'Generated declaration references runtime internals.',
                },
              ],
            },
          },
          runtime: {
            deny: {
              deps: [
                {
                  name: 'node:*',
                  reason: 'runtime code must not import Node builtins',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects invalid graph rule allow refs', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      {
        rules: {
          runtime: {
            allow: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: '',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture(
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
              graphRules: ['runtime'],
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
        {
          rules: {
            runtime: variant.deny
              ? {
                  deny: {
                    deps: [
                      {
                        name: '@fixture/b',
                        reason: 'runtime must not depend on node internals',
                      },
                    ],
                  },
                }
              : {},
          },
        },
      );
      try {
        const { issues, passed } = await runGraphCheckWithIssues(
          fixture.config,
        );
        expect(passed).toBe(variant.code === undefined);
        if (variant.code !== undefined)
          expect(issues).toContainEqual(
            expect.objectContaining({
              code: variant.code,
              task: 'graph:check',
            }),
          );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('accepts implicit references not proven by static imports', async () => {
    const fixture = await createFixture({
      'app/node.ts': 'export const nodeValue = 1;\n',
      'app/runtime.ts': 'export const runtimeValue = 1;\n',
      'app/tsconfig.node.json': typecheckConfig(['node.ts']),
      'app/tsconfig.runtime.json': stringifyConfig({
        compilerOptions: {
          ...buildCompilerOptions,
          noEmit: true,
        },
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
    });

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps deny refs authoritative over implicit references', async () => {
    const fixture = await createFixture(
      {
        'app/node.ts': 'export const nodeValue = 1;\n',
        'app/runtime.ts': 'export const runtimeValue = 1;\n',
        'app/tsconfig.node.json': typecheckConfig(['node.ts']),
        'app/tsconfig.runtime.json': stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['runtime.ts'],
          liminaOptions: {
            graphRules: ['runtime'],
            implicitRefs: [
              {
                path: './tsconfig.node.json',
                reason: 'Loaded by a generated runtime manifest.',
              },
            ],
          },
        }),
      },
      {
        rules: {
          runtime: {
            deny: {
              refs: [
                {
                  path: 'app/tsconfig.node.json',
                  reason: 'runtime must not depend on node internals',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects removed deny.workspaceDeps graph rule config', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource: 'export const value = 1;\n',
      }),
      {
        rules: {
          runtime: {
            deny: {
              workspaceDeps: [
                {
                  name: '@example/internal',
                  reason: 'runtime package must not consume internal directly',
                },
              ],
            },
          },
        },
      } as unknown as GraphConfig,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(
        'graph.rules.runtime.deny.workspaceDeps',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects removed deny.nodeBuiltins graph rule config', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource: 'export const runtimeValue = 1;\n',
      }),
      {
        rules: {
          runtime: {
            deny: {
              nodeBuiltins: [
                {
                  name: 'not-a-node-builtin',
                  reason: 'source check owns Node builtin deny rules',
                },
              ],
            },
          },
        },
      } as unknown as GraphConfig,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(
        'graph.rules.runtime.deny.nodeBuiltins',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies raw third-party package subpath imports configured in deps', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource:
          "import { z } from 'zod/v4';\nexport const runtimeValue = z;\n",
      }),
      {
        rules: {
          runtime: {
            deny: {
              deps: [
                {
                  name: 'zod',
                  reason: 'runtime code must not import validation packages',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies raw package.json imports configured in deps', async () => {
    const fixture = await createFixture(
      {
        ...createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { internalValue } from '#internal/value';\nexport const runtimeValue = internalValue;\n",
        }),
        'app/package.json': stringifyConfig({
          imports: {
            '#internal/*': './internal/*.ts',
          },
          name: '@example/app',
          type: 'module',
        }),
      },
      {
        rules: {
          runtime: {
            deny: {
              deps: [
                {
                  name: '#internal/*',
                  reason: 'runtime code must not import internal aliases',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies Node builtin imports configured in deps', async () => {
    const fixture = await createFixture(
      createLocalBoundaryFiles({
        limina: 'runtime',
        runtimeSource:
          "import { readFileSync } from 'node:fs';\nexport const runtimeValue = readFileSync;\n",
      }),
      {
        rules: {
          runtime: {
            deny: {
              deps: [
                {
                  name: 'node:*',
                  reason: 'runtime code must not import Node builtins',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies package.json imports that resolve to configured declaration refs', async () => {
    const fixture = await createFixture(
      {
        ...createLocalBoundaryFiles({
          limina: 'runtime',
          runtimeSource:
            "import { nodeValue } from '#node';\nexport const runtimeValue = nodeValue;\n",
        }),
        'app/package.json': stringifyConfig({
          imports: {
            '#node': './node.ts',
          },
          name: '@example/app',
          type: 'module',
        }),
      },
      denyNodeReference,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports graph ref rule targets outside the graph', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource: 'export const value = 1;\n',
      }),
      {
        rules: {
          runtime: {
            deny: {
              refs: [
                {
                  path: 'packages/app/tsconfig.missing.json',
                  reason: 'missing ref should be rejected',
                },
              ],
            },
          },
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies imports to configured workspace deps', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
      denyInternalDependency,
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies require.resolve workspace deps configured in deps', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource:
          "export const internalPath = require.resolve('@example/internal');\n",
      }),
      denyInternalDependency,
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      const { issues, passed } = await runGraphCheckWithIssues(fixture.config);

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
    } finally {
      await fixture.cleanup();
    }
  });

  it('denies relative imports into configured workspace deps', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appSource:
          "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
      }),
      denyInternalDependency,
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows cross-package relative imports when declaration references are aligned', async () => {
    const fixture = await createFixture(
      createWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource:
          "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
      }),
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('requires project references for vue package exports selected by vue checker', async () => {
    const fixture = await createFixture(
      createVueExportWorkspacePackageFiles(),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts referenced vue package exports selected by vue checker', async () => {
    const fixture = await createFixture(
      createVueExportWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
      }),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects different primary checker owners reached through separate entries', async () => {
    const fixture = await createFixture(
      {
        'packages/ts/tsconfig.json': stringifyConfig({
          files: [],
          references: [
            {
              path: '../shared/tsconfig.json',
            },
          ],
        }),
        'packages/vue/tsconfig.json': stringifyConfig({
          files: [],
          references: [
            {
              path: '../shared/tsconfig.json',
            },
          ],
        }),
        'packages/shared/package.json': stringifyConfig({
          name: '@example/shared',
          version: '0.0.0',
        }),
        'packages/shared/src/a.ts':
          "import { b } from './b';\nexport const a = b;\n",
        'packages/shared/src/b.ts': 'export const b = 1;\n',
        'packages/shared/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      undefined,
      {
        tsc: {
          include: ['packages/ts/tsconfig.json'],
        },
        'vue-tsc': {
          include: ['packages/vue/tsconfig.json'],
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).rejects.toThrow(
        /Checker ownership conflict[\s\S]*checker: tsc[\s\S]*checker: vue-tsc/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('requires project references for workspace imports from Vue scripts', async () => {
    const fixture = await createFixture(
      createVueWorkspacePackageFiles({
        appSource:
          '<script setup lang="ts">\nimport { internalValue } from \'@example/internal\';\nconst value = internalValue;\n</script>\n',
      }),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts referenced workspace imports from Vue scripts', async () => {
    const fixture = await createFixture(
      createVueWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource:
          '<script setup lang="ts">\nimport { internalValue } from \'@example/internal\';\nconst value = internalValue;\n</script>\n',
      }),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    { specifier: '../../internal/src/index', passed: false },
    { specifier: '@example/internal', passed: true },
  ])(
    'applies Vue deny.refs to compilation obligations for $specifier',
    async ({ specifier, passed }) => {
      const fixture = await createFixture(
        createVueWorkspacePackageFiles({
          appReferences: ['../internal/tsconfig.lib.dts.json'],
          appSource: `<script setup lang="ts">\nimport { internalValue } from '${specifier}';\nconst value = internalValue;\n</script>\n`,
          limina: 'runtime',
        }),
        {
          rules: {
            runtime: {
              deny: {
                refs: [
                  {
                    path: 'packages/internal/tsconfig.lib.json',
                    reason: 'runtime Vue code must not depend on internal',
                  },
                ],
              },
            },
          },
        },
        {
          'vue-tsc': {
            include: [
              'packages/app/tsconfig.json',
              'packages/internal/tsconfig.json',
            ],
          },
        },
      );

      try {
        await linkWorkspacePackage(
          fixture.rootDir,
          'packages/app',
          'packages/internal',
          '@example/internal',
        );

        // A package source is an external-library input, not a consumer emit
        // obligation. The relative import requires a real project reference.
        await expect(isRunGraphCheck(fixture.config)).resolves.toBe(passed);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('allows cross-package relative imports from Vue scripts when declaration references are aligned', async () => {
    const fixture = await createFixture(
      createVueWorkspacePackageFiles({
        appReferences: ['../internal/tsconfig.lib.dts.json'],
        appSource:
          '<script setup lang="ts">\nimport { internalValue } from \'../../internal/src/index\';\nconst value = internalValue;\n</script>\n',
      }),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('collects export-from and dynamic imports from Vue scripts', async () => {
    const fixture = await createFixture(
      createVueWorkspacePackageFiles({
        appSource:
          "<script lang=\"ts\">\nexport { internalValue } from '@example/internal';\nvoid import('@example/internal');\n</script>\n",
      }),
      undefined,
      {
        'vue-tsc': {
          include: [
            'packages/app/tsconfig.json',
            'packages/internal/tsconfig.json',
          ],
        },
      },
    );

    try {
      await linkWorkspacePackage(
        fixture.rootDir,
        'packages/app',
        'packages/internal',
        '@example/internal',
      );

      await expect(isRunGraphCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });
});
