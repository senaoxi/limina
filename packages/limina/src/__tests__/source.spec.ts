import type {
  GraphConfig,
  RegionScopeConfig,
  ResolvedLiminaConfig,
  SourceBoundaryConfig,
  SourceCheckConfig,
  SourceKnipWorkspaceConfig,
} from '#config/runner';
import { mkdir, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import {
  createSourceCheckIssue,
  type LiminaCheckIssue,
  readCheckIssueSnapshot,
  readSourceIssueSnapshot,
} from '../check-reporting/snapshot';
import { isRunSourceCheck } from '../commands/source';
import { sortCollectedIssues } from '../execution/issues';
import { createTaskProgressReporter } from '../execution/progress';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { LiminaOptionalToolMissingError } from '../execution/tools';
import { LiminaFlowReporter } from '../flow';
import { SourceLogger } from '../logger';
import { runPipelineWithResult } from '../pipeline/runner';
import { planPipelineSubscriptions } from '../pipeline/steps';
import { LiminaPreflightManager } from '../preflight';
import {
  createSourceUnusedModuleFinding,
  createSourceUnusedWorkspaceDependencyFinding,
} from '../source-check/findings';
import type { KnipCliInvocation } from '../source-check/knip';
import {
  formatSourceCheckHumanReport,
  SOURCE_ISSUE_CODES,
  type SourceCheckIssue,
} from '../source-check/report';
import { solutionConfig } from './helpers/fixture-config';
import {
  createTemporaryDirectory,
  stringifyConfig,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';
import { stripAnsi } from './helpers/terminal';

const PACKAGES_WORKSPACE_YAML = '\npackages:\n  - packages/*\n';
const APP_PACKAGES_WORKSPACE_YAML = '\npackages:\n  - app\n  - packages/*\n';
const DEFERRED_REPORT = { deferSnapshot: true, report: { defer: true } };

type SourceFixtureOptions =
  | GraphConfig
  | {
      graph?: GraphConfig;
      regionScope?: RegionScopeConfig;
      source?: SourceCheckConfig;
      sourceBoundary?: SourceBoundaryConfig;
    };

interface SourceFixture {
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  path: (...segments: string[]) => string;
  rootDir: string;
}

async function createFixture(
  files: Record<string, string>,
  options: SourceFixtureOptions = {},
): Promise<SourceFixture> {
  const rootDirectory = await createTemporaryDirectory('limina-source-');
  const fixtureFiles = {
    'package.json': stringifyConfig({
      name: 'root',
      private: true,
    }),
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  };

  await writeFiles(rootDirectory, fixtureFiles);

  const hasOptionsShape =
    Object.hasOwn(options, 'graph') ||
    Object.hasOwn(options, 'regionScope') ||
    Object.hasOwn(options, 'source') ||
    Object.hasOwn(options, 'sourceBoundary');
  const graph = hasOptionsShape
    ? (options as { graph?: GraphConfig }).graph
    : Object.hasOwn(options, 'rules')
      ? (options as GraphConfig)
      : undefined;
  const source = hasOptionsShape
    ? (options as { source?: SourceCheckConfig }).source
    : undefined;
  const regionScope = hasOptionsShape
    ? (options as { regionScope?: RegionScopeConfig }).regionScope
    : undefined;
  const sourceBoundary = hasOptionsShape
    ? (options as { sourceBoundary?: SourceBoundaryConfig }).sourceBoundary
    : undefined;

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
      regions: {
        checkers: {
          tsc: {
            include: ['tsconfig.json', '**/tsconfig.json'],
          },
        },
        source: sourceBoundary,
        scope: regionScope,
      },
      ...(graph !== undefined && { graph }),
      ...(source !== undefined && { source }),
    }),
    path: createFixturePathResolver(rootDirectory),
    rootDir: rootDirectory,
  };
}

async function withFixture<T>(
  files: Record<string, string>,
  run: (fixture: SourceFixture) => Promise<T>,
  options: SourceFixtureOptions = {},
): Promise<T> {
  const fixture = await createFixture(files, options);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function withSourceErrorSpy<T>(
  files: Record<string, string>,
  run: (fixture: SourceFixture, getErrors: () => string) => Promise<T>,
  options: SourceFixtureOptions = {},
): Promise<T> {
  const errorSpy = vi.spyOn(SourceLogger, 'error').mockImplementation(() => {});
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

async function withSourceInfoSpy<T>(
  files: Record<string, string>,
  run: (fixture: SourceFixture) => Promise<T>,
  options: SourceFixtureOptions = { source: { knip: false } },
): Promise<T> {
  const infoSpy = vi.spyOn(SourceLogger, 'info').mockImplementation(() => {});
  try {
    return await withFixture(files, run, options);
  } finally {
    infoSpy.mockRestore();
  }
}

function createSourceFlowCapture() {
  const chunks: string[] = [];
  const flow = new LiminaFlowReporter({
    env: { CI: 'true' },
    output: {
      write: (message) => {
        chunks.push(message);
      },
    },
    stdout: { isTTY: false },
  });
  const sourceTask = flow.tree('source check');
  sourceTask.start();

  return {
    chunks,
    progress: createTaskProgressReporter(sourceTask),
  };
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
  strict: true,
  target: 'ES2023',
  types: [],
};

function typecheckConfig(
  include: string[],
  compilerOptions?: Record<string, unknown>,
): string {
  return stringifyConfig({
    liminaOptions: {
      outputs: {},
    },
    compilerOptions: {
      ...buildCompilerOptions,
      noEmit: true,
      ...compilerOptions,
    },
    include,
  });
}

function buildConfig(options: {
  compilerOptions?: Record<string, unknown>;
  include: string[];
  tsBuildInfoFile?: string;
}): string {
  return stringifyConfig({
    compilerOptions: {
      ...buildCompilerOptions,
      rootDir: '.',
      tsBuildInfoFile: options.tsBuildInfoFile ?? './.tsbuild/lib.tsbuildinfo',
      ...options.compilerOptions,
    },
    include: options.include,
  });
}

function createPackageFixture(options: {
  manifest?: Record<string, unknown>;
  source: string;
}): Record<string, string> {
  return {
    'app/package.json': stringifyConfig(
      withDefaultBuildScript({
        exports: {
          '.': './src/index.ts',
        },
        name: '@example/app',
        type: 'module',
        ...options.manifest,
      }),
    ),
    'app/src/index.ts': options.source,
    'app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'app/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
    }),
    'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'tsconfig.build.json': solutionConfig(['./app/tsconfig.lib.dts.json']),
  };
}

function createCheckedPackageFiles(): Record<string, string> {
  return createPackageFixture({ source: "export const value = 'checked';\n" });
}

function createZodImportFiles(): Record<string, string> {
  return createPackageFixture({
    source: "import { z } from 'zod';\nexport const schema = z.string();\n",
  });
}

function createNodeModulePackage(
  packageName: string,
  declarations: string,
): Record<string, string> {
  const packageDirectory = `app/node_modules/${packageName}`;

  return {
    [`${packageDirectory}/index.d.ts`]: declarations,
    [`${packageDirectory}/package.json`]: stringifyConfig({
      name: packageName,
      type: 'module',
      types: './index.d.ts',
    }),
  };
}

function createExecaAliasFiles(): Record<string, string> {
  return {
    'app/node_modules/execa/index.d.ts':
      'export interface ExecaResult { stdout: string }\n',
    'app/node_modules/execa/package.json': stringifyConfig({
      name: 'safe-execa',
      type: 'module',
      types: './index.d.ts',
    }),
  };
}

function createWorkspaceRootFiles(
  workspaces: string[] = ['packages/*'],
): Record<string, string> {
  return {
    'package.json': stringifyConfig({
      name: '@example/root',
      private: true,
      type: 'module',
      workspaces,
    }),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function withDefaultBuildScript(
  manifest: Record<string, unknown>,
  command = 'limina build tsconfig.json',
): Record<string, unknown> {
  const scripts = isPlainRecord(manifest.scripts) ? manifest.scripts : {};

  return {
    ...manifest,
    scripts: {
      build: command,
      ...scripts,
    },
  };
}

function createRootDependencyGrantOptions(options: {
  include?: string[];
  owner?: string;
  reason?: string;
  workspaceRootDependencies: string[];
}): SourceFixtureOptions {
  return {
    source: {
      importAuthority: {
        allow: {
          [options.owner ?? '@example/app']: [
            {
              ...(options.include && { include: options.include }),
              workspaceRootDependencies: options.workspaceRootDependencies,
              reason:
                options.reason ??
                'The workspace root declares shared test fixtures.',
            },
          ],
        },
      },
      knip: false,
    },
  };
}

function createIntermediateWorkspaceFiles(options: {
  groupDeps?: Record<string, string>;
  rootDeps?: Record<string, string>;
}): Record<string, string> {
  return {
    'pnpm-workspace.yaml': '\npackages:\n  - packages\n  - packages/*\n',
    ...(options.rootDeps && {
      'package.json': stringifyConfig({
        dependencies: options.rootDeps,
        name: 'root',
        private: true,
      }),
    }),
    'packages/package.json': stringifyConfig({
      ...(options.groupDeps && { dependencies: options.groupDeps }),
      name: '@example/group',
      private: true,
      type: 'module',
    }),
    'packages/app/package.json': stringifyConfig(
      withDefaultBuildScript({
        exports: { '.': './src/index.ts' },
        name: '@example/app',
        type: 'module',
      }),
    ),
    'packages/app/src/index.ts':
      "import { z } from 'zod';\nexport const schema = z.string();\n",
    'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'packages/app/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
    }),
    'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'tsconfig.build.json': solutionConfig([
      './packages/app/tsconfig.lib.dts.json',
    ]),
  };
}

function createAppWithInternalWorkspaceFiles(options: {
  appManifest?: Record<string, unknown>;
  appSource: string;
  pathAlias?: Record<string, string[]>;
}): Record<string, string> {
  const pathOptions = options.pathAlias
    ? { baseUrl: '.', paths: options.pathAlias }
    : undefined;

  return {
    ...createWorkspaceRootFiles(['app', 'packages/*']),
    ...createPackageFixture({
      manifest: options.appManifest,
      source: options.appSource,
    }),
    ...(pathOptions && {
      'app/tsconfig.lib.dts.json': buildConfig({
        compilerOptions: pathOptions,
        include: ['src/**/*.ts'],
      }),
      'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], pathOptions),
    }),
    'packages/internal/package.json': stringifyConfig({
      name: '@example/internal',
      type: 'module',
    }),
    'packages/internal/tsconfig.json': typecheckConfig(['src/**/*.ts']),
    'packages/internal/src/index.ts': 'export const internalValue = 1;\n',
    'pnpm-workspace.yaml': APP_PACKAGES_WORKSPACE_YAML,
  };
}

function createWorkspacePackageFiles(options: {
  appManifest?: Record<string, unknown>;
  appSource: string;
  internalManifest?: Record<string, unknown>;
}): Record<string, string> {
  const internalPackageManifest = withDefaultBuildScript({
    exports: {
      '.': './src/index.ts',
    },
    name: '@example/internal',
    type: 'module',
    ...options.internalManifest,
  });

  return {
    ...createWorkspaceRootFiles(),
    'node_modules/@example/internal/bin/internal.js': '#!/usr/bin/env node\n',
    'node_modules/@example/internal/package.json': stringifyConfig(
      internalPackageManifest,
    ),
    'packages/app/package.json': stringifyConfig(
      withDefaultBuildScript({
        dependencies: {
          '@example/internal': 'workspace:*',
        },
        exports: {
          '.': './src/index.ts',
        },
        name: '@example/app',
        type: 'module',
        ...options.appManifest,
      }),
    ),
    'packages/app/src/index.ts': options.appSource,
    'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'packages/app/tsconfig.lib.dts.json': buildConfig({
      include: ['src/**/*.ts'],
      tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
    }),
    'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'packages/internal/package.json': stringifyConfig(internalPackageManifest),
    'packages/internal/src/index.ts':
      'export type InternalValue = number;\nexport const internalValue = 1;\n',
    'packages/internal/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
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

function createReexportWorkspaceFiles(): Record<string, string> {
  return createWorkspacePackageFiles({
    appSource: "export { internalValue } from '@example/internal';\n",
  });
}

function createRootWorkspaceDependencyFiles(options: {
  rootDependencies?: Record<string, string>;
  rootSource: string;
  rootTsconfigInclude?: string[];
}): Record<string, string> {
  return {
    'package.json': stringifyConfig(
      withDefaultBuildScript({
        devDependencies: options.rootDependencies ?? {
          '@example/internal': 'workspace:*',
        },
        exports: {
          '.': './scripts/index.ts',
        },
        name: '@example/root',
        private: true,
        type: 'module',
        workspaces: ['packages/*'],
      }),
    ),
    'packages/internal/package.json': stringifyConfig(
      withDefaultBuildScript({
        exports: {
          '.': './src/index.ts',
        },
        name: '@example/internal',
        type: 'module',
      }),
    ),
    'packages/internal/src/index.ts':
      'export type InternalValue = number;\nexport const internalValue = 1;\n',
    'packages/internal/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
    'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
    'scripts/index.ts': options.rootSource,
    'tsconfig.build.json': solutionConfig([]),
    'tsconfig.json': typecheckConfig(
      options.rootTsconfigInclude ?? ['scripts/**/*.ts'],
    ),
  };
}

function createMissingKnipToolError(): LiminaOptionalToolMissingError {
  return new LiminaOptionalToolMissingError({
    command: 'source check',
    error: new Error('Cannot find package "knip"'),
    packageName: 'knip',
  });
}

describe('runSourceCheck package authority', () => {
  it.each([
    {
      syntax: 'static',
      branches: { import: './exists.css', require: './missing.css' },
      line: 1,
    },
    {
      syntax: 'mixed',
      branches: { import: './exists.css', require: './missing.css' },
      line: 1,
    },
    {
      syntax: 'mixed',
      branches: { import: './missing.css', require: './exists.css' },
      line: 2,
    },
    {
      syntax: 'mixed',
      branches: { import: './missing.css', require: './exists.js' },
      line: 2,
    },
  ])(
    'retains occurrence mode in CJS resource observations ($syntax, $branches)',
    async ({ syntax, branches, line }) => {
      await withFixture(
        {
          'app/package.json': stringifyConfig({
            name: 'app',
            type: 'module',
            dependencies: { asset: '1.0.0' },
          }),
          'app/tsconfig.json': typecheckConfig(
            ['src/**/*.cts', 'src/**/*.d.ts'],
            { module: 'NodeNext', moduleResolution: 'NodeNext' },
          ),
          'app/src/index.cts':
            syntax === 'static'
              ? "import 'asset/theme.css';\nexport {};"
              : "const value = require('asset/theme.css');\nvoid import('asset/theme.css');\nexport {};",
          'app/src/env.d.ts': "declare module 'asset/theme.css';",
          'app/node_modules/asset/package.json': stringifyConfig({
            name: 'asset',
            exports: { './theme.css': branches },
          }),
          'app/node_modules/asset/exists.css': '',
          'app/node_modules/asset/exists.js': 'module.exports = 1;',
        },
        async (fixture) => {
          const sourceIssues: SourceCheckIssue[] = [];
          await isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          });
          const missing = sourceIssues.filter(
            ({ code }) =>
              code === LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
          );
          expect(missing).toHaveLength(1);
          expect(missing[0]).toMatchObject({
            facts: { line, specifier: 'asset/theme.css' },
          });
        },
        { source: { knip: false } },
      );
    },
  );

  it.each([
    { physical: true, declaration: true, codes: [] },
    {
      physical: false,
      declaration: true,
      codes: [LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound],
    },
    {
      physical: true,
      declaration: false,
      codes: [LIMINA_CHECK_ISSUE_CODES.sourcePackageImportInvalid],
    },
  ])(
    'validates package-import resources independently of declarations ($physical, $declaration)',
    async ({ physical, declaration, codes }) => {
      await withFixture(
        {
          ...createPackageFixture({
            manifest: { imports: { '#assets/*': './src/assets/*' } },
            source: "import logo from '#assets/logo.svg';\nexport { logo };\n",
          }),
          'app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts'], {
            allowArbitraryExtensions: true,
          }),
          ...(physical && { 'app/src/assets/logo.svg': '<svg />\n' }),
          ...(declaration && {
            'app/src/assets/logo.d.svg.ts':
              'declare const logo: string;\nexport default logo;\n',
          }),
        },
        async (fixture) => {
          const sourceIssues: SourceCheckIssue[] = [];
          const isPassed = await isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          });
          expect(
            sourceIssues
              .map(({ code }) => code)
              .sort(
                (left, right) => Number(left > right) - Number(left < right),
              ),
          ).toEqual(
            [...codes].sort(
              (left, right) => Number(left > right) - Number(left < right),
            ),
          );
          expect(isPassed).toBe(codes.length === 0);
        },
        { source: { knip: false } },
      );
    },
  );

  it.each([
    { ambient: true, suffix: '?raw' },
    { ambient: false, suffix: '?raw' },
    { ambient: true, suffix: '#fragment' },
    { ambient: false, suffix: '#fragment' },
  ])(
    'never derives a resource finding from a query or fragment (suffix=$suffix, ambient=$ambient)',
    async ({ ambient, suffix }) => {
      await withFixture(
        {
          ...createPackageFixture({
            source: `import logo from './logo.svg${suffix}';\nexport { logo };\n`,
          }),
          ...(ambient && {
            'app/src/assets.d.ts': `declare module '*${suffix}' { const value: string; export default value; }\n`,
          }),
          // The base file exists, but Limina never strips the suffix to find it.
          'app/src/logo.svg': '<svg />\n',
        },
        async (fixture) => {
          const sourceIssues: SourceCheckIssue[] = [];
          await expect(
            isRunSourceCheck(fixture.config, {
              ...DEFERRED_REPORT,
              sourceIssues,
            }),
          ).resolves.toBe(true);
          expect(
            sourceIssues.filter((issue) =>
              issue.code.includes('RESOURCE_MODULE'),
            ),
          ).toEqual([]);
        },
        { source: { knip: false } },
      );
    },
  );

  it('accepts an extensionless dotted import resolved by the checker to an implementation', async () => {
    await withFixture(
      {
        ...createPackageFixture({
          source: "export { value } from './consumer.fixtures';",
        }),
        'app/src/consumer.fixtures.ts': 'export const value = 1;',
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(true);
        expect(sourceIssues).toEqual([]);
      },
      { source: { knip: false } },
    );
  });

  it('reports a missing physical resource even when ambient type evidence exists', async () => {
    await withFixture(
      {
        ...createPackageFixture({
          source: "import './missing.css';\nexport const value = true;\n",
        }),
        'app/src/assets.d.ts': "declare module '*.css';\n",
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);

        const resourceIssues = sourceIssues.filter((issue) =>
          issue.code.includes('RESOURCE_MODULE'),
        );
        expect(resourceIssues).toHaveLength(1);
        expect(resourceIssues[0]).toMatchObject({
          checkerName: 'tsc',
          code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
          facts: {
            checkerName: 'tsc',
            importerPath: fixture.path('app/src/index.ts'),
            kind: 'resource-module-not-found',
            specifier: './missing.css',
            typeEvidenceKind: 'unobserved',
          },
          task: 'source:check',
        });
      },
      { source: { knip: false } },
    );
  });

  it('keeps two same-line missing resource imports distinct through source and canonical snapshots', async () => {
    await withFixture(
      {
        ...createPackageFixture({
          source:
            "import './missing-a.css'; import './missing-b.css';\nexport const value = true;\n",
        }),
        'app/src/assets.d.ts': "declare module '*.css';\n",
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        const onSourceSnapshot = vi.fn();

        await expect(
          isRunSourceCheck(fixture.config, {
            onSourceSnapshot,
            report: { command: 'limina source check', defer: true },
            sourceIssues,
          }),
        ).resolves.toBe(false);

        const resourceFindings = sourceIssues.filter(
          (issue) =>
            issue.code ===
            LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
        );
        const canonical = resourceFindings.map((finding) =>
          createSourceCheckIssue({
            issue: finding,
            rootDir: fixture.rootDir,
          }),
        );
        const repeated = resourceFindings.map((finding) =>
          createSourceCheckIssue({
            issue: finding,
            rootDir: fixture.rootDir,
          }),
        );
        const deduplicated = sortCollectedIssues([
          {
            issues: [...canonical, ...repeated],
            taskId: 'source',
            taskOrder: 0,
          },
        ]);
        const standaloneSnapshot = await readSourceIssueSnapshot(
          fixture.rootDir,
        );

        expect(resourceFindings).toHaveLength(2);
        expect(
          resourceFindings.map((finding) => finding.facts.specifier),
        ).toEqual(['./missing-a.css', './missing-b.css']);
        expect(new Set(canonical.map((issue) => issue.id))).toHaveLength(2);
        expect(repeated.map((issue) => issue.id)).toEqual(
          canonical.map((issue) => issue.id),
        );
        expect(deduplicated).toHaveLength(2);
        expect(onSourceSnapshot).toHaveBeenCalledTimes(1);
        expect(onSourceSnapshot).toHaveBeenCalledWith(resourceFindings);
        expect(standaloneSnapshot).toMatchObject({
          issues: [
            { code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound },
            { code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound },
          ],
          status: 'completed',
        });
      },
      { source: { knip: false } },
    );
  });

  it('keeps exact stable identities for two unused workspace dependencies in one manifest', () => {
    const createIssue = (dependencyName: string) =>
      createSourceCheckIssue({
        issue: createSourceUnusedWorkspaceDependencyFinding({
          dependencyName,
          externalCode: 'dependencies',
          ownerName: '@example/app',
          packageJsonPath: '/workspace/packages/app/package.json',
          sectionName: 'dependencies',
          specifier: 'workspace:*',
        }),
        rootDir: '/workspace',
      });

    expect([
      createIssue('@example/alpha').id,
      createIssue('@example/beta').id,
    ]).toEqual([
      'source:check:LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY:5738e640eeed',
      'source:check:LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY:3c3bda96cdfb',
    ]);
  });

  it('leaves pure resource type availability to the actual checker', async () => {
    await withFixture(
      {
        ...createPackageFixture({
          source:
            "import style from './style.css';\nexport const value = style;\n",
        }),
        'app/src/style.css': '.root { color: green; }\n',
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(true);

        expect(sourceIssues).toEqual([]);
        const program = ts.createProgram({
          rootNames: [fixture.path('app/src/index.ts')],
          options: {
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            noEmit: true,
            types: [],
          },
        });
        expect(
          ts
            .getPreEmitDiagnostics(program)
            .some(
              (diagnostic) =>
                diagnostic.code === 2307 &&
                ts
                  .flattenDiagnosticMessageText(diagnostic.messageText, '\n')
                  .includes('./style.css'),
            ),
        ).toBe(true);
      },
      { source: { knip: false } },
    );
  });

  it.each(['.d.ts', '.d.mts', '.d.cts'])(
    'allows same-package declaration roots in two source leaves (%s)',
    async (extension) => {
      const shared = `shared${extension}`;
      await withFixture(
        {
          'packages/app/package.json': stringifyConfig({
            name: '@example/app',
            private: true,
          }),
          'packages/app/tsconfig.json': solutionConfig([
            './tsconfig.one.json',
            './tsconfig.two.json',
          ]),
          'packages/app/tsconfig.one.json': stringifyConfig({
            compilerOptions: buildCompilerOptions,
            files: ['one.ts', shared],
            liminaOptions: {
              declarationContexts: [
                { file: `./${shared}`, config: './tsconfig.one.json' },
              ],
            },
          }),
          'packages/app/tsconfig.two.json': stringifyConfig({
            compilerOptions: buildCompilerOptions,
            files: ['two.ts', shared],
          }),
          [`packages/app/${shared}`]: 'export interface Shared {}',
          'packages/app/one.ts': 'export const one = 1;',
          'packages/app/two.ts': 'export const two = 2;',
        },
        async (fixture) => {
          expect(await isRunSourceCheck(fixture.config, DEFERRED_REPORT)).toBe(
            true,
          );
        },
      );
    },
  );

  it('reports base source authorization violations with knip disabled', async () => {
    const resolveKnipCliPath = vi.fn(() => {
      throw new Error('Knip must stay disabled');
    });
    const knipRunner = vi.fn(async () => '{"issues":[]}');

    await withSourceErrorSpy(
      createZodImportFiles(),
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, { resolveKnipCliPath, knipRunner }),
        ).resolves.toBe(false);
        expect(resolveKnipCliPath).not.toHaveBeenCalled();
        expect(knipRunner).not.toHaveBeenCalled();
        const errors = stripAnsi(getErrors());

        for (const expectedText of [
          'Unauthorized bare package import',
          'package:',
          'rule:',
          'summary:',
          'reason:',
          'fix steps:',
          'verify:',
          'evidence:',
          'files:',
          'Declare "zod" in app/package.json',
          'or optionalDependencies.',
          'source.importAuthority.allow',
        ]) {
          expect(errors).toContain(expectedText);
        }
      },
      { source: { knip: false } },
    );
  });

  it('accepts node:test as a builtin but still checks the bare test package', async () => {
    await withFixture(
      createPackageFixture({ source: "import 'node:test';\n" }),
      async (builtinFixture) => {
        await expect(isRunSourceCheck(builtinFixture.config)).resolves.toBe(
          true,
        );
      },
    );
    await withFixture(
      createPackageFixture({ source: "import 'test';\n" }),
      async (bareFixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(bareFixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        expect(sourceIssues.map((issue) => issue.code)).toContain(
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        );
      },
    );
  });

  it('extends default runtime modules with "..." while allowing custom unresolved and @types-backed host modules', async () => {
    await withFixture(
      {
        ...createPackageFixture({
          source: [
            "import { readFileSync } from 'node:fs';",
            "import 'cloudflare:workers';",
            "import * as vscode from 'vscode';",
            "import * as hostSdk from 'my-host-sdk';",
            'export const values = [readFileSync, vscode, hostSdk];',
            '',
          ].join('\n'),
        }),
        'app/node_modules/@types/vscode/package.json': stringifyConfig({
          name: '@types/vscode',
          types: 'index.d.ts',
        }),
        'app/node_modules/@types/vscode/index.d.ts':
          'export const version: string;\n',
      },
      async (fixture) => {
        await expect(isRunSourceCheck(fixture.config)).resolves.toBe(true);
      },
      {
        source: {
          knip: false,
          runtimeModules: ['...', 'vscode', 'my-host-*'],
        },
      },
    );
  });

  it('replaces default runtime modules when "..." is omitted and supports glob matching across protocol subpaths', async () => {
    await withFixture(
      createPackageFixture({
        source: [
          "import { readFileSync } from 'node:fs';",
          "import { readFile } from 'node:fs/promises';",
          "import fs from 'fs';",
          "import 'cloudflare:workers';",
          'export const values = [readFileSync, readFile, fs];',
          '',
        ].join('\n'),
      }),
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        expect(sourceIssues.map((issue) => issue.code)).toEqual([
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        ]);
        expect(
          sourceIssues.map((issue) =>
            issue.facts?.kind === 'bare-package-import'
              ? issue.facts.specifier
              : undefined,
          ),
        ).toEqual(['fs', 'cloudflare:workers']);
      },
      {
        source: {
          knip: false,
          runtimeModules: ['node:*'],
        },
      },
    );
  });

  it('disables default runtime module exemptions with an empty runtimeModules array while preserving virtual modules', async () => {
    await withFixture(
      createPackageFixture({
        source: [
          "import { readFileSync } from 'node:fs';",
          "import 'cloudflare:workers';",
          "import 'virtual:group-icons.css';",
          "import 'astro:assets';",
          "import '$app/stores';",
          'export const value = readFileSync;',
          '',
        ].join('\n'),
      }),
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        expect(
          sourceIssues.map((issue) =>
            issue.facts?.kind === 'bare-package-import'
              ? issue.facts.specifier
              : undefined,
          ),
        ).toEqual(['node:fs', 'cloudflare:workers']);
      },
      {
        source: {
          knip: false,
          runtimeModules: [],
        },
      },
    );
  });

  it('does not let source.runtimeModules bypass undeclared third-party runtime packages or workspace packages', async () => {
    await withFixture(
      {
        ...createWorkspaceRootFiles(['app', 'packages/*']),
        'app/package.json': stringifyConfig({
          name: '@example/app',
          type: 'module',
        }),
        'app/tsconfig.json': stringifyConfig({
          compilerOptions: {
            allowJs: true,
            module: 'ESNext',
            moduleResolution: 'Bundler',
            noEmit: true,
            paths: {
              '@example/internal': ['../packages/internal/src/index.ts'],
              'mapped-runtime': ['./node_modules/other-impl/index.js'],
              'root-host': ['../shared/host.d.ts'],
            },
          },
          include: ['src/**/*.ts'],
        }),
        'app/src/index.ts': [
          "import { z } from 'zod';",
          "import { internalValue } from '@example/internal';",
          "import { runtimeImpl } from 'mapped-runtime';",
          "import { rootHost } from 'root-host';",
          'export const values = [z, internalValue, runtimeImpl, rootHost];',
          '',
        ].join('\n'),
        'app/node_modules/zod/package.json': stringifyConfig({
          name: 'zod',
          types: 'index.d.ts',
        }),
        'app/node_modules/zod/index.d.ts': 'export const z: unknown;\n',
        'app/node_modules/other-impl/package.json': stringifyConfig({
          name: 'other-impl',
          main: 'index.js',
        }),
        'app/node_modules/other-impl/index.js':
          'export const runtimeImpl = 1;\n',
        'packages/internal/package.json': stringifyConfig({
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/src/index.ts': 'export const internalValue = 1;\n',
        'packages/internal/tsconfig.json': typecheckConfig(['src/**/*.ts']),
        'shared/host.d.ts': 'export declare const rootHost: number;\n',
        'pnpm-workspace.yaml': APP_PACKAGES_WORKSPACE_YAML,
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        expect(sourceIssues.map((issue) => issue.code)).toEqual([
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        ]);
        expect(
          sourceIssues.map((issue) =>
            issue.facts?.kind === 'bare-package-import'
              ? issue.facts.specifier
              : undefined,
          ),
        ).toEqual(['zod', '@example/internal', 'mapped-runtime', 'root-host']);
      },
      {
        source: {
          knip: false,
          runtimeModules: [
            '...',
            'zod',
            '@example/*',
            'mapped-runtime',
            'root-host',
          ],
        },
      },
    );
  });

  it('does not grant ordinary import or dependency authority through ambient declarations', async () => {
    await withFixture(
      {
        '__typings__/global.d.ts':
          "declare module 'undeclared-package' {}\ninterface SharedGlobal {}\n",
        'packages/a/package.json': stringifyConfig({
          name: '@example/a',
          private: true,
        }),
        'packages/a/tsconfig.json': typecheckConfig(['src/**/*.ts']),
        'packages/a/src/index.ts':
          "import type {} from '../../../__typings__/global';\nimport 'undeclared-package';\nexport const a = 1;\n",
      },
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        expect(sourceIssues.map((issue) => issue.code)).toEqual(
          expect.arrayContaining([
            'LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE',
            'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
          ]),
        );
      },
      {
        source: { forbidCrossPackageRelativeImports: true, knip: false },
      },
    );
  });

  it.each([
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const)(
    'allows owner-keyed grants to authorize root %s declarations',
    async (section) => {
      await withFixture(
        {
          ...createZodImportFiles(),
          'package.json': stringifyConfig({
            [section]: { zod: '^1.0.0' },
            name: 'root',
            private: true,
          }),
        },
        async (fixture) => {
          await expect(isRunSourceCheck(fixture.config)).resolves.toBe(true);
        },
        createRootDependencyGrantOptions({
          include: ['app/src/**'],
          workspaceRootDependencies: ['zod'],
        }),
      );
    },
  );

  it('matches config-root-relative grants for an external activated package', async () => {
    await withFixture(
      {
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
        'pnpm-workspace.yaml': 'packages: []\n',
      },
      async (fixture) => {
        const externalDirectory = `${fixture.rootDir}-external`;
        const externalSelector = `../${path.basename(externalDirectory)}`;

        try {
          await writeText(
            path.join(externalDirectory, 'package.json'),
            stringifyConfig(
              withDefaultBuildScript({
                exports: { '.': './src/index.ts' },
                name: '@example/external',
                type: 'module',
              }),
            ),
          );
          await writeText(
            path.join(externalDirectory, 'src/index.ts'),
            "import { z } from 'zod';\nexport const schema = z.string();\n",
          );
          await writeText(
            path.join(externalDirectory, 'tsconfig.json'),
            solutionConfig(['./tsconfig.lib.json']),
          );
          await writeText(
            path.join(externalDirectory, 'tsconfig.lib.json'),
            typecheckConfig(['src/**/*.ts']),
          );
          await writeText(
            path.join(fixture.rootDir, 'pnpm-workspace.yaml'),
            `packages:\n  - ${externalSelector}\n`,
          );
          fixture.config.regions = {
            checkers: {
              tsc: { include: [`${externalSelector}/tsconfig.json`] },
            },
          };
          fixture.config.source = {
            importAuthority: {
              allow: {
                '@example/external': [
                  {
                    include: [`${externalSelector}/src/**`],
                    workspaceRootDependencies: ['zod'],
                    reason: 'The root declares shared external dependencies.',
                  },
                ],
              },
            },
            knip: false,
          };

          await expect(isRunSourceCheck(fixture.config)).resolves.toBe(true);
        } finally {
          await rm(externalDirectory, { force: true, recursive: true });
        }
      },
    );
  });

  it.each([
    ['@example/*', 'owner glob keys are not supported'],
    ['*', 'global source import authority owner keys are not supported'],
    ['<root>', 'global source import authority owner keys are not supported'],
    [
      '<workspace>',
      'global source import authority owner keys are not supported',
    ],
  ])('rejects unsupported owner key %s', async (ownerKey, reason) => {
    await withSourceErrorSpy(
      createPackageFixture({ source: 'export const value = 1;\n' }),
      async (fixture, getErrors) => {
        await expect(isRunSourceCheck(fixture.config)).resolves.toBe(false);
        expect(stripAnsi(getErrors())).toContain(reason);
      },
      createRootDependencyGrantOptions({
        owner: ownerKey,
        workspaceRootDependencies: ['zod'],
      }),
    );
  });

  it.each<{
    contains: string[];
    files: () => Record<string, string>;
    name: string;
    normalizeWhitespace?: boolean;
    notContains?: string[];
    options?: SourceFixtureOptions;
    scopeOverride?: (config: ResolvedLiminaConfig) => ResolvedLiminaConfig;
    stripErrors?: boolean;
  }>([
    {
      contains: [
        'dependency authority manifests:',
        '- app/package.json',
        '- package.json',
      ],
      files: () => createZodImportFiles(),
      name: 'rejects owner-keyed grants when the root manifest does not declare the package',
      options: createRootDependencyGrantOptions({
        include: ['app/src/**'],
        workspaceRootDependencies: ['zod'],
      }),
      stripErrors: true,
    },
    {
      contains: [
        'Invalid source import authority config',
        'owner: @example/ap',
        'did you mean:',
        '- @example/app',
      ],
      files: () => ({
        ...createZodImportFiles(),
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'reports unknown owner keys with a close suggestion',
      options: createRootDependencyGrantOptions({
        owner: '@example/ap',
        workspaceRootDependencies: ['zod'],
      }),
      stripErrors: true,
    },
    {
      contains: [
        'workspace package declares "zod"',
        'intermediate dependency declaration:',
        'package.json: packages/package.json',
      ],
      files: () =>
        createIntermediateWorkspaceFiles({
          groupDeps: { zod: '^1.0.0' },
          rootDeps: { zod: '^1.0.0' },
        }),
      name: 'rejects root workspace dependency grants when an intermediate workspace package declares the package',
      options: createRootDependencyGrantOptions({
        include: ['packages/app/src/**'],
        workspaceRootDependencies: ['zod'],
      }),
      stripErrors: true,
    },
    {
      contains: [
        'Unauthorized bare package import',
        'imported specifier: execa',
        'package: execa',
        'resolved dependency specifier: safe-execa',
        'Declare "execa" in app/package.json',
      ],
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { 'safe-execa': '0.3.0' } },
          source:
            "import type { ExecaResult } from 'execa';\nexport type T = ExecaResult;\n",
        }),
        ...createExecaAliasFiles(),
      }),
      name: 'rejects alias imports declared only by the resolved package name',
      notContains: ['Declare "safe-execa" in app/package.json'],
      stripErrors: true,
    },
    {
      contains: ['package: execa', 'resolved dependency specifier: safe-execa'],
      files: () => ({
        ...createPackageFixture({
          source:
            "import type { ExecaResult } from 'execa';\nexport type T = ExecaResult;\n",
        }),
        ...createExecaAliasFiles(),
        'package.json': stringifyConfig({
          dependencies: { 'safe-execa': '0.3.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'does not match workspace root grants by the resolved alias package name',
      options: createRootDependencyGrantOptions({
        reason: 'The workspace root declares shared alias dependencies.',
        workspaceRootDependencies: ['safe-execa'],
      }),
      stripErrors: true,
    },
    {
      contains: [
        'package: etag',
        'resolved dependency specifier: @types/etag',
        '"@types/etag" only supplies declarations',
        'authorize "etag".',
      ],
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { '@types/etag': '^1.0.0' } },
          source:
            "import etag from 'etag';\nexport const value = etag('body');\n",
        }),
        'app/node_modules/@types/etag/index.d.ts':
          'declare function etag(value: string): string;\nexport default etag;\n',
        'app/node_modules/@types/etag/package.json': stringifyConfig({
          name: '@types/etag',
          types: './index.d.ts',
        }),
      }),
      name: 'does not authorize resolved @types packages by @types manifest keys alone',
      normalizeWhitespace: true,
      stripErrors: true,
    },
    {
      contains: ['package: bundled', 'Declare "bundled" in app/package.json'],
      files: () => ({
        ...createPackageFixture({
          manifest: { devDependencies: { '@types/bundled': '^1.0.0' } },
          source:
            "import type { BundledValue } from 'bundled';\nexport type Value = BundledValue;\n",
        }),
        'app/node_modules/bundled/index.d.ts':
          'export interface BundledValue { ok: boolean }\n',
        'app/node_modules/bundled/package.json': stringifyConfig({
          name: 'bundled',
          types: './index.d.ts',
        }),
        'app/node_modules/@types/bundled/index.d.ts':
          'export interface BundledValue { ok: boolean }\n',
        'app/node_modules/@types/bundled/package.json': stringifyConfig({
          name: '@types/bundled',
          types: './index.d.ts',
        }),
      }),
      name: 'rejects type-only imports resolved to bundled declarations of an undeclared runtime package even when @types is declared',
      normalizeWhitespace: true,
      stripErrors: true,
    },
    {
      contains: [
        'package: hast',
        'resolved dependency specifier: @types/hast',
        'Or declare "@types/hast" in app/package.json for this type-only import.',
      ],
      files: () => ({
        ...createPackageFixture({
          manifest: {},
          source:
            "import type { Element } from 'hast';\nexport type Node = Element;\n",
        }),
        'app/node_modules/@types/hast/index.d.ts':
          'export interface Element { tagName: string }\n',
        'app/node_modules/@types/hast/package.json': stringifyConfig({
          name: '@types/hast',
          types: './index.d.ts',
        }),
      }),
      name: 'suggests declaring @types when an unauthorized type-only import resolves to an undeclared @types package',
      normalizeWhitespace: true,
      stripErrors: true,
    },
    {
      contains: [
        'package: undeclared-pkg',
        'Declare "undeclared-pkg" in app/package.json',
      ],
      files: () =>
        createPackageFixture({
          manifest: {},
          source:
            "import 'undeclared-pkg/sub:path';\nexport const value = 1;\n",
        }),
      name: 'still checks bare package subpaths containing colons',
      normalizeWhitespace: true,
      stripErrors: true,
    },
    {
      contains: [
        'Resolved package import has no package name  1 issue',
        'resolved package.json: app/node_modules/unnamed-pkg/package.json',
      ],
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { 'unnamed-pkg': '^1.0.0' } },
          source:
            "import type { Unnamed } from 'unnamed-pkg';\nexport type T = Unnamed;\n",
        }),
        'app/node_modules/unnamed-pkg/index.d.ts':
          'export interface Unnamed { value: string }\n',
        'app/node_modules/unnamed-pkg/package.json': stringifyConfig({
          type: 'module',
          types: './index.d.ts',
        }),
      }),
      name: 'rejects resolved artifact package roots without package names',
    },
    {
      contains: [
        'Package import relative target escapes package scope  1 issue',
      ],
      files: () => {
        const pathOptions = {
          baseUrl: '.',
          paths: { '#root': ['./src/index.ts'] },
        };
        return {
          ...createPackageFixture({
            source: "export const rootValue = 'root';\n",
          }),
          'app/src/nested/file.ts':
            "import { rootValue } from '#root';\nexport const nestedValue = rootValue;\n",
          'app/src/nested/local.ts': 'export const localValue = 1;\n',
          'app/src/nested/tsconfig.json': typecheckConfig(['*.ts'], {
            baseUrl: '.',
            paths: { '#root': ['../index.ts'] },
          }),
          'app/src/nested/package.json': stringifyConfig({
            imports: { '#root': './local.ts' },
            type: 'module',
          }),
          'app/tsconfig.lib.dts.json': buildConfig({
            compilerOptions: pathOptions,
            include: ['src/**/*.ts'],
          }),
          'app/tsconfig.lib.json': typecheckConfig(
            ['src/index.ts'],
            pathOptions,
          ),
        };
      },
      name: 'rejects relative # package import targets outside the declaring package scope',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { knip: false },
      },
    },
    {
      contains: [
        'Source module belongs to multiple tsconfig governance units',
        'app/src/index.ts',
      ],
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'app/tsconfig.test.json': typecheckConfig(['src/index.ts']),
      }),
      name: 'rejects modules whose nearest bare tsconfig reaches multiple owners',
    },
    {
      contains: [
        'Tsconfig search cannot determine module owner  1 issue',
        'app/src/index.ts',
      ],
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tsconfig.json': solutionConfig(['./tsconfig.build.json']),
        'app/tsconfig.build.json': solutionConfig(['./tsconfig.lib.json']),
        'external/tsconfig.json': solutionConfig(['../app/tsconfig.lib.json']),
      }),
      name: 'does not traverse reserved tsconfig references for nearest owner resolution',
      notContains: ['    - app/tsconfig.lib.json'],
      scopeOverride: (config) => ({
        ...config,
        regions: {
          ...config.regions,
          checkers: { auto: { exclude: ['app/tsconfig.json'] } },
        },
      }),
    },
    {
      contains: [
        'workspace config keys must name packages discovered in the workspace',
      ],
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      name: 'rejects unknown source.knip workspace package names',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/missing': {
                ignoreDependencies: [
                  {
                    dep: '@example/internal',
                    reason: 'Missing importer package.',
                  },
                ],
              },
            },
          },
        },
      },
    },
    {
      contains: [
        'workspace config keys must name packages discovered in the workspace',
      ],
      files: () =>
        createWorkspacePackageFiles({
          appManifest: { name: undefined },
          appSource: 'export const value = 1;\n',
        }),
      name: 'does not allow source.knip workspace config to target a nameless workspace package',
      options: {
        source: {
          knip: { workspaces: { '@example/app': { ignoreFiles: [] } } },
        },
      },
    },
  ])(
    '$name',
    async ({
      contains,
      files,
      normalizeWhitespace,
      notContains = [],
      options,
      scopeOverride,
      stripErrors,
    }) => {
      await withSourceErrorSpy(
        files(),
        async (fixture, getErrors) => {
          const config = scopeOverride
            ? scopeOverride(fixture.config)
            : fixture.config;
          await expect(isRunSourceCheck(config)).resolves.toBe(false);
          const raw = getErrors();
          const errors = stripErrors ? stripAnsi(raw) : raw;
          const comparable = normalizeWhitespace
            ? errors.replaceAll(/[│\s]+/gu, ' ')
            : errors;

          for (const expectedText of contains) {
            expect(comparable).toContain(expectedText);
          }
          for (const unexpectedText of notContains) {
            expect(errors).not.toContain(unexpectedText);
          }
        },
        options,
      );
    },
  );

  it.each<{
    deferredReport?: boolean;
    expected: boolean;
    files: () => Record<string, string>;
    name: string;
    options?: SourceFixtureOptions;
  }>([
    {
      deferredReport: true,
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { 'lodash.kebabcase': '1.0.0' } },
          source:
            "import kebabCase from 'lodash.kebabcase';\nexport const value = kebabCase('hello world');\n",
        }),
        'app/node_modules/lodash.kebabcase/index.d.ts':
          'declare function kebabCase(value: string): string;\nexport default kebabCase;\n',
        'app/node_modules/lodash.kebabcase/index.js':
          'module.exports = value => value.replaceAll(" ", "-");\n',
        'app/node_modules/lodash.kebabcase/package.json': stringifyConfig({
          main: './index.js',
          name: 'lodash.kebabcase',
          types: './index.d.ts',
        }),
      }),
      name: 'accepts a dotted package root with a JavaScript runtime entry and declaration entry',
      options: { source: { knip: false } },
    },
    {
      deferredReport: true,
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { 'resource-fixture': '1.0.0' } },
          source: [
            "import { createRequire } from 'node:module';",
            'const require = createRequire(import.meta.url);',
            "export const archivePath = require.resolve('resource-fixture/archive.tgz');",
            '',
          ].join('\n'),
        }),
        'app/node_modules/resource-fixture/archive.tgz': 'fixture\n',
        'app/node_modules/resource-fixture/package.json': stringifyConfig({
          name: 'resource-fixture',
        }),
      }),
      name: 'accepts an existing resource located through require.resolve without type evidence',
      options: { source: { knip: false } },
    },
    {
      deferredReport: true,
      expected: true,
      files: () => ({
        ...createPackageFixture({
          source: "import './style.css';\nexport const value = true;\n",
        }),
        'app/src/assets.d.ts': "declare module '*.css';\n",
        'app/src/style.css': '.root { color: green; }\n',
      }),
      name: 'accepts a physical resource with ambient type evidence from its checker project',
      options: { source: { knip: false } },
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          source:
            '/** @type {import("zod").ZodType} */\nexport const schema = 1;\n',
        }),
      name: 'ignores comment imports for package authority diagnostics',
    },
    {
      expected: false,
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/src/index.spec.ts':
          "import { z } from 'zod';\nexport const schema = z.string();\n",
        'package.json': stringifyConfig({
          devDependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'rejects test file bare imports declared only by root devDependencies without a workspace root dependency grant',
      options: { source: { knip: false } },
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          source:
            "import chunk from 'lodash/chunk';\nexport const value = chunk([1], 1);\n",
        }),
        'package.json': stringifyConfig({
          dependencies: { lodash: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'matches workspace root dependency grants by package name for subpath imports',
      options: createRootDependencyGrantOptions({
        include: ['app/src/**'],
        workspaceRootDependencies: ['lodash'],
      }),
    },
    {
      expected: false,
      files: () => ({
        ...createZodImportFiles(),
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'rejects root declarations when no workspace root dependency grant matches',
      options: createRootDependencyGrantOptions({
        include: ['app/src/**'],
        workspaceRootDependencies: ['react'],
      }),
    },
    {
      expected: true,
      files: () => ({
        ...createZodImportFiles(),
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'allows omitted include to match all governed source modules for the owner',
      options: createRootDependencyGrantOptions({
        workspaceRootDependencies: ['zod'],
      }),
    },
    {
      expected: false,
      files: () => ({
        ...createZodImportFiles(),
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'rejects root declarations when config-root-relative include does not match',
      options: createRootDependencyGrantOptions({
        include: ['app/test/**'],
        workspaceRootDependencies: ['zod'],
      }),
    },
    {
      expected: false,
      files: () => ({
        ...createWorkspacePackageFiles({
          appSource:
            "import { z } from 'zod';\nexport const schema = z.string();\n",
        }),
        'package.json': stringifyConfig(
          withDefaultBuildScript({
            dependencies: { zod: '^1.0.0' },
            name: '@example/root',
            private: true,
            type: 'module',
            workspaces: ['packages/*'],
          }),
        ),
      }),
      name: 'does not let a grant for one owner affect another owner',
      options: createRootDependencyGrantOptions({
        owner: '@example/internal',
        workspaceRootDependencies: ['zod'],
      }),
    },
    {
      expected: false,
      files: () => ({
        ...createZodImportFiles(),
        'package.json': stringifyConfig({
          devDependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'does not allow runtime bare imports from public packages through root devDependencies',
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          source:
            "import type { ZodType } from 'zod';\nexport type Schema = ZodType;\n",
        }),
        'package.json': stringifyConfig({
          devDependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'rejects type-only bare imports declared only by root devDependencies without a workspace root dependency grant',
    },
    {
      expected: false,
      files: () => ({
        ...createZodImportFiles(),
        'app/src/package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: '@example/nested',
          type: 'module',
        }),
      }),
      name: 'ignores nested non-workspace package manifests for dependency authorization',
    },
    {
      expected: false,
      files: () =>
        createIntermediateWorkspaceFiles({ groupDeps: { zod: '^1.0.0' } }),
      name: 'ignores intermediate workspace package manifests for dependency authorization',
      options: { source: { knip: false } },
    },
    {
      expected: true,
      files: () =>
        createIntermediateWorkspaceFiles({ rootDeps: { zod: '^1.0.0' } }),
      name: 'allows root workspace dependency grants when no intermediate workspace package declares the package',
      options: createRootDependencyGrantOptions({
        include: ['packages/app/src/**'],
        workspaceRootDependencies: ['zod'],
      }),
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { etag: '^1.0.0' } },
          source:
            "import etag from 'etag';\nexport const value = etag('body');\n",
        }),
        'app/node_modules/@types/etag/index.d.ts':
          'declare function etag(value: string): string;\nexport default etag;\n',
        'app/node_modules/@types/etag/package.json': stringifyConfig({
          name: '@types/etag',
          types: './index.d.ts',
        }),
      }),
      name: 'authorizes resolved @types packages by the imported package name',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: {
            dependencies: { etag: '^1.0.0' },
            devDependencies: { '@types/etag': '^1.0.0' },
          },
          source:
            "import etag from 'etag';\nimport type { Options } from 'etag';\nexport const value = (options?: Options) => etag('body', options);\n",
        }),
        'app/node_modules/@types/etag/index.d.ts':
          'export interface Options { weak?: boolean }\ndeclare function etag(value: string, options?: Options): string;\nexport default etag;\n',
        'app/node_modules/@types/etag/package.json': stringifyConfig({
          name: '@types/etag',
          types: './index.d.ts',
        }),
      }),
      name: 'authorizes both runtime and type-only imports when runtime and @types packages are both declared',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: {
            devDependencies: {
              '@types/hast': '^1.0.0',
              '@types/scope__pkg': '^1.0.0',
              '@types/unist': '^1.0.0',
            },
          },
          source: [
            "import type { Element } from 'hast';",
            "import { type ScopedToken } from '@scope/pkg';",
            "export type { Node } from 'unist';",
            'export type Combined = [Element, ScopedToken];',
            '',
          ].join('\n'),
        }),
        'app/node_modules/@types/hast/index.d.ts':
          'export interface Element { tagName: string }\n',
        'app/node_modules/@types/hast/package.json': stringifyConfig({
          name: '@types/hast',
          types: './index.d.ts',
        }),
        'app/node_modules/@types/scope__pkg/index.d.ts':
          'export interface ScopedToken { kind: string }\n',
        'app/node_modules/@types/scope__pkg/package.json': stringifyConfig({
          name: '@types/scope__pkg',
          types: './index.d.ts',
        }),
        'app/node_modules/@types/unist/index.d.ts':
          'export interface Node { type: string }\n',
        'app/node_modules/@types/unist/package.json': stringifyConfig({
          name: '@types/unist',
          types: './index.d.ts',
        }),
      }),
      name: 'authorizes type-only imports and exports via declared @types packages',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          manifest: { devDependencies: { '@types/markdown-it': '^14.0.0' } },
          source:
            "import type * as Token from 'markdown-it/lib/token';\nexport type T = Token;\n",
        }),
      name: 'authorizes unresolved type-only imports via declared @types packages',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { execa: 'npm:safe-execa@0.3.0' } },
          source:
            "import type { ExecaResult } from 'execa';\nexport type T = ExecaResult;\n",
        }),
        ...createExecaAliasFiles(),
      }),
      name: 'authorizes npm alias dependencies by the imported package key',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { execa: 'catalog:' } },
          source:
            "import type { ExecaResult } from 'execa';\nexport type T = ExecaResult;\n",
        }),
        ...createExecaAliasFiles(),
        'pnpm-workspace.yaml':
          '\npackages:\n  - app\ncatalog:\n  execa: npm:safe-execa@0.3.0\n',
      }),
      name: 'authorizes catalog alias dependencies by the imported package key',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          source:
            "import type { ExecaResult } from 'execa';\nexport type T = ExecaResult;\n",
        }),
        ...createExecaAliasFiles(),
        'package.json': stringifyConfig({
          dependencies: { execa: 'npm:safe-execa@0.3.0' },
          name: 'root',
          private: true,
        }),
      }),
      name: 'matches workspace root grants by the imported alias package key',
      options: createRootDependencyGrantOptions({
        reason: 'The workspace root declares shared alias dependencies.',
        workspaceRootDependencies: ['execa'],
      }),
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: {
            dependencies: { 'dep-pkg': '^1.0.0' },
            devDependencies: { 'dev-pkg': '^1.0.0' },
            optionalDependencies: { 'optional-pkg': '^1.0.0' },
            peerDependencies: { 'peer-pkg': '^1.0.0' },
          },
          source:
            "import type { Dep } from 'dep-pkg';\nimport type { Dev } from 'dev-pkg';\nimport type { Optional } from 'optional-pkg';\nimport type { Peer } from 'peer-pkg';\nexport type T = [Dep, Dev, Optional, Peer];\n",
        }),
        ...createNodeModulePackage(
          'dep-pkg',
          'export interface Dep { value: string }\n',
        ),
        ...createNodeModulePackage(
          'dev-pkg',
          'export interface Dev { value: string }\n',
        ),
        ...createNodeModulePackage(
          'optional-pkg',
          'export interface Optional { value: string }\n',
        ),
        ...createNodeModulePackage(
          'peer-pkg',
          'export interface Peer { value: string }\n',
        ),
      }),
      name: 'allows resolved artifact bare imports declared in any dependency section',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspaceRootFiles(),
        'packages/fixture/package.json': stringifyConfig({
          private: true,
          type: 'module',
        }),
        'packages/fixture/src/index.ts': 'export const value = 1;\n',
        'packages/fixture/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
        ]),
        'packages/fixture/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
        }),
        'packages/fixture/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
        'tsconfig.build.json': solutionConfig([
          './packages/fixture/tsconfig.lib.dts.json',
        ]),
      }),
      name: 'allows nameless workspace package source owners for path-based source checks',
      options: { source: { knip: false } },
    },
    {
      expected: true,
      files: () => ({
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: '@example/root',
          private: true,
          type: 'module',
          workspaces: ['packages/*'],
        }),
        'packages/fixture/package.json': stringifyConfig({
          private: true,
          type: 'module',
        }),
        'packages/fixture/src/index.ts':
          "import { z } from 'zod';\nexport const schema = z.string();\n",
        'packages/fixture/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
        ]),
        'packages/fixture/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
        }),
        'packages/fixture/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'pnpm-workspace.yaml': PACKAGES_WORKSPACE_YAML,
        'tsconfig.build.json': solutionConfig([
          './packages/fixture/tsconfig.lib.dts.json',
        ]),
      }),
      name: 'allows workspace root grants keyed by nameless owner directory',
      options: createRootDependencyGrantOptions({
        include: ['packages/fixture/src/**'],
        owner: 'packages/fixture',
        workspaceRootDependencies: ['zod'],
      }),
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { 'nested-pkg': '^1.0.0' } },
          source:
            "import type { Nested } from 'nested-pkg';\nexport type T = Nested;\n",
        }),
        'app/node_modules/nested-pkg/dist/esm/index.d.ts':
          'export interface Nested { value: string }\n',
        'app/node_modules/nested-pkg/dist/esm/package.json': stringifyConfig({
          type: 'module',
        }),
        'app/node_modules/nested-pkg/package.json': stringifyConfig({
          name: 'nested-pkg',
          type: 'module',
          types: './dist/esm/index.d.ts',
        }),
      }),
      name: 'unwraps unnamed nested artifact package.json files to the named package root',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          manifest: { dependencies: { zod: '^1.0.0' } },
          source: "import { z } from 'zod';\nexport const schema = z.string;\n",
        }),
      name: 'falls back to raw package roots for unresolved bare imports',
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          source: "export const rootValue = 'root';\n",
        }),
        'app/src/nested/package.json': stringifyConfig({
          name: '@example/nested',
          type: 'module',
        }),
        'app/src/nested/value.ts': "export const nestedValue = 'nested';\n",
      }),
      name: 'stops source governance at nested package scopes by default',
      options: { source: { knip: false } },
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          source: "export const rootValue = 'root';\n",
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/index.ts']),
        'app/src/nested/tsconfig.json': typecheckConfig(['*.ts']),
        'app/src/nested/package.json': stringifyConfig({ type: 'module' }),
        'app/src/nested/value.ts': "export const nestedValue = 'nested';\n",
      }),
      name: 'extends eligible nameless nested package scopes when configured',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { knip: false },
      },
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          source:
            "import 'virtual:group-icons.css';\nexport const ok = true;\n",
        }),
      name: 'allows bundler virtual module imports',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          source: [
            "import 'astro:assets';",
            "import 'cloudflare:workers';",
            "import '$app/stores';",
            'export const ok = true;',
            '',
          ].join('\n'),
        }),
      name: 'allows framework virtual and unresolved runtime protocol module imports',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          manifest: {
            optionalDependencies: { lodash: '^1.0.0' },
            peerDependencies: { zod: '^1.0.0' },
          },
          source:
            "import { z } from 'zod';\nimport chunk from 'lodash/chunk';\nexport const value = [z, chunk];\n",
        }),
      name: 'allows unresolved bare imports declared in peer or optional sections',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { dependencies: { zod: '^1.0.0' } },
          source: "export const rootValue = 'root';\n",
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/index.ts']),
        'app/src/nested/tsconfig.json': typecheckConfig(['*.ts']),
        'app/src/nested/package.json': stringifyConfig({ type: 'module' }),
        'app/src/nested/value.ts':
          "import { z } from 'zod';\nexport const nestedValue = z.string();\n",
      }),
      name: 'uses the workspace source owner for dependency authorization across nested package scopes',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { knip: false },
      },
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          source: "export const rootValue = 'root';\n",
        }),
        'app/src/nested/package.json': stringifyConfig({ type: 'module' }),
        'app/src/nested/value.ts': "export const nestedValue = 'nested';\n",
      }),
      name: 'rejects source leaves whose file set crosses nested non-workspace package scopes',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { knip: false },
      },
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          source: "export const rootValue = 'root';\n",
        }),
        'app/tsconfig.lib.json': typecheckConfig(['src/index.ts']),
        'app/src/nested/tsconfig.json': typecheckConfig(['*.ts']),
        'app/src/nested/package.json': stringifyConfig({ type: 'module' }),
        'app/src/nested/value.ts':
          "import { rootValue } from '../index';\nexport const nestedValue = rootValue;\n",
      }),
      name: 'rejects relative imports that cross nested package scopes',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { forbidCrossPackageRelativeImports: true, knip: false },
      },
    },
    {
      expected: false,
      files: () => ({
        ...createWorkspaceRootFiles(['app', 'packages/*']),
        ...createPackageFixture({
          source:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
        'packages/internal/package.json': stringifyConfig({
          name: '@example/internal',
          type: 'module',
        }),
        'packages/internal/src/index.ts': 'export const internalValue = 1;\n',
        'packages/internal/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
        }),
        'packages/internal/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        'pnpm-workspace.yaml': APP_PACKAGES_WORKSPACE_YAML,
      }),
      name: 'requires workspace packages to be declared by the source owner',
    },
    {
      expected: true,
      files: () =>
        createAppWithInternalWorkspaceFiles({
          appManifest: { peerDependencies: { '@example/internal': '^1.0.0' } },
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
          pathAlias: {
            '@example/internal': ['../packages/internal/src/index.ts'],
          },
        }),
      name: 'allows resolved workspace bare imports declared in any dependency section',
    },
    {
      expected: true,
      files: () =>
        createAppWithInternalWorkspaceFiles({
          appManifest: { dependencies: { '@example/internal': '^1.0.0' } },
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
          pathAlias: {
            '@example/internal': ['../packages/internal/src/index.ts'],
          },
        }),
      name: 'allows resolved workspace bare imports with any declared dependency protocol',
    },
    {
      expected: true,
      files: () => {
        const pathOptions = {
          baseUrl: '.',
          paths: { '@example/local': ['./src/local.ts'] },
        };
        return {
          ...createPackageFixture({
            source:
              "import { localValue } from '@example/local';\nexport const value = localValue;\n",
          }),
          'app/src/local.ts': 'export const localValue = 1;\n',
          'app/tsconfig.lib.dts.json': buildConfig({
            compilerOptions: pathOptions,
            include: ['src/**/*.ts'],
          }),
          'app/tsconfig.lib.json': typecheckConfig(
            ['src/**/*.ts'],
            pathOptions,
          ),
        };
      },
      name: 'allows bare imports intercepted by tsconfig paths inside the current owner',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          source:
            "import type { Thing } from '@example/app';\nexport interface Thing { value: string }\n",
        }),
      name: 'allows self imports from the nearest owner package name',
    },
    {
      expected: false,
      files: () =>
        createPackageFixture({
          source:
            "import { internalValue } from '#internal/value';\nexport const value = internalValue;\n",
        }),
      name: 'requires # package imports to be declared in the nearest package scope',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          source: "export const rootValue = 'root';\n",
        }),
        'app/src/nested/file.ts':
          "import { internalValue } from '#internal';\nexport const nestedValue = internalValue;\n",
        'app/src/nested/internal.ts': 'export const internalValue = 1;\n',
        'app/tsconfig.lib.json': typecheckConfig(['src/index.ts']),
        'app/src/nested/tsconfig.json': typecheckConfig(['*.ts']),
        'app/src/nested/package.json': stringifyConfig({
          imports: { '#internal': './internal.ts' },
          type: 'module',
        }),
      }),
      name: 'allows # package imports declared by the nearest package scope',
      options: {
        regionScope: { extendNestedPackageScopes: true },
        source: { knip: false },
      },
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          manifest: { imports: { '#left-pad': 'left-pad' } },
          source:
            "import type { LeftPad } from '#left-pad';\nexport type T = LeftPad;\n",
        }),
        ...createNodeModulePackage(
          'left-pad',
          'export interface LeftPad { value: string }\n',
        ),
      }),
      name: 'requires # package imports that resolve to artifact packages to be declared',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: {
            dependencies: { 'left-pad': '^1.0.0' },
            imports: { '#left-pad': 'left-pad' },
          },
          source:
            "import type { LeftPad } from '#left-pad';\nexport type T = LeftPad;\n",
        }),
        ...createNodeModulePackage(
          'left-pad',
          'export interface LeftPad { value: string }\n',
        ),
      }),
      name: 'allows # package imports that resolve to declared artifact packages',
    },
    {
      expected: true,
      files: () =>
        createAppWithInternalWorkspaceFiles({
          appManifest: {
            dependencies: { '@example/internal': 'workspace:*' },
            imports: { '#internal': '@example/internal' },
          },
          appSource:
            "import { internalValue } from '#internal';\nexport const value = internalValue;\n",
          pathAlias: { '#internal': ['../packages/internal/src/index.ts'] },
        }),
      name: 'allows # package imports that resolve to declared workspace packages',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({
          manifest: { imports: { '#internal/*': './src/internal/*.ts' } },
          source:
            "import { internalValue } from '#internal/value';\nexport const value = internalValue;\n",
        }),
        'app/src/internal/value.ts': 'export const internalValue = 1;\n',
      }),
      name: 'allows # package imports that match nearest package scope imports',
    },
    {
      expected: true,
      files: () => ({
        ...createPackageFixture({ source: "export const value = 'ok';\n" }),
        'tsconfig.check.json': stringifyConfig({
          compilerOptions: { noEmit: true, strict: true },
        }),
      }),
      name: 'ignores shared artifact check configs without a file set',
    },
    {
      expected: true,
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tsconfig.check.json': typecheckConfig(['src/index.ts']),
      }),
      name: 'does not count artifact check configs as source governance units',
    },
    {
      expected: true,
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tsconfig.extra.dts.json': buildConfig({
          include: ['src/index.ts'],
          tsBuildInfoFile: './.tsbuild/extra.tsbuildinfo',
        }),
      }),
      name: 'does not count declaration leaf configs as source governance units',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspaceRootFiles(['app']),
        'app/package.json': stringifyConfig({
          exports: { '.': './src/index.ts' },
          name: '@example/app',
          scripts: { build: 'limina build tsconfig.json' },
          type: 'module',
        }),
        'app/src/index.ts': "export const value = 'checked';\n",
        'app/tsconfig.json': typecheckConfig(['src/**/*.ts']),
        'app/tsconfig.lib.dts.json': buildConfig({ include: ['src/**/*.ts'] }),
        'tsconfig.build.json': solutionConfig(['./app/tsconfig.lib.dts.json']),
      }),
      name: 'allows nearest bare tsconfig files to own modules directly',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspaceRootFiles(['app']),
        'app/package.json': stringifyConfig({
          exports: { '.': './src/build.ts' },
          name: '@example/app',
          type: 'module',
        }),
        'app/src/build.ts': "export const buildValue = 'ok';\n",
        'app/src/dts.ts': "export const dtsValue = 'ok';\n",
        'app/tsconfig.build.json': typecheckConfig(['src/build.ts']),
        'app/tsconfig.dts.json': typecheckConfig(['src/dts.ts']),
        'app/tsconfig.json': solutionConfig([
          './tsconfig.build.json',
          './tsconfig.dts.json',
        ]),
      }),
      name: 'accepts user-authored tsconfig.build.json and tsconfig.dts.json leaves without confusing them with generated artifacts',
    },
    {
      expected: true,
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
      }),
      name: 'allows nearest bare tsconfig files to resolve solution typecheck owners',
    },
    {
      expected: false,
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/tools/build.ts': "export const tool = 'checked';\n",
        'app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'app/tsconfig.tools.json': typecheckConfig(['tools/**/*.ts']),
        'tsconfig.json': solutionConfig(['./app/tsconfig.tools.json']),
      }),
      name: 'does not continue tsconfig ownership above the activated package-island root',
      options: { source: { knip: false } },
    },
    {
      expected: false,
      files: () => ({
        ...createPackageFixture({
          source: "export const sharedValue = 'shared';\n",
        }),
        'app/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'app/tsconfig.test.dts.json': buildConfig({
          include: ['src/index.ts'],
          tsBuildInfoFile: './.tsbuild/test.tsbuildinfo',
        }),
        'app/tsconfig.test.json': typecheckConfig(['src/index.ts']),
      }),
      name: 'rejects modules governed by multiple tsconfig units',
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      name: 'rejects package workspace dependencies that source does not import',
      options: { source: { knip: true } },
    },
    {
      expected: false,
      files: () =>
        createRootWorkspaceDependencyFiles({
          rootSource: 'export const value = 1;\n',
        }),
      name: 'rejects root workspace dependencies that root-owned source does not import',
      options: { source: { knip: true } },
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({
          appSource:
            "import type { InternalValue } from '@example/internal';\nexport { internalValue } from '@example/internal';\nvoid import('@example/internal');\nexport type Value = InternalValue;\n",
        }),
      name: 'accepts workspace dependencies used by static source imports',
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({
          appManifest: {
            scripts: { typecheck: 'NODE_ENV=test internal check' },
          },
          appSource: 'export const value = 1;\n',
          internalManifest: { bin: './bin/internal.js' },
        }),
      name: 'counts workspace dependencies used by package scripts through a default scoped package bin',
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({
          appManifest: { scripts: { typecheck: 'example-internal check' } },
          appSource: 'export const value = 1;\n',
          internalManifest: {
            bin: { 'example-internal': './bin/internal.js' },
          },
        }),
      name: 'counts workspace dependencies used by package scripts through object bins',
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({
          appManifest: {
            scripts: {
              'example-internal': 'echo local script',
              typecheck: 'pnpm example-internal',
            },
          },
          appSource: 'export const value = 1;\n',
          internalManifest: {
            bin: { 'example-internal': './bin/internal.js' },
          },
        }),
      name: 'does not count package manager script names as workspace binary usage',
      options: { source: { knip: true } },
    },
    {
      expected: true,
      files: () =>
        createRootWorkspaceDependencyFiles({
          rootSource:
            "import type { InternalValue } from '@example/internal/subpath';\nexport type Value = InternalValue;\n",
        }),
      name: 'counts workspace dependency subpath imports as root package usage',
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      name: 'allows configured unused dependencies with a reason',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                ignoreDependencies: [
                  {
                    dep: '@example/internal',
                    reason: 'Loaded by a generated virtual module in tests.',
                  },
                ],
              },
            },
          },
        },
      },
    },
    {
      expected: false,
      files: () => ({
        ...createWorkspacePackageFiles({
          appSource: 'export const value = 1;\n',
        }),
        'packages/app/src/dead.ts':
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
      name: 'does not count workspace dependency usage from files unreachable from package entries',
      options: { source: { knip: true } },
    },
    {
      expected: false,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: { exports: { '.': './src/public.ts' } },
          appSource:
            "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        }),
        'packages/app/src/public.ts': 'export const publicValue = 1;\n',
      }),
      name: 'does not use Knip implicit index entry guessing',
      options: { source: { knip: true } },
    },
    {
      expected: false,
      files: () =>
        createWorkspacePackageFiles({
          appManifest: { exports: undefined },
          appSource: 'export const value = 1;\n',
        }),
      name: 'still reports unused dependencies when no owner modules import them without package exports',
      options: { source: { knip: true } },
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appSource:
            "import { helperValue } from './helper';\nexport { internalValue } from '@example/internal';\nexport const value = helperValue;\n",
        }),
        'packages/app/src/helper.ts': 'export const helperValue = 1;\n',
      }),
      name: 'accepts source modules reachable from exported source entries',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: {
            exports: { '.': './dist/index.js' },
            scripts: {
              build: 'limina build tsconfig.dts.json --raw --preset tsc',
            },
          },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
        'packages/app/tsconfig.dts.json': buildConfig({
          compilerOptions: { outDir: './dist', rootDir: './src' },
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './dist/.tsbuildinfo',
        }),
      }),
      name: 'accepts source modules reachable from exported build artifacts through package build script source maps',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: { exports: { '.': './dist/index.js' } },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
        'packages/app/tsconfig.json': stringifyConfig({
          liminaOptions: { outputs: { outDir: './dist', rootDir: './src' } },
          compilerOptions: { ...buildCompilerOptions, noEmit: true },
          include: ['src/**/*.ts'],
        }),
      }),
      name: 'uses generated package Knip tsconfig from static build scripts',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: {
            exports: { '.': './dist/index.js' },
            scripts: {
              build: 'limina build tsconfig.dts.json --raw --preset tsc',
            },
          },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
        'packages/app/tsconfig.dts.json': buildConfig({
          compilerOptions: { outDir: './dist', rootDir: './src' },
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './dist/.tsbuildinfo',
        }),
        'packages/tool/package.json': stringifyConfig({
          dependencies: { '@example/internal': 'workspace:*' },
          exports: { '.': './lib/index.js' },
          name: '@example/tool',
          scripts: {
            build: 'limina build tsconfig.custom.json --raw --preset tsc',
          },
          type: 'module',
        }),
        'packages/tool/src/index.ts':
          "export { internalValue } from '@example/internal';\n",
        'packages/tool/tsconfig.custom.json': buildConfig({
          compilerOptions: { outDir: './lib', rootDir: './src' },
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './lib/.tsbuildinfo',
        }),
        'packages/tool/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/tool/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'packages/tool/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
      }),
      name: 'merges Knip results for workspaces using different generated Knip tsconfigs',
      options: { source: { knip: true } },
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: { exports: undefined },
          appSource: 'export const value = 1;\n',
        }),
        'packages/app/src/feature.ts':
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
      }),
      name: 'does not report unused source modules for no-exports owners',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: { bin: { 'example-app': './src/cli.ts' } },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
        'packages/app/src/cli.ts': 'export const cliValue = 1;\n',
      }),
      name: 'accepts source modules reachable from package bins',
    },
    {
      expected: true,
      files: () => ({
        ...createWorkspacePackageFiles({
          appManifest: { scripts: { check: 'node src/script-entry.ts' } },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
        'packages/app/src/script-entry.ts': 'export const scriptValue = 1;\n',
      }),
      name: 'accepts source modules reachable from package scripts',
    },
    {
      expected: true,
      files: () => ({
        ...createReexportWorkspaceFiles(),
        'packages/app/src/test-entry.spec.ts':
          "import { testedValue } from './tested';\nexport const value = testedValue;\n",
        'packages/app/src/tested.ts': 'export const testedValue = 1;\n',
      }),
      name: 'accepts source modules reachable from additional entry globs',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                entry: [
                  {
                    files: ['packages/app/src/**/*.spec.ts'],
                    reason: 'Vitest loads spec modules directly.',
                  },
                ],
              },
            },
          },
        },
      },
    },
    {
      expected: true,
      files: () => ({
        ...createReexportWorkspaceFiles(),
        'packages/app/src/generated/runtime.ts':
          'export const generatedRuntime = 1;\n',
      }),
      name: 'allows configured unused source modules with a reason',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                ignoreFiles: [
                  {
                    file: 'packages/app/src/generated/runtime.ts',
                    reason:
                      'Loaded by the framework runtime in generated code.',
                  },
                ],
              },
            },
          },
        },
      },
    },
    {
      expected: false,
      files: () =>
        createRootWorkspaceDependencyFiles({
          rootSource: 'export const value = 1;\n',
          rootTsconfigInclude: [
            'scripts/**/*.ts',
            'packages/internal/src/**/*.ts',
          ],
        }),
      name: 'rejects usage tsconfigs that include files from another source owner',
    },
    {
      expected: true,
      files: () =>
        createWorkspacePackageFiles({
          appManifest: {
            dependencies: {
              '@example/app': 'workspace:*',
              '@example/internal': 'workspace:*',
              zod: '^1.0.0',
            },
          },
          appSource: "export { internalValue } from '@example/internal';\n",
        }),
      name: 'ignores external and self dependencies for unused dependency checks',
    },
    {
      expected: true,
      files: () =>
        createPackageFixture({
          source: 'export const value = 1;\n',
        }),
      name: 'does not validate graph-only ref deny entries',
      options: {
        rules: [
          {
            from: 'app/tsconfig.lib.json',
            deny: {
              refs: [
                {
                  path: 'app/tsconfig.missing.dts.json',
                  reason: 'graph check owns ref deny rules',
                },
              ],
            },
          },
        ],
      },
    },
  ])('$name', async ({ deferredReport, expected, files, options }) => {
    await withFixture(
      files(),
      async (fixture) => {
        await expect(
          deferredReport
            ? isRunSourceCheck(fixture.config, DEFERRED_REPORT)
            : isRunSourceCheck(fixture.config),
        ).resolves.toBe(expected);
      },
      options,
    );
  });

  it.each<{
    errors: string[];
    files: () => Record<string, string>;
    name: string;
    options: SourceFixtureOptions;
  }>([
    {
      errors: ['allow must be an object keyed by source owner identity'],
      files: () => ({
        ...createCheckedPackageFiles(),
        'app/src/template/main.ts':
          "import React from 'react';\nexport const value = React.createElement('div');\n",
      }),
      name: 'rejects legacy explicit source import authority rules',
      options: {
        source: {
          importAuthority: {
            allow: [
              {
                files: ['app/src/template/**'],
                specifiers: ['react'],
                reason:
                  'Template files declare dependencies in generated apps.',
              },
            ],
          },
          knip: false,
        } as unknown as SourceCheckConfig,
      },
    },
    {
      errors: ['source.knip.workspaces["@example/app"].ignoreDependencies[0]'],
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      name: 'does not merge raw source.knip dependency ignore arrays',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                ignoreDependencies: ['@example/internal'],
              } as unknown as SourceKnipWorkspaceConfig,
            },
          },
        },
      },
    },
    {
      errors: ['source.knip.workspaces["@example/app"]'],
      files: () =>
        createPackageFixture({ source: 'export const value = 1;\n' }),
      name: 'rejects invalid source.knip workspaces config even without workspace declarations',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': [],
            } as unknown as Record<string, SourceKnipWorkspaceConfig>,
          },
        },
      },
    },
    {
      errors: ['source.knip.workspaces["@example/app"].project'],
      files: () =>
        createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      name: 'rejects raw source.knip fields before Knip execution',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                project: ['packages/app/src/index.ts'],
              } as unknown as SourceKnipWorkspaceConfig,
            },
          },
        },
      },
    },
    {
      errors: [
        'source.knip.workspaces["@example/app"].tsConfig',
        'source.knip.workspaces["@example/internal"].tsConfig',
      ],
      files: () => createReexportWorkspaceFiles(),
      name: 'rejects removed workspace tsConfig configs as unknown fields',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': { tsConfig: '../tsconfig.dts.json' },
              '@example/internal': {
                tsConfig: ['tsconfig.dts.json'],
              } as unknown as SourceKnipWorkspaceConfig,
            },
          },
        } as unknown as SourceCheckConfig,
      },
    },
    {
      errors: ['source.knip.workspaces["@example/app"].experimental'],
      files: () => createReexportWorkspaceFiles(),
      name: 'rejects neutral unknown source Knip workspace config fields',
      options: {
        source: {
          knip: {
            workspaces: {
              '@example/app': {
                experimental: true,
              } as unknown as SourceKnipWorkspaceConfig,
            },
          },
        },
      },
    },
  ])('$name', async ({ errors, files, options }) => {
    await withFixture(
      files(),
      async (fixture) => {
        const result = isRunSourceCheck(fixture.config);
        for (const expectedError of errors) {
          await expect(result).rejects.toThrow(expectedError);
        }
      },
      options,
    );
  });

  it.each([false, true])(
    'checks cross-package relative imports under the configured policy (strict: %s)',
    async (strict) => {
      await withFixture(
        createWorkspacePackageFiles({
          appSource:
            "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
        }),
        async (fixture) => {
          await expect(isRunSourceCheck(fixture.config)).resolves.toBe(!strict);
        },
        { source: { forbidCrossPackageRelativeImports: strict } },
      );
    },
  );

  it.each([
    './src/declared-but-not-used.ts',
    { import: './src/declared-but-not-used.ts', require: 'unrelated-package' },
    {
      types: './linked/../../packages/internal/src/index.ts',
      default: '@example/internal',
    },
  ])(
    'rejects a #imports relative target escaping its declaring package (%j)',
    async (target) => {
      await withSourceErrorSpy(
        createAppWithInternalWorkspaceFiles({
          appManifest: {
            dependencies: { '@example/internal': 'workspace:*' },
            imports: { '#internal': target },
          },
          appSource:
            "import { internalValue } from '#internal';\nexport const value = internalValue;\n",
          pathAlias: { '#internal': ['../packages/internal/src/index.ts'] },
        }),
        async (fixture, getErrors) => {
          await expect(isRunSourceCheck(fixture.config)).resolves.toBe(false);
          expect(getErrors()).toContain(
            'Package import relative target escapes package scope  1 issue',
          );
        },
      );
    },
  );

  it.each(
    (['astro', 'svelte-check'] as const).flatMap((checker) =>
      (['NodeNext', 'Bundler'] as const).map((resolution) => ({
        checker,
        resolution,
      })),
    ),
  )(
    'checks each #imports occurrence in ordinary TypeScript with $checker and $resolution',
    async ({ checker, resolution }) => {
      const isNodeNext = resolution === 'NodeNext';
      const toolchain: Record<string, string> = {
        typescript: 'typescript',
        ...(checker === 'astro'
          ? { astro: 'astro', '@astrojs/check': '@astrojs/check' }
          : {
              svelte: 'svelte-v4-min',
              'svelte-check': 'svelte-check-v4-min',
              svelte2tsx: 'svelte2tsx',
            }),
      };
      const devDependencies = Object.fromEntries(
        Object.keys(toolchain).map((name) => [name, '*']),
      );
      await withFixture(
        {
          'app/package.json': stringifyConfig({
            name: 'app',
            type: 'module',
            dependencies: {
              [isNodeNext ? 'esm-branch' : 'cjs-branch']: '1.0.0',
            },
            devDependencies,
            imports: {
              '#pick': { import: 'esm-branch', require: 'cjs-branch' },
            },
          }),
          'app/tsconfig.json': stringifyConfig({
            compilerOptions: {
              module: isNodeNext ? 'NodeNext' : 'ESNext',
              moduleResolution: resolution,
              noLib: true,
              types: [],
            },
            files: ['src/index.ts'],
          }),
          'app/src/index.ts': [
            "import { value } from '#pick';",
            "import type { Value } from '#pick' with { 'resolution-mode': 'require' };",
            'export const selected: Value = value;',
          ].join('\n'),
          ...createNodeModulePackage(
            'esm-branch',
            'export declare const value: 1;',
          ),
          ...createNodeModulePackage('cjs-branch', 'export type Value = 1;'),
        },
        async (fixture) => {
          for (const [name, installed] of Object.entries(toolchain)) {
            const link = fixture.path('app/node_modules', name);
            await mkdir(path.dirname(link), { recursive: true });
            await symlink(
              await realpath(
                new URL(`../../node_modules/${installed}`, import.meta.url),
              ),
              link,
              'junction',
            );
          }
          fixture.config.regions!.checkers = {
            [checker]: { include: ['app/tsconfig.json'] },
          };
          const sourceIssues: SourceCheckIssue[] = [];
          await isRunSourceCheck(fixture.config, {
            ...DEFERRED_REPORT,
            sourceIssues,
          });
          expect(sourceIssues).toMatchObject([
            {
              code: LIMINA_CHECK_ISSUE_CODES.sourcePackageImportUnauthorized,
              facts: {
                dependencyName: isNodeNext ? 'cjs-branch' : 'esm-branch',
                line: isNodeNext ? 2 : 1,
                specifier: '#pick',
              },
            },
          ]);
        },
        { source: { knip: false } },
      );
    },
  );

  it.each(
    (
      [
        ['source:check'],
        ['graph:check', 'source:check'],
        ['source:check', 'graph:check'],
      ] as const
    ).flatMap((steps) => [false, true].map((cache) => ({ cache, steps }))),
  )(
    'enforces #imports package authority with cache=$cache and steps=$steps',
    async ({ cache, steps }) => {
      await withFixture(
        {
          'limina.config.mjs': 'export default {};',
          'app/package.json': stringifyConfig({
            name: 'app',
            private: true,
            type: 'module',
            dependencies: { permitted: '1.0.0' },
            imports: {
              '#pick': { import: 'permitted', require: 'restricted' },
            },
          }),
          'app/tsconfig.json': stringifyConfig({
            compilerOptions: { module: 'NodeNext', noLib: true, types: [] },
            include: ['src/*.ts'],
          }),
          'app/src/permitted.ts':
            "import type { Branch } from '#pick' with { 'resolution-mode': 'import' };\nexport type Selected = Branch;\n",
          'app/src/restricted.ts':
            "import type { Branch } from '#pick' with { 'resolution-mode': 'require' };\nexport type Selected = Branch;\n",
          ...createNodeModulePackage('permitted', 'export interface Branch {}'),
          ...createNodeModulePackage(
            'restricted',
            'export interface Branch {}',
          ),
        },
        async (fixture) => {
          const { config } = fixture;
          config.cache = cache;
          config.pipelines = { authority: [...steps] };
          const preflight = new LiminaPreflightManager({
            config,
            analysisCache: true,
            subscriptionPlan: planPipelineSubscriptions(config, 'authority'),
          });

          try {
            const result = await runPipelineWithResult(config, 'authority', {
              preflight,
            });
            expect(result.issues).toEqual([
              expect.objectContaining({
                code: LIMINA_CHECK_ISSUE_CODES.sourcePackageImportUnauthorized,
                filePath: 'app/src/restricted.ts',
                task: 'source:check',
              }),
            ]);
            expect(
              result.results.slice(-steps.length).map(({ status }) => status),
            ).toEqual(
              steps.map((step) =>
                step === 'source:check' ? 'failed' : 'passed',
              ),
            );
          } finally {
            preflight.dispose();
          }
        },
        { source: { knip: false } },
      );
    },
  );

  it('reports unreachable owners and follows updated references on the next check', async () => {
    await withSourceErrorSpy(
      {
        ...createCheckedPackageFiles(),
        'app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'app/tsconfig.tools.json': typecheckConfig(['tools/**/*.ts']),
        'app/tools/build.ts': "export const tool = 'checked';\n",
        'external/tsconfig.json': solutionConfig([
          '../app/tsconfig.tools.json',
        ]),
      },
      async (fixture, getErrors) => {
        const checkIssues: LiminaCheckIssue[] = [];
        const sourceIssues: SourceCheckIssue[] = [];

        await expect(
          isRunSourceCheck(fixture.config, {
            deferSnapshot: true,
            issues: checkIssues,
            sourceIssues,
          }),
        ).resolves.toBe(false);
        const errors = getErrors();

        expect(errors).toContain(
          'Tsconfig search cannot determine module owner  1 issue',
        );
        expect(errors).toContain('resolver tsconfig: app/tsconfig.json');
        expect(errors).toContain('app/tools/build.ts');
        expect(
          sourceIssues.some(
            (issue) =>
              'filePath' in issue &&
              issue.filePath?.endsWith('app/tools/build.ts'),
          ),
        ).toBe(true);

        const checkIssue = checkIssues.find(
          (issue) =>
            issue.title === 'Tsconfig search cannot determine module owner',
        );
        expect(checkIssue?.evidence).toEqual([
          expect.objectContaining({
            label: 'diagnostic',
            lines: expect.arrayContaining([
              'Tsconfig search cannot determine module owner:',
              '  file: app/tools/build.ts',
              '  resolver tsconfig: app/tsconfig.json',
            ]),
          }),
        ]);
        expect(checkIssue?.detailLines).toBeUndefined();

        await writeText(
          fixture.path('app/tsconfig.json'),
          solutionConfig(['./tsconfig.lib.json', './tsconfig.tools.json']),
        );
        await expect(
          isRunSourceCheck(fixture.config, DEFERRED_REPORT),
        ).resolves.toBe(true);
      },
    );
  });

  it.each([
    { name: 'omitted', knip: undefined },
    { name: 'false', knip: false },
  ])('records disabled Knip phase for $name', async ({ knip }) => {
    await withFixture(
      createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      async (fixture) => {
        const resolveKnipCliPath = vi.fn(() => {
          throw new Error('Knip resolver should not run while disabled.');
        });
        const knipRunner = vi.fn(async () => '{"issues":[]}');
        let stats: LiminaCheckRunTaskStats | undefined;
        const { chunks, progress } = createSourceFlowCapture();

        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner,
            onStats: (nextStats) => {
              stats = nextStats;
            },
            progress,
            report: { defer: true },
            resolveKnipCliPath,
          }),
        ).resolves.toBe(true);

        const knipItems = (stats?.items ?? []).filter(
          (item) => item.name === 'knip source usage',
        );
        expect(knipItems).toHaveLength(1);
        expect(knipItems[0]).toMatchObject({
          checksPassed: 0,
          checksTotal: 0,
          issues: 0,
          status: 'skipped',
        });
        expect(knipItems.some((item) => item.status === 'passed')).toBe(false);
        expect(resolveKnipCliPath).not.toHaveBeenCalled();
        expect(knipRunner).not.toHaveBeenCalled();
        expect(stripAnsi(chunks.join(''))).toContain('source.knip is disabled');
        expect(stripAnsi(chunks.join(''))).not.toContain('skipping check');
      },
      knip === undefined ? {} : { source: { knip } },
    );
  });

  it('hard-fails before source run-state creation when enabled Knip is missing', async () => {
    await withFixture(
      createReexportWorkspaceFiles(),
      async (fixture) => {
        const resolveKnipCliPath = vi.fn(() => {
          throw createMissingKnipToolError();
        });

        await expect(
          isRunSourceCheck(fixture.config, {
            report: { defer: true },
            resolveKnipCliPath,
          }),
        ).rejects.toThrow('Missing Limina runtime dependency:');
        expect(resolveKnipCliPath).toHaveBeenCalledOnce();
      },
      { source: { knip: true } },
    );
  });

  it('runs the enabled source precheck before generated graph preparation', async () => {
    await withFixture(
      createReexportWorkspaceFiles(),
      async (fixture) => {
        let isGeneratedGraphCalled = false;
        const resolveKnipCliPath = vi.fn(() => {
          throw createMissingKnipToolError();
        });

        await expect(
          isRunSourceCheck(fixture.config, {
            generatedGraphProvider: async () => {
              isGeneratedGraphCalled = true;
              throw new Error('Generated graph should not run.');
            },
            report: { defer: true },
            resolveKnipCliPath,
          }),
        ).rejects.toThrow('Missing Limina runtime dependency:');
        expect(isGeneratedGraphCalled).toBe(false);
        expect(resolveKnipCliPath).toHaveBeenCalledOnce();
      },
      { source: { knip: true } },
    );
  });

  it('bypasses Knip resolution when an injected runner is provided', async () => {
    await withFixture(
      createReexportWorkspaceFiles(),
      async (fixture) => {
        const resolveKnipCliPath = vi.fn(() => {
          throw new Error('Injected runner should bypass Knip resolution.');
        });
        const knipRunner = vi.fn(async () => '{"issues":[]}');

        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner,
            report: { defer: true },
            resolveKnipCliPath,
          }),
        ).resolves.toBe(true);
        expect(resolveKnipCliPath).not.toHaveBeenCalled();
        expect(knipRunner).toHaveBeenCalled();
      },
      { source: { knip: true } },
    );
  });

  it('propagates a runtime Knip missing-tool failure instead of soft-skipping', async () => {
    await withFixture(
      createReexportWorkspaceFiles(),
      async (fixture) => {
        const { chunks, progress } = createSourceFlowCapture();
        let stats: LiminaCheckRunTaskStats | undefined;

        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner: async () => {
              throw createMissingKnipToolError();
            },
            onStats: (nextStats) => {
              stats = nextStats;
            },
            progress,
            report: { defer: true },
          }),
        ).rejects.toThrow('Missing Limina runtime dependency:');

        const output = stripAnsi(chunks.join(''));
        expect(output).toMatch(
          /\[fail\] knip source usage \((?:<?\d+ms|\d+(?:\.\d+)?s)\)/u,
        );
        expect(output).not.toContain('skipping check');
        expect(stats).toBeUndefined();
      },
      { source: { knip: true } },
    );
  });

  it('rejects invalid unused dependency ignore entries', async () => {
    const ignore = [
      { dep: '@example/internal' },
      { dep: 'zod', reason: 'External packages are outside this rule.' },
      {
        dep: '@example/app',
        reason: 'The dependency is not declared by this importer.',
      },
    ] as unknown as SourceKnipWorkspaceConfig['ignoreDependencies'];

    await withSourceErrorSpy(
      createWorkspacePackageFiles({ appSource: 'export const value = 1;\n' }),
      async (fixture, getErrors) => {
        await expect(isRunSourceCheck(fixture.config)).rejects.toThrow(
          '.reason',
        );
        ignore![0]!.reason = '';
        await expect(isRunSourceCheck(fixture.config)).resolves.toBe(false);
        const errors = getErrors();

        expect(errors).toContain('reason must be a non-empty string');
        expect(errors).toContain('dep must name a package from the workspace');
        expect(errors).toContain('importer: @example/app');
      },
      {
        source: {
          knip: {
            workspaces: { '@example/app': { ignoreDependencies: ignore } },
          },
        },
      },
    );
  });

  it('retains nameless workspace package importers in Knip analysis', async () => {
    await withFixture(
      createWorkspacePackageFiles({
        appManifest: { name: undefined },
        appSource: "export { internalValue } from '@example/internal';\n",
      }),
      async (fixture) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner: async () =>
              JSON.stringify({
                issues: [
                  {
                    dependencies: [{ name: '@example/internal' }],
                    file: 'packages/app/package.json',
                  },
                ],
              }),
          }),
        ).resolves.toBe(false);
      },
      { source: { knip: true } },
    );
  });

  it('falls back to Knip default tsconfig when package build scripts do not declare a Knip tsconfig source', async () => {
    await withFixture(
      {
        'app/package.json': stringifyConfig({
          exports: { '.': './src/index.ts' },
          name: '@example/app',
          type: 'module',
        }),
        'app/src/index.ts': 'export const value = 1;\n',
        'app/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        const invocations: KnipCliInvocation[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner: async (options) => {
              invocations.push(options);
              return '{"issues":[]}';
            },
          }),
        ).resolves.toBe(true);

        expect(invocations).toHaveLength(1);
        expect(invocations[0]).toMatchObject({ workspaceNames: ['app'] });
        expect(invocations[0]?.tsConfigFile).toBeUndefined();
      },
      { source: { knip: true } },
    );
  });

  it('rejects unsupported package build scripts instead of falling back to Knip default tsconfig', async () => {
    await withSourceErrorSpy(
      {
        'app/package.json': stringifyConfig({
          exports: { '.': './src/index.ts' },
          name: '@example/app',
          scripts: { build: 'limina build $CONFIG' },
          type: 'module',
        }),
        'app/src/index.ts': 'export const value = 1;\n',
        'app/tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner: async () => {
              throw new Error('Knip should not run after script diagnostics.');
            },
          }),
        ).resolves.toBe(false);
        const errors = getErrors();

        expect(errors).toContain(
          'Unsupported package build script for generated Knip tsconfig  1 issue',
        );
        expect(errors).toContain('command: limina build $CONFIG');
        expect(errors).toContain('static limina build scripts');
      },
      { source: { knip: true } },
    );
  });

  it('mixes generated Knip tsconfig groups with default Knip tsconfig fallback groups', async () => {
    const createSimpleMember = (name: string) => ({
      [`packages/${name}/package.json`]: stringifyConfig({
        exports: { '.': './src/index.ts' },
        name: `@example/${name}`,
        type: 'module',
      }),
      [`packages/${name}/src/index.ts`]: `export const ${name}Value = 1;\n`,
      [`packages/${name}/tsconfig.json`]: solutionConfig([
        './tsconfig.lib.json',
      ]),
      [`packages/${name}/tsconfig.lib.dts.json`]: buildConfig({
        include: ['src/**/*.ts'],
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
      [`packages/${name}/tsconfig.lib.json`]: typecheckConfig(['src/**/*.ts']),
    });

    await withFixture(
      {
        ...createWorkspaceRootFiles(),
        'packages/app/package.json': stringifyConfig({
          exports: { '.': './dist/index.js' },
          name: '@example/app',
          scripts: {
            build: 'limina build tsconfig.dts.json --raw --preset tsc',
          },
          type: 'module',
        }),
        'packages/app/src/index.ts': 'export const appValue = 1;\n',
        'packages/app/tsconfig.dts.json': buildConfig({
          compilerOptions: { outDir: './dist', rootDir: './src' },
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './dist/.tsbuildinfo',
        }),
        'packages/app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/app/tsconfig.lib.dts.json': buildConfig({
          include: ['src/**/*.ts'],
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        }),
        'packages/app/tsconfig.lib.json': typecheckConfig(['src/**/*.ts']),
        ...createSimpleMember('tool'),
        ...createSimpleMember('cli'),
      },
      async (fixture) => {
        const invocations: KnipCliInvocation[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            knipRunner: async (options) => {
              invocations.push(options);
              return '{"issues":[]}';
            },
          }),
        ).resolves.toBe(true);

        const generatedInvocation = invocations.find(
          (invocation) => invocation.tsConfigFile,
        );
        const defaultInvocation = invocations.find(
          (invocation) => !invocation.tsConfigFile,
        );

        expect(invocations).toHaveLength(2);
        expect(generatedInvocation?.workspaceNames).toEqual(['packages/app']);
        expect(generatedInvocation?.tsConfigFile).toBe('tsconfig.dts.json');
        expect(defaultInvocation?.tsConfigFile).toBeUndefined();
        expect(
          [...(defaultInvocation?.workspaceNames ?? [])].sort(
            (left, right) => Number(left > right) - Number(left < right),
          ),
        ).toEqual(['packages/cli', 'packages/tool']);
      },
      { source: { knip: true } },
    );
  });

  it('rejects source modules unreachable from package entries', async () => {
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/dead.ts': 'export const deadValue = 1;\n',
      },
      async (fixture, getErrors) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, { sourceIssues }),
        ).resolves.toBe(false);
        const errors = getErrors();

        expect(errors).toContain('Found 1 unused source module in 1 package.');
        expect(errors).toContain(`rule: ${SOURCE_ISSUE_CODES.unusedModule}`);
        expect(errors).toContain('@example/app');
        expect(errors).toContain('packages/app/src/dead.ts');
        expect(
          sourceIssues.find(
            (issue) => issue.code === SOURCE_ISSUE_CODES.unusedModule,
          ),
        ).toMatchObject({
          external: { code: 'files', tool: 'knip' },
          facts: {
            filePath: fixture.path('packages/app/src/dead.ts'),
            kind: 'unused-module',
            packageManifestPath: fixture.path('packages/app/package.json'),
            packageName: '@example/app',
          },
          task: 'source:check',
        });
      },
      { source: { knip: true } },
    );
  });

  it('preserves the Knip dependency field as external code', async () => {
    await withSourceErrorSpy(
      createWorkspacePackageFiles({
        appSource: 'export const appValue = 1;\n',
      }),
      async (fixture) => {
        const sourceIssues: SourceCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, { sourceIssues }),
        ).resolves.toBe(false);
        expect(
          sourceIssues.find(
            (issue) =>
              issue.code === SOURCE_ISSUE_CODES.unusedWorkspaceDependency,
          ),
        ).toMatchObject({
          dependencyName: '@example/internal',
          external: { code: 'dependencies', tool: 'knip' },
          facts: {
            dependencyName: '@example/internal',
            kind: 'unused-workspace-dependency',
            packageManifestPath: fixture.path('packages/app/package.json'),
            packageName: '@example/app',
            sectionName: 'dependencies',
            specifier: 'workspace:*',
          },
          task: 'source:check',
        });
      },
      { source: { knip: true } },
    );
  });

  it('renders unused source summaries in a titled aligned box', async () => {
    await withFixture({}, async (fixture) => {
      const packageJsonPath = path.join(
        fixture.rootDir,
        'packages/app/package.json',
      );
      const issues = [
        createSourceUnusedModuleFinding({
          externalCode: 'files',
          filePath: path.join(fixture.rootDir, 'packages/app/src/dead.ts'),
          ownerDirectory: path.join(fixture.rootDir, 'packages/app'),
          ownerName: '@example/app',
          packageJsonPath,
        }),
        createSourceUnusedWorkspaceDependencyFinding({
          dependencyName: '@example/internal',
          externalCode: 'dependencies',
          ownerName: '@example/app',
          packageJsonPath,
          sectionName: 'dependencies',
          specifier: 'workspace:*',
        }),
      ] satisfies SourceCheckIssue[];

      const report = formatSourceCheckHumanReport({
        color: false,
        config: fixture.config,
        issues,
        report: { command: 'limina check' },
      });
      const summaryLines = report
        .split('\n')
        .filter((line) => line.includes('Found '));

      expect(report).toContain('Source check summary');
      expect(report).toMatch(
        /│ Found 1 unused source module in 1 package\.\s+│/u,
      );
      expect(report).toMatch(
        /│ Found 1 unused workspace package dependency in 1 package\.\s+│/u,
      );
      expect(summaryLines.map((line) => line.indexOf('Found'))).toEqual([2, 2]);
    });
  });

  it('writes only the source last-run snapshot for failed standalone checks', async () => {
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/dead.ts': 'export const deadValue = 1;\n',
      },
      async (fixture) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            report: { command: 'limina check' },
          }),
        ).resolves.toBe(false);

        const snapshot = await readSourceIssueSnapshot(fixture.rootDir);

        expect(snapshot).toMatchObject({
          command: 'limina check',
          status: 'completed',
        });
        expect(snapshot?.issues).toEqual([
          {
            code: SOURCE_ISSUE_CODES.unusedModule,
            filePath: 'packages/app/src/dead.ts',
            ownerName: '@example/app',
          },
        ]);
        await expect(
          readCheckIssueSnapshot(fixture.rootDir),
        ).resolves.toBeNull();
      },
      { source: { knip: true } },
    );
  });

  it('writes an empty last-run source issue snapshot for passing checks', async () => {
    await withFixture(createReexportWorkspaceFiles(), async (fixture) => {
      await expect(
        isRunSourceCheck(fixture.config, {
          report: { command: 'limina source check' },
        }),
      ).resolves.toBe(true);

      const snapshot = await readSourceIssueSnapshot(fixture.rootDir);

      expect(snapshot).toMatchObject({
        command: 'limina source check',
        issues: [],
        status: 'completed',
      });
    });
  });

  it('groups and truncates unused source modules by default', async () => {
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/dead-a.ts': 'export const deadA = 1;\n',
        'packages/app/src/dead-b.ts': 'export const deadB = 1;\n',
        'packages/app/src/dead-c.ts': 'export const deadC = 1;\n',
        'packages/app/src/dead-d.ts': 'export const deadD = 1;\n',
        'packages/app/src/dead-e.ts': 'export const deadE = 1;\n',
        'packages/app/src/dead-f.ts': 'export const deadF = 1;\n',
      },
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            report: { command: 'limina check' },
          }),
        ).resolves.toBe(false);

        const errors = getErrors();
        for (const expectedText of [
          'Found 6 unused source modules in 1 package.',
          `rule: ${SOURCE_ISSUE_CODES.unusedModule}`,
          'source.knip.workspaces["@example/app"].ignoreFiles',
          '... 1 more',
          'Show all files:',
          'limina check --verbose',
        ]) {
          expect(errors).toContain(expectedText);
        }
        const plainErrors = stripAnsi(errors);

        expect(plainErrors).toMatch(/┌─+┐\n│\s*@example\/app\s+│/u);
        expect(plainErrors).toMatch(
          /│ package manifest: packages\/app\/package\.json\s+│/u,
        );
      },
      { source: { knip: true } },
    );
  });

  it('expands unused source module report boxes to fit the longest file path', async () => {
    const longUnusedFilePath =
      'packages/app/src/features/really/deeply/nested/module/with/an/excessively/descriptive/generated-unused-component-entry-point.ts';
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        [longUnusedFilePath]: 'export const deadValue = 1;\n',
      },
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            report: { command: 'limina check' },
          }),
        ).resolves.toBe(false);

        const boxedLines = getErrors()
          .split('\n')
          .filter((line) => /^[┌│└]/u.test(line));
        const expectedBoxWidth = longUnusedFilePath.length + '  - '.length + 4;
        const fileLine = boxedLines.find((line) =>
          line.includes(longUnusedFilePath),
        );

        expect(boxedLines.length).toBeGreaterThan(0);
        expect(fileLine).toBe(`│   - ${longUnusedFilePath} │`);
        expect(fileLine?.length).toBe(expectedBoxWidth);
      },
      { source: { knip: true } },
    );
  });

  it('renders filtered verbose unused source module details', async () => {
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/theme/button.ts': 'export const button = 1;\n',
        'packages/app/src/theme/card.ts': 'export const card = 1;\n',
        'packages/app/src/other.ts': 'export const other = 1;\n',
      },
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            report: {
              command: 'limina check',
              packageNames: ['@example/app'],
              rules: [SOURCE_ISSUE_CODES.unusedModule],
              scopes: ['src/theme'],
              verbose: true,
            },
          }),
        ).resolves.toBe(false);

        const errors = getErrors();
        for (const expectedText of [
          'Filters:',
          'package: @example/app',
          `rule: ${SOURCE_ISSUE_CODES.unusedModule}`,
          'scope: src/theme',
          'Matched 2 issues.',
          'files by scope:',
          'src/theme  2 files',
          'packages/app/src/theme/button.ts',
          'packages/app/src/theme/card.ts',
        ]) {
          expect(errors).toContain(expectedText);
        }
        expect(errors).not.toContain('packages/app/src/other.ts');
      },
      { source: { knip: true } },
    );
  });

  it('explains unmatched source issue filters', async () => {
    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/dead.ts': 'export const deadValue = 1;\n',
      },
      async (fixture, getErrors) => {
        await expect(
          isRunSourceCheck(fixture.config, {
            report: {
              command: 'limina check',
              files: ['packages/app/src/missing.ts'],
              rules: ['LIMINA_SOURCE_UNUSED_MODUL'],
              verbose: true,
            },
          }),
        ).resolves.toBe(false);

        const errors = getErrors();
        for (const expectedText of [
          'Unknown issue rule: LIMINA_SOURCE_UNUSED_MODUL',
          `  - ${SOURCE_ISSUE_CODES.unusedModule}`,
          'No issues matched the selected filters.',
          'Available packages with issues:',
          '  - @example/app',
          'Available rules with issues:',
        ]) {
          expect(errors).toContain(expectedText);
        }
      },
      { source: { knip: true } },
    );
  });

  it('applies config-root-relative Knip selectors to an external package island', async () => {
    await withFixture(
      { 'pnpm-workspace.yaml': 'packages: []\n' },
      async (fixture) => {
        const externalDirectory = `${fixture.rootDir}-knip-external`;
        const externalSelector = `../${path.basename(externalDirectory)}`;

        try {
          await writeText(
            path.join(externalDirectory, 'package.json'),
            stringifyConfig(
              withDefaultBuildScript({
                exports: { '.': './src/index.ts' },
                name: '@example/external',
                type: 'module',
              }),
            ),
          );
          await writeText(
            path.join(externalDirectory, 'src/index.ts'),
            'export const publicValue = 1;\n',
          );
          await writeText(
            path.join(externalDirectory, 'src/test-entry.spec.ts'),
            "export { testedValue } from './tested';\n",
          );
          await writeText(
            path.join(externalDirectory, 'src/tested.ts'),
            'export const testedValue = 1;\n',
          );
          await writeText(
            path.join(externalDirectory, 'src/generated/runtime.ts'),
            'export const generatedRuntime = 1;\n',
          );
          await writeText(
            path.join(externalDirectory, 'tsconfig.json'),
            solutionConfig(['./tsconfig.lib.json']),
          );
          await writeText(
            path.join(externalDirectory, 'tsconfig.lib.json'),
            typecheckConfig(['src/**/*.ts']),
          );
          await writeText(
            path.join(fixture.rootDir, 'pnpm-workspace.yaml'),
            `packages:\n  - ${externalSelector}\n`,
          );
          fixture.config.regions = {
            checkers: {
              tsc: { include: [`${externalSelector}/tsconfig.json`] },
            },
          };
          fixture.config.source = {
            knip: {
              workspaces: {
                '@example/external': {
                  entry: [
                    {
                      files: [`${externalSelector}/src/**/*.spec.ts`],
                      reason: 'Vitest loads external spec modules directly.',
                    },
                  ],
                  ignoreFiles: [
                    {
                      file: `${externalSelector}/src/generated/runtime.ts`,
                      reason: 'The external framework loads this module.',
                    },
                  ],
                },
              },
            },
          };

          await expect(isRunSourceCheck(fixture.config)).resolves.toBe(true);
        } finally {
          await rm(externalDirectory, { force: true, recursive: true });
        }
      },
    );
  });

  it('rejects invalid additional source entry configs', async () => {
    const entries = [
      { files: ['packages/app/src/**/*.spec.ts'] },
      { files: [] as string[], reason: 'Empty files.' },
      { files: ['../outside.ts'], reason: 'Outside the repository.' },
      {
        files: ['packages/internal/src/**/*.ts'],
        reason: 'Wrong owner directory.',
      },
    ] as unknown as SourceKnipWorkspaceConfig['entry'];

    await withSourceErrorSpy(
      createReexportWorkspaceFiles(),
      async (fixture, getErrors) => {
        await expect(isRunSourceCheck(fixture.config)).rejects.toThrow(
          '.reason',
        );
        entries![0]!.reason = '';
        await expect(isRunSourceCheck(fixture.config)).resolves.toBe(false);
        const errors = getErrors();

        for (const expectedText of [
          'Invalid source Knip entry config  1 issue',
          'source.knip.workspaces["@example/app"].entry',
          'reason must be a non-empty string',
          'files must be a non-empty array of config-root-relative glob patterns',
          '../outside.ts',
          'file patterns must stay inside the keyed package directory',
        ]) {
          expect(errors).toContain(expectedText);
        }
      },
      {
        source: {
          knip: { workspaces: { '@example/app': { entry: entries } } },
        },
      },
    );
  });

  it('rejects invalid unused source module ignore entries', async () => {
    const ignore = [
      { file: 'packages/app/src/dead.ts' },
      { file: '../outside.ts', reason: 'Outside the repository.' },
      { file: 'packages/internal/src/index.ts', reason: 'Wrong source owner.' },
    ] as unknown as SourceKnipWorkspaceConfig['ignoreFiles'];

    await withSourceErrorSpy(
      {
        ...createReexportWorkspaceFiles(),
        'packages/app/src/dead.ts': 'export const deadValue = 1;\n',
      },
      async (fixture, getErrors) => {
        await expect(isRunSourceCheck(fixture.config)).rejects.toThrow(
          '.reason',
        );
        ignore![0]!.reason = '';
        await expect(isRunSourceCheck(fixture.config)).resolves.toBe(false);
        const errors = getErrors();

        expect(errors).toContain('reason must be a non-empty string');
        expect(errors).toContain(
          'file must belong to the keyed package source module set known to Limina',
        );
      },
      {
        source: {
          knip: { workspaces: { '@example/app': { ignoreFiles: ignore } } },
        },
      },
    );
  });
});

describe('runSourceCheck workspace regions', () => {
  const createSameRootOverlapFiles = () => ({
    ...createPackageFixture({ source: 'export const value = 1;\n' }),
    'packages/a/inner/x/package.json': stringifyConfig({
      name: '@example/x',
      private: true,
    }),
    'packages/a/package.json': stringifyConfig({
      name: '@example/a',
      private: true,
    }),
    'packages/a/pnpm-workspace.yaml': 'packages:\n  - inner/*\n',
    'pnpm-workspace.yaml':
      'packages:\n  - app\n  - packages/a\n  - packages/a/inner/*\n',
  });

  it.each([
    {
      files: () => ({
        ...createPackageFixture({ source: 'export const value = 1;\n' }),
        'app/fixture/pnpm-workspace.yaml': 'packages: []\n',
      }),
      name: 'does not require exclusions for nested pnpm workspace boundaries',
    },
    {
      files: () => ({
        ...createPackageFixture({ source: 'export const value = 1;\n' }),
        'app/fixture/package.json': '{\n',
        'app/fixture/pnpm-workspace.yaml': 'packages:\n  - .\n',
      }),
      name: 'does not read invalid package metadata behind a nested workspace boundary',
    },
  ])('$name', async ({ files }) => {
    await withSourceInfoSpy(files(), async (fixture) => {
      await expect(
        isRunSourceCheck(fixture.config, {
          clearScreen: false,
          ...DEFERRED_REPORT,
        }),
      ).resolves.toBe(true);
    });
  });

  it('does not add a checker-entry error at an exact nested workspace overlap', async () => {
    await withSourceInfoSpy(
      {
        ...createPackageFixture({ source: 'export const value = 1;\n' }),
        'app/pnpm-workspace.yaml': 'packages: []\n',
      },
      async (fixture) => {
        const issues: LiminaCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            clearScreen: false,
            ...DEFERRED_REPORT,
            issues,
          }),
        ).resolves.toBe(false);
        expect(issues.map((issue) => issue.code)).toEqual([
          'LIMINA_WORKSPACE_REGION_OVERLAP',
        ]);
      },
    );
  });

  it.each([
    {
      exclude: {
        include: ['app'],
        kind: 'workspace-package' as const,
        reason: 'App is checked separately.',
      },
      files: () => ({
        ...createPackageFixture({ source: 'export const value = 1;\n' }),
        'app/pnpm-workspace.yaml': 'packages: []\n',
      }),
      name: 'accepts an excluded package that would otherwise overlap a workspace root',
    },
    {
      exclude: {
        include: ['packages/a'],
        kind: 'workspace-package' as const,
        reason: 'Nested package is checked separately.',
      },
      files: createSameRootOverlapFiles,
      name: 'keeps active descendants after excluding an overlapping parent',
    },
  ])('$name', async ({ exclude, files }) => {
    await withSourceInfoSpy(files(), async (fixture) => {
      const issues: LiminaCheckIssue[] = [];
      (fixture.config.regions ??= {}).scope = { exclude: [exclude] };
      await expect(
        isRunSourceCheck(fixture.config, {
          clearScreen: false,
          ...DEFERRED_REPORT,
          issues,
        }),
      ).resolves.toBe(true);
      expect(issues).toEqual([]);
    });
  });

  it('reports activated same-root overlap before constructing nested owners', async () => {
    await withSourceInfoSpy(createSameRootOverlapFiles(), async (fixture) => {
      const issues: LiminaCheckIssue[] = [];
      await expect(
        isRunSourceCheck(fixture.config, {
          clearScreen: false,
          ...DEFERRED_REPORT,
          issues,
        }),
      ).resolves.toBe(false);
      expect(issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
            filePath: 'packages/a/pnpm-workspace.yaml',
            task: 'workspace:validate',
          }),
        ]),
      );
    });
  });

  it('fails source check when graph preparation sees imports into excluded nested regions', async () => {
    await withSourceInfoSpy(
      {
        ...createPackageFixture({
          source:
            "import { fixtureValue } from '../fixture/pkg/src/value';\nexport const value = fixtureValue;\n",
        }),
        'app/fixture/pkg/src/value.ts': 'export const fixtureValue = 1;\n',
        'app/fixture/pnpm-workspace.yaml': 'packages:\n  - pkg\n',
      },
      async (fixture) => {
        const issues: LiminaCheckIssue[] = [];
        await expect(
          isRunSourceCheck(fixture.config, {
            clearScreen: false,
            ...DEFERRED_REPORT,
            issues,
          }),
        ).resolves.toBe(false);

        expect(issues.map((issue) => issue.code)).toContain(
          'LIMINA_GRAPH_PREPARE_FAILED',
        );
        expect(issues[0]?.detailLines).toEqual(
          expect.arrayContaining([
            'Generated graph import crosses governance boundary:',
            '  resolved file: app/fixture/pkg/src/value.ts',
            '  boundary kind: workspace-root',
            '  boundary root: app/fixture',
          ]),
        );
      },
    );
  });

  describe('source.rules dependency denials', () => {
    it.each<{
      denied: string;
      files: () => Record<string, string>;
      name: string;
      reason: string;
      specifier: string;
    }>([
      {
        denied: 'node:*',
        files: () =>
          createPackageFixture({
            source:
              "import { readFileSync } from 'node:fs';\nexport const value = readFileSync;\n",
          }),
        name: 'denies Node builtins even under default runtimeModules exemption',
        reason: 'client code must not import Node builtins',
        specifier: 'node:fs',
      },
      {
        denied: 'node:test',
        files: () =>
          createPackageFixture({
            source:
              "import test from 'node:test';\nexport const value = test;\n",
          }),
        name: 'denies prefix-only Node builtins',
        reason: 'runtime code must not import test harness',
        specifier: 'node:test',
      },
      {
        denied: 'zod',
        files: () =>
          createPackageFixture({
            manifest: { dependencies: { zod: '^4.0.0' } },
            source: "import { z } from 'zod/v4';\nexport const value = z;\n",
          }),
        name: 'denies third-party package subpath imports by package root',
        reason: 'runtime code must not import validation packages',
        specifier: 'zod/v4',
      },
      {
        denied: '#internal/*',
        files: () => ({
          ...createPackageFixture({
            manifest: { imports: { '#internal/*': './src/internal/*.ts' } },
            source:
              "import { secret } from '#internal/secret';\nexport const value = secret;\n",
          }),
          'app/src/internal/secret.ts': 'export const secret = 1;\n',
        }),
        name: 'denies package.json #imports patterns',
        reason: 'runtime code must not import internal aliases',
        specifier: '#internal/secret',
      },
    ])('$name', async ({ denied, files, reason, specifier }) => {
      await withFixture(
        files(),
        async (fixture) => {
          const issues: LiminaCheckIssue[] = [];
          const isPassed = await isRunSourceCheck(fixture.config, {
            clearScreen: false,
            ...DEFERRED_REPORT,
            issues,
          });
          expect(isPassed).toBe(false);
          expect(issues).toContainEqual(
            expect.objectContaining({
              code: LIMINA_CHECK_ISSUE_CODES.sourceDependencyDenied,
              evidence: expect.arrayContaining([
                { label: 'import', value: specifier },
                { label: 'denied dependency', value: denied },
              ]),
              filePath: 'app/src/index.ts',
              packageName: '@example/app',
              reason,
              task: 'source:check',
            }),
          );
        },
        {
          source: {
            rules: [
              {
                from: 'app/tsconfig.lib.json',
                deny: [{ dep: denied, reason }],
              },
            ],
          },
        },
      );
    });

    it.each<{
      link?: boolean;
      name: string;
      source: string;
      specifier: string;
    }>([
      {
        link: true,
        name: 'denies workspace package imports',
        source:
          "import { internalValue } from '@example/internal';\nexport const value = internalValue;\n",
        specifier: '@example/internal',
      },
      {
        name: 'denies relative imports resolving into a denied workspace package',
        source:
          "import { internalValue } from '../../internal/src/index';\nexport const value = internalValue;\n",
        specifier: '../../internal/src/index',
      },
      {
        link: true,
        name: 'denies require.resolve targeting a denied workspace package',
        source:
          "export const internalPath = require.resolve('@example/internal');\n",
        specifier: '@example/internal',
      },
    ])('$name', async ({ link, source, specifier }) => {
      await withFixture(
        createWorkspacePackageFiles({ appSource: source }),
        async (fixture) => {
          if (link) {
            await rm(fixture.path('node_modules/@example/internal'), {
              force: true,
              recursive: true,
            });
            await mkdir(fixture.path('node_modules/@example'), {
              recursive: true,
            });
            await symlink(
              fixture.path('packages/internal'),
              fixture.path('node_modules/@example/internal'),
              'dir',
            );
          }
          const issues: LiminaCheckIssue[] = [];
          const isPassed = await isRunSourceCheck(fixture.config, {
            clearScreen: false,
            ...DEFERRED_REPORT,
            issues,
          });
          expect(isPassed).toBe(false);
          expect(issues).toContainEqual(
            expect.objectContaining({
              code: LIMINA_CHECK_ISSUE_CODES.sourceDependencyDenied,
              evidence: expect.arrayContaining([
                { label: 'import', value: specifier },
                { label: 'denied dependency', value: '@example/internal' },
              ]),
              filePath: 'packages/app/src/index.ts',
              packageName: '@example/app',
              task: 'source:check',
            }),
          );
        },
        {
          source: {
            rules: [
              {
                from: 'packages/app/tsconfig.lib.json',
                deny: [
                  {
                    dep: '@example/internal',
                    reason: 'app must not consume internal directly',
                  },
                ],
              },
            ],
          },
        },
      );
    });

    it('scopes rules by source config selector, combines matching rules with AND, and warns on unmatched globs', async () => {
      const warnSpy = vi
        .spyOn(SourceLogger, 'warn')
        .mockImplementation(() => {});
      try {
        await withFixture(
          {
            'app/package.json': stringifyConfig({
              name: '@example/app',
              private: true,
              type: 'module',
            }),
            'app/tsconfig.json': solutionConfig([
              './tsconfig.client.json',
              './tsconfig.node.json',
            ]),
            'app/tsconfig.client.json': typecheckConfig(['src/client.ts']),
            'app/tsconfig.node.json': typecheckConfig(['src/node.ts']),
            'app/src/client.ts':
              "import { readFileSync } from 'node:fs';\nexport const client = readFileSync;\n",
            'app/src/node.ts':
              "import { readFileSync } from 'node:fs';\nexport const server = readFileSync;\n",
          },
          async (fixture) => {
            const issues: LiminaCheckIssue[] = [];
            const isPassed = await isRunSourceCheck(fixture.config, {
              clearScreen: false,
              ...DEFERRED_REPORT,
              issues,
            });
            expect(isPassed).toBe(false);
            const denied = issues.filter(
              (issue) =>
                issue.code === LIMINA_CHECK_ISSUE_CODES.sourceDependencyDenied,
            );
            expect(denied).toHaveLength(2);
            expect(
              denied.every((issue) => issue.filePath === 'app/src/client.ts'),
            ).toBe(true);
            expect(warnSpy).toHaveBeenCalledWith(
              expect.stringContaining('app/tsconfig.missing-*.json'),
            );
          },
          {
            source: {
              rules: [
                {
                  from: 'app/tsconfig.client.json',
                  deny: [{ dep: 'node:*', reason: 'no node in client' }],
                },
                {
                  from: ['app/tsconfig.cli*.json'],
                  deny: [{ dep: 'fs', reason: 'no fs in client' }],
                },
                {
                  from: 'app/tsconfig.missing-*.json',
                  deny: [{ dep: 'node:*', reason: 'unused glob' }],
                },
              ],
            },
          },
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('reports LIMINA_SOURCE_RULE_INVALID for invalid from literals and invalid deny entries', async () => {
      await withFixture(
        createPackageFixture({ source: 'export const value = 1;\n' }),
        async (fixture) => {
          const issues: LiminaCheckIssue[] = [];
          const isPassed = await isRunSourceCheck(fixture.config, {
            clearScreen: false,
            ...DEFERRED_REPORT,
            issues,
          });
          expect(isPassed).toBe(false);
          const invalid = issues.filter(
            (issue) =>
              issue.code === LIMINA_CHECK_ISSUE_CODES.sourceRuleInvalid,
          );
          expect(invalid.map((issue) => issue.scope)).toEqual(
            expect.arrayContaining([
              'source.rules[0].from',
              'source.rules[1].from',
              'source.rules[2].from',
              'source.rules[3].deny[0].dep',
              'source.rules[3].deny[1].reason',
            ]),
          );
        },
        {
          source: {
            rules: [
              { from: 'app/tsconfig.json', deny: [] },
              { from: 'app', deny: [] },
              { from: '.limina/tsconfig/x.json', deny: [] },
              {
                from: 'app/tsconfig.lib.json',
                deny: [
                  { dep: './relative', reason: 'invalid path' },
                  { dep: 'node:fs', reason: ' ' },
                ],
              },
            ],
          },
        },
      );
    });

    it('invalidates the source verdict cache when source.rules changes', async () => {
      await withFixture(
        createPackageFixture({
          source:
            "import { readFileSync } from 'node:fs';\nexport const value = readFileSync;\n",
        }),
        async (fixture) => {
          const initialIssues: LiminaCheckIssue[] = [];
          await expect(
            isRunSourceCheck(fixture.config, {
              clearScreen: false,
              ...DEFERRED_REPORT,
              issues: initialIssues,
            }),
          ).resolves.toBe(true);

          const deniedIssues: LiminaCheckIssue[] = [];
          const updatedConfig: ResolvedLiminaConfig = {
            ...fixture.config,
            source: {
              rules: [
                {
                  from: 'app/tsconfig.lib.json',
                  deny: [{ dep: 'node:*', reason: 'now denied' }],
                },
              ],
            },
          };
          await expect(
            isRunSourceCheck(updatedConfig, {
              clearScreen: false,
              ...DEFERRED_REPORT,
              issues: deniedIssues,
            }),
          ).resolves.toBe(false);
          expect(deniedIssues.map((issue) => issue.code)).toContain(
            LIMINA_CHECK_ISSUE_CODES.sourceDependencyDenied,
          );
        },
        { source: { rules: [] } },
      );
    });
  });
});
