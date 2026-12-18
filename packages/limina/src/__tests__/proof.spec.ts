import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import {
  type LiminaCheckIssue,
  readCheckIssueSnapshot,
} from '../check-reporting/snapshot';
import { isRunProofCheck } from '../commands/proof';
import { collectExpectedSourceFiles } from '../core/workspace/expected-source-files';
import { collectValidatedWorkspaceContext } from '../core/workspace/validated-context';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { createTaskProgressReporter } from '../execution/progress';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { LiminaFlowReporter } from '../flow';
import { ProofLogger } from '../logger';
import { LiminaPreflightManager } from '../preflight';
import { addDtsConfigSemanticFindings } from '../proof/declaration-parity';
import {
  type ProofFinding,
  type ProofFindingForCode,
  type ProofSemanticIssueCode,
} from '../proof/findings';
import { isRunProofCheckImpl } from '../proof/runner';
import { createEmptyFixtureArtifactPlan } from './helpers/artifact-plan';
import {
  createTemporaryDirectory,
  stringifyConfig,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { prepareAndMaterializeGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import {
  createFixturePathResolver,
  toPortablePath,
  toPortableRelativePath,
} from './helpers/path';
import { createPreflightGenerationController } from './helpers/preflight-generation';

const requireFromTest = createRequire(import.meta.url);

function resolveInstalledPackageRoot(
  installedName: string,
  packageName: string,
): string {
  let directory = path.dirname(requireFromTest.resolve(installedName));

  while (true) {
    const manifestPath = path.join(directory, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name?: string;
      };
      if (manifest.name === packageName) return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(`Unable to find the ${packageName} package root.`);
    }
    directory = parent;
  }
}

const BASE_COMPILER_OPTIONS = {
  module: 'ESNext',
  moduleResolution: 'bundler',
  strict: true,
  target: 'ES2023',
  types: [] as string[],
};

const LIB_COMPILER_OPTIONS = {
  lib: ['ES2023'],
  ...BASE_COMPILER_OPTIONS,
};

function tsConfig(
  include: string[],
  options?: {
    compilerOptions?: Record<string, unknown>;
    extra?: Record<string, unknown>;
    withLib?: boolean;
  },
): string {
  const base =
    options?.withLib === false ? BASE_COMPILER_OPTIONS : LIB_COMPILER_OPTIONS;

  return JSON.stringify({
    compilerOptions: {
      ...base,
      ...options?.compilerOptions,
    },
    include,
    ...options?.extra,
  });
}

function dtsConfig(
  extendsPath: string | undefined,
  options: {
    compilerOptions?: Record<string, unknown>;
    extra?: Record<string, unknown>;
    include?: string[];
    omitDeclaration?: boolean;
    outDir?: string;
    rootDir?: string;
    tsBuildInfoFile?: string;
  } = {},
): string {
  return JSON.stringify({
    ...(extendsPath !== undefined && { extends: extendsPath }),
    compilerOptions: {
      composite: true,
      ...(!options.omitDeclaration && {
        declaration: true,
        emitDeclarationOnly: true,
      }),
      noEmit: false,
      outDir: options.outDir ?? './.tsbuild',
      ...(options.rootDir !== undefined && { rootDir: options.rootDir }),
      tsBuildInfoFile: options.tsBuildInfoFile ?? './.tsbuild/lib.tsbuildinfo',
      ...options.compilerOptions,
    },
    ...(options.include !== undefined && { include: options.include }),
    ...options.extra,
  });
}

function solutionConfig(
  references: string[],
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({
    ...extra,
    files: [],
    references: references.map((referencePath) => ({ path: referencePath })),
  });
}

const packageDistributionTsconfig = () =>
  tsConfig(['src/**/*.ts'], {
    extra: { liminaOptions: { outputs: { outDir: 'dist' } } },
  });

const packageTscChecker = {
  exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
  include: ['packages/pkg/tsconfig.json'],
};

const svelteCheckerPeerFiles = {
  'node_modules/svelte-check/package.json': stringifyConfig({
    name: 'svelte-check',
    version: '4.0.0',
  }),
  'node_modules/typescript/package.json': stringifyConfig({
    name: 'typescript',
    version: '5.9.0',
  }),
};

function getFixtureWorkspacePackageManifestPath(
  relativePath: string,
): string | null {
  const segments = relativePath.split('/');

  return segments[0] !== 'packages' ||
    !segments[1] ||
    segments.length < 3 ||
    segments[2] === 'package.json'
    ? null
    : `packages/${segments[1]}/package.json`;
}

function createFixtureFiles(
  files: Record<string, string>,
): Record<string, string> {
  const gitignore = [
    'package.json',
    'tsconfig*.json',
    '**/tsconfig*.json',
    files['.gitignore'] ?? '',
  ].join('\n');
  const packageManifests: Record<string, string> = {
    'package.json': stringifyConfig({
      name: 'fixture-root',
      private: true,
    }),
  };

  for (const relativePath of Object.keys(files)) {
    const packageJsonPath =
      getFixtureWorkspacePackageManifestPath(relativePath);

    if (!packageJsonPath || Object.hasOwn(files, packageJsonPath)) {
      continue;
    }

    const packageDirectory = path.posix.dirname(packageJsonPath);
    const packageName = path.posix.basename(packageDirectory);

    packageManifests[packageJsonPath] = stringifyConfig({
      name: `@fixture/${packageName}`,
      private: true,
    });
  }

  return {
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...packageManifests,
    ...files,
    '.gitignore': gitignore,
  };
}

function getSvelteFixtureRoots(
  files: Record<string, string>,
  rootDirectory: string,
): string[] {
  return [
    ...new Set(
      Object.keys(files)
        .filter((filePath) => filePath.endsWith('.svelte'))
        .map((filePath) => {
          const segments = filePath.split('/');
          return segments[0] === 'packages' && segments[1]
            ? path.join(rootDirectory, 'packages', segments[1])
            : rootDirectory;
        }),
    ),
  ];
}

async function linkSvelteSemanticToolchain(
  rootDirectory: string,
): Promise<void> {
  const compilerRoot = resolveInstalledPackageRoot(
    'svelte-v4-min/package.json',
    'svelte',
  );
  const transformRoot = resolveInstalledPackageRoot(
    'svelte2tsx/package.json',
    'svelte2tsx',
  );
  const typeScriptRoot = resolveInstalledPackageRoot(
    'typescript/package.json',
    'typescript',
  );
  const nodeModulesDirectory = path.join(rootDirectory, 'node_modules');
  await mkdir(nodeModulesDirectory, { recursive: true });
  await rm(path.join(nodeModulesDirectory, 'typescript'), {
    force: true,
    recursive: true,
  });
  await Promise.all([
    symlink(
      compilerRoot,
      path.join(nodeModulesDirectory, 'svelte'),
      'junction',
    ),
    symlink(
      transformRoot,
      path.join(nodeModulesDirectory, 'svelte2tsx'),
      'junction',
    ),
    symlink(
      typeScriptRoot,
      path.join(nodeModulesDirectory, 'typescript'),
      'junction',
    ),
  ]);
}

interface ProofFixture {
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  path: (...segments: string[]) => string;
  rootDir: string;
}

async function createFixture(
  files: Record<string, string>,
): Promise<ProofFixture> {
  const rootDirectory = await createTemporaryDirectory('limina-proof-');
  const fixtureFiles = createFixtureFiles(files);

  await writeFiles(rootDirectory, fixtureFiles);
  await Promise.all(
    getSvelteFixtureRoots(files, rootDirectory).map(
      linkSvelteSemanticToolchain,
    ),
  );
  const vueTscManifest = requireFromTest.resolve('vue-tsc/package.json');
  await mkdir(path.join(rootDirectory, 'node_modules'), { recursive: true });
  await symlink(
    path.dirname(vueTscManifest),
    path.join(rootDirectory, 'node_modules/vue-tsc'),
    'junction',
  );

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
      },
    }),
    path: (...segments) =>
      toPortablePath(path.join(rootDirectory, ...segments)),
    rootDir: rootDirectory,
  };
}

async function withFixture<T>(
  files: Record<string, string>,
  run: (fixture: ProofFixture) => Promise<T>,
): Promise<T> {
  const fixture = await createFixture(files);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function withFixtureErrorSpy<T>(
  files: Record<string, string>,
  run: (fixture: ProofFixture, getErrorOutput: () => string) => Promise<T>,
): Promise<T> {
  const errorSpy = vi.spyOn(ProofLogger, 'error').mockImplementation(() => {});
  try {
    return await withFixture(files, (fixture) =>
      run(fixture, () => errorSpy.mock.calls.join('\n')),
    );
  } finally {
    errorSpy.mockRestore();
  }
}

async function withPreflight<T>(
  config: ResolvedLiminaConfig,
  run: (preflight: LiminaPreflightManager) => Promise<T>,
): Promise<T> {
  const preflight = new LiminaPreflightManager({ config });
  try {
    return await run(preflight);
  } finally {
    preflight.dispose();
  }
}

function withRegions(
  config: ResolvedLiminaConfig,
  regions: Partial<NonNullable<ResolvedLiminaConfig['regions']>>,
): ResolvedLiminaConfig {
  return {
    ...config,
    regions: {
      scope: config.regions?.scope,
      ...config.regions,
      ...regions,
    },
  };
}

function createProgressCapture(options?: {
  onWrite?: (message: string) => void;
  stdout?: { isTTY: boolean };
}) {
  const chunks: string[] = [];
  const flow = new LiminaFlowReporter({
    env: { CI: 'true' },
    output: {
      write: (message) => {
        chunks.push(message);
        options?.onWrite?.(message);
      },
    },
    ...(options?.stdout !== undefined && { stdout: options.stdout }),
  });

  return {
    chunks,
    progress: createTaskProgressReporter(flow.tree('proof check')),
  };
}

async function collectProofIssues(config: ResolvedLiminaConfig): Promise<{
  issues: LiminaCheckIssue[];
  passed: boolean;
}> {
  const issues: LiminaCheckIssue[] = [];
  const isPassed = await isRunProofCheck(config, {
    clearScreen: false,
    deferSnapshot: true,
    issues,
    report: {
      defer: true,
    },
  });

  return {
    issues,
    passed: isPassed,
  };
}

async function collectTypedProofFindings(
  config: ResolvedLiminaConfig,
  options: NonNullable<Parameters<typeof isRunProofCheckImpl>[1]> = {},
): Promise<{
  findings: ProofFinding[];
  issues: LiminaCheckIssue[];
  passed: boolean;
}> {
  const findings: ProofFinding[] = [];
  const issues: LiminaCheckIssue[] = [];
  const isPassed = await isRunProofCheckImpl(config, {
    ...options,
    deferSnapshot: true,
    findingSink: findings,
    issues,
    logSuccess: false,
    report: {
      ...options.report,
      defer: true,
    },
  });

  return { findings, issues, passed: isPassed };
}

function requireProofFinding<Code extends ProofSemanticIssueCode>(
  findings: readonly ProofFinding[],
  code: Code,
): ProofFindingForCode<Code> {
  const finding = findings.find((candidate) => candidate.code === code);

  if (!finding) {
    throw new Error(`Expected Proof finding ${code}.`);
  }

  return finding as ProofFindingForCode<Code>;
}

function collectUncoveredSourceIssueFiles(
  issues: readonly LiminaCheckIssue[],
): string[] {
  return issues
    .flatMap((issue) =>
      issue.code === 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE' && issue.filePath
        ? [issue.filePath]
        : [],
    )
    .sort((left, right) => Number(left > right) - Number(left < right));
}

function createPassingFiles(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    'packages/pkg/src/index.ts': 'export const value = 1;\n',
    'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts']),
    'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
    ...overrides,
  };
}

function createMultiEnvironmentFiles(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return createPassingFiles({
    'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
    'packages/pkg/tsconfig.test.json': tsConfig(['src/**/*.ts']),
    'packages/pkg/tsconfig.json': solutionConfig([
      './tsconfig.lib.json',
      './tsconfig.test.json',
    ]),
    ...overrides,
  });
}

function createSharedDeclarationGraphFiles(options: {
  extraFiles: Record<string, string>;
  libInclude: string[];
  testInclude: string[];
}): Record<string, string> {
  return {
    '.limina/tsconfig.typescript.build.json': solutionConfig([
      './tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
      './tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.test.dts.json',
    ]),
    'packages/pkg/src/lib.ts': 'export const lib = 1;\n',
    'packages/pkg/test/index.ts': 'export const test = 1;\n',
    ...options.extraFiles,
    '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json':
      dtsConfig('../../../../../../../packages/pkg/tsconfig.lib.json', {
        extra: {
          liminaOptions: {
            sourceConfig: '../../../../../../../packages/pkg/tsconfig.lib.json',
          },
        },
        outDir: './.tsbuild/lib',
        rootDir: '../../../../../../../packages/pkg',
        tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
      }),
    'packages/pkg/tsconfig.lib.json': tsConfig(options.libInclude),
    '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.test.dts.json':
      dtsConfig('../../../../../../../packages/pkg/tsconfig.test.json', {
        extra: {
          liminaOptions: {
            sourceConfig:
              '../../../../../../../packages/pkg/tsconfig.test.json',
          },
        },
        outDir: './.tsbuild/test',
        rootDir: '../../../../../../../packages/pkg',
        tsBuildInfoFile: './.tsbuild/test.tsbuildinfo',
      }),
    'packages/pkg/tsconfig.test.json': tsConfig(options.testInclude),
    'packages/pkg/tsconfig.json': solutionConfig([
      './tsconfig.lib.json',
      './tsconfig.test.json',
    ]),
    'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
  };
}

function createCheckerGraphCoverageProofGeneratedGraph(
  rootDirectory: string,
): GeneratedTsconfigGraphResult {
  const artifactNamespace = createLiminaArtifactNamespace({
    generation: 0,
    rootDir: rootDirectory,
  });
  const checkerEntryPath = normalizeAbsolutePath(
    path.join(rootDirectory, '.limina/tsconfig.typescript.build.json'),
  );

  return {
    purpose: 'complete',
    artifactPlan: createEmptyFixtureArtifactPlan(artifactNamespace),
    changed: false,
    checkerEntries: new Map([['tsc', checkerEntryPath]]),
    checkers: [
      {
        exclude: [],
        extensions: [],
        include: ['tsconfig.json', '**/tsconfig.json'],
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

type MutableFrameworkProofGraph = Omit<
  GeneratedTsconfigGraphResult,
  'generatedFiles'
> & {
  generatedFiles: Map<string, string>;
};

function cloneFrameworkProofGraph(
  graph: GeneratedTsconfigGraphResult,
): MutableFrameworkProofGraph {
  return {
    ...graph,
    generatedFiles: new Map(graph.generatedFiles),
    governedSources: new Map(
      [...graph.governedSources].map(([checkerName, units]) => [
        checkerName,
        new Map(
          [...units].map(([configPath, unit]) => [
            configPath,
            {
              ...unit,
              buildProjection: { ...unit.buildProjection },
              declarationFileNames: [...unit.declarationFileNames],
              declarationReferences: new Set(unit.declarationReferences),
              frameworkCapabilities: unit.frameworkCapabilities.map(
                (capability) => ({ ...capability }),
              ),
              ownedFileNames: [...unit.ownedFileNames],
            },
          ]),
        ),
      ]),
    ),
    sourceToBuild: new Map(
      [...graph.sourceToBuild].map(([checkerName, modules]) => [
        checkerName,
        new Map(modules),
      ]),
    ),
    sourceToDts: new Map(
      [...graph.sourceToDts].map(([checkerName, sourceToDts]) => [
        checkerName,
        new Map(sourceToDts),
      ]),
    ),
  };
}

function findCheckerCoverageFact(
  findings: readonly ProofFinding[],
  kind:
    | 'build-projection'
    | 'framework-target'
    | 'generated-build-extension'
    | 'primary-owner'
    | 'framework-capability',
) {
  return findings.find(
    (finding) =>
      finding.code === LIMINA_CHECK_ISSUE_CODES.proofCheckerCoverageInvalid &&
      finding.facts.kind === kind,
  );
}

describe('runProofCheck dts config semantics', () => {
  it('checks the generated Vue declaration leaf against its frozen Native inputs', async () => {
    const compilerOptions = {
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      target: 'ES2022',
      types: [],
    };
    await withFixture(
      {
        'packages/native/src/Ignored.vue': '<template><div /></template>',
        'packages/native/src/index.ts':
          'export { value } from "../../vue/src/value.js";',
        'packages/native/tsconfig.json': stringifyConfig({
          compilerOptions,
          include: ['src/**/*'],
        }),
        'packages/vue/src/Widget.vue': '<template><div /></template>',
        'packages/vue/src/value.ts': 'export const value = 1;',
        'packages/vue/tsconfig.json': stringifyConfig({
          compilerOptions,
          include: ['src/**/*.ts', 'src/**/*.vue'],
        }),
      },
      async (fixture) => {
        const config = withRegions(fixture.config, {
          checkers: { auto: {} },
          source: {
            include: [
              'packages/native/src/index.ts',
              'packages/vue/src/**/*.{ts,vue}',
            ],
          },
        });
        const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
        const resolve = createFixturePathResolver(fixture.rootDir);
        const nativeConfig = resolve('packages/native/tsconfig.json');
        const index = resolve('packages/native/src/index.ts');
        const native = graph.governedSources.get('vue-tsc')?.get(nativeConfig);
        expect(native?.semanticAuthority.family).toBe('typescript');
        expect(native?.declarationFileNames).toEqual([index]);
        // Even the original Native glob would widen if Proof enumerated it again.
        await writeText(resolve('packages/native/src/late.ts'), 'export {};');
        const valid = await collectTypedProofFindings(config, {
          generatedGraphProvider: async () => graph,
        });
        expect(valid.findings.map((finding) => finding.facts)).toEqual([]);
        expect(valid.passed).toBe(true);

        const corrupted = cloneFrameworkProofGraph(graph);
        const dtsPath = graph.sourceToDts.get('vue-tsc')!.get(nativeConfig)!;
        const declaration = JSON.parse(
          corrupted.generatedFiles.get(dtsPath)!,
        ) as {
          compilerOptions: { strict: boolean };
          files: string[];
        };
        const extra = resolve('packages/native/src/Ignored.vue');
        declaration.files = [
          toPortableRelativePath(path.dirname(dtsPath), extra),
        ];
        declaration.compilerOptions.strict = false;
        corrupted.generatedFiles.set(dtsPath, stringifyConfig(declaration));

        const invalid = await collectTypedProofFindings(config, {
          generatedGraphProvider: async () => corrupted,
        });
        expect(invalid.passed).toBe(false);
        expect(invalid.findings.map((finding) => finding.facts)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              declarationProjectPath: dtsPath,
              kind: 'declaration-file-set',
              onlyInCompanion: [index],
              onlyInDeclaration: [extra],
            }),
            expect.objectContaining({
              actual: false,
              expected: true,
              kind: 'declaration-option-parity',
              optionName: 'strict',
            }),
          ]),
        );
      },
    );
  });

  it('proves framework ownership, targets, and non-build projections', async () => {
    const sveltePeer = stringifyConfig({
      name: 'svelte-check',
      version: '4.0.0',
    });
    const tscPeer = stringifyConfig({ name: 'tsc', version: '5.9.0' });
    await withFixture(
      {
        'node_modules/svelte-check/package.json': sveltePeer,
        'node_modules/typescript/package.json': tscPeer,
        'packages/app/node_modules/svelte-check/package.json': sveltePeer,
        'packages/app/node_modules/typescript/package.json': tscPeer,
        'packages/app/src/App.svelte':
          '<script lang="ts">export const value = 1;</script>\n',
        'packages/app/src/index.ts': 'export const nativeValue = 1;\n',
        'packages/app/tsconfig.json': tsConfig(
          ['src/**/*.ts', 'src/**/*.svelte'],
          { withLib: false },
        ),
        'tsconfig.json': solutionConfig(['./packages/app/tsconfig.json']),
      },
      async (fixture) => {
        const config = withRegions(fixture.config, {
          checkers: { auto: {} },
          source: { include: ['...', '**/*.svelte'] },
        });
        const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
        const checkerName = 'svelte-check';
        const sourceConfigPath = normalizeAbsolutePath(
          path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
        );
        const runWithGraph = (
          candidate: GeneratedTsconfigGraphResult | MutableFrameworkProofGraph,
        ) =>
          collectTypedProofFindings(config, {
            generatedGraphProvider: async () => candidate,
          });

        const baseline = await runWithGraph(graph);
        expect(baseline.findings.map((finding) => finding.facts)).toEqual([]);
        expect(baseline.passed).toBe(true);

        const missingCapability = cloneFrameworkProofGraph(graph);
        missingCapability.governedSources
          .get(checkerName)!
          .get(sourceConfigPath)!.frameworkCapabilities = [];
        expect(
          findCheckerCoverageFact(
            (await runWithGraph(missingCapability)).findings,
            'framework-capability',
          )?.facts,
        ).toMatchObject({
          family: 'svelte',
          kind: 'framework-capability',
          violation: 'missing',
        });

        const duplicateCapability = cloneFrameworkProofGraph(graph);
        const duplicateUnit = duplicateCapability.governedSources
          .get(checkerName)!
          .get(sourceConfigPath)!;
        duplicateUnit.frameworkCapabilities.push({
          ...duplicateUnit.frameworkCapabilities[0]!,
        });
        expect(
          findCheckerCoverageFact(
            (await runWithGraph(duplicateCapability)).findings,
            'framework-capability',
          )?.facts,
        ).toMatchObject({
          family: 'svelte',
          kind: 'framework-capability',
          violation: 'duplicate',
        });

        const duplicatePrimary = cloneFrameworkProofGraph(graph);
        duplicatePrimary.governedSources.set(
          'tsgo',
          new Map([
            [
              sourceConfigPath,
              {
                ...duplicatePrimary.governedSources
                  .get(checkerName)!
                  .get(sourceConfigPath)!,
                primaryCheckerName: 'tsgo',
              },
            ],
          ]),
        );
        expect(
          findCheckerCoverageFact(
            (await runWithGraph(duplicatePrimary)).findings,
            'primary-owner',
          )?.facts,
        ).toMatchObject({ kind: 'primary-owner' });

        expect(graph.sourceToDts.get(checkerName)?.get(sourceConfigPath)).toBe(
          undefined,
        );
        expect(
          graph.governedSources.get(checkerName)?.get(sourceConfigPath)
            ?.buildProjection.kind,
        ).toBe('framework-checker');

        const dtsConfigPath = normalizeAbsolutePath(
          path.join(fixture.rootDir, '.limina/invalid-svelte.dts.json'),
        );
        const invalidProjection = cloneFrameworkProofGraph(graph);
        invalidProjection.sourceToDts.set(
          checkerName,
          new Map([[sourceConfigPath, dtsConfigPath]]),
        );
        expect(
          findCheckerCoverageFact(
            (await runWithGraph(invalidProjection)).findings,
            'build-projection',
          )?.facts,
        ).toMatchObject({
          kind: 'build-projection',
          violation: 'declaration-provider-mismatch',
        });

        const invalidSolutionKind = cloneFrameworkProofGraph(graph);
        invalidSolutionKind.governedSources
          .get(checkerName)!
          .get(sourceConfigPath)!.buildProjection = {
          dtsConfigPath,
          kind: 'declaration-project',
        };
        expect(
          findCheckerCoverageFact(
            (await runWithGraph(invalidSolutionKind)).findings,
            'build-projection',
          )?.facts,
        ).toMatchObject({
          kind: 'build-projection',
          violation: 'solution-kind-mismatch',
        });

        const missingDependencyRoot = await createTemporaryDirectory(
          'limina-proof-missing-deps-',
        );
        try {
          const missingTarget = cloneFrameworkProofGraph(graph);
          missingTarget.governedSources
            .get(checkerName)!
            .get(sourceConfigPath)!.frameworkCapabilities[0]!.packageRootDir =
            missingDependencyRoot;
          expect(
            findCheckerCoverageFact(
              (await runWithGraph(missingTarget)).findings,
              'framework-target',
            )?.facts,
          ).toMatchObject({
            family: 'svelte',
            kind: 'framework-target',
            violation: 'preflight-failed',
          });
        } finally {
          await rm(missingDependencyRoot, { force: true, recursive: true });
        }
      },
    );
  });

  it('emits a typed checker-coverage finding for a missing generated entry', async () => {
    await withFixture(createPassingFiles(), async (fixture) => {
      const onStats = vi.fn<(stats: LiminaCheckRunTaskStats) => void>();
      const { chunks, progress } = createProgressCapture();
      const generatedGraph = createCheckerGraphCoverageProofGeneratedGraph(
        fixture.rootDir,
      );
      const result = await collectTypedProofFindings(fixture.config, {
        generatedGraphProvider: async () => ({
          ...generatedGraph,
          checkerEntries: new Map(),
        }),
        onStats,
        progress,
      });
      const finding = requireProofFinding(
        result.findings,
        LIMINA_CHECK_ISSUE_CODES.proofCheckerCoverageInvalid,
      );

      expect(result.passed).toBe(false);
      expect(chunks.join('')).toContain('[fail] prepare proof inputs (');
      expect(finding).toMatchObject({
        checkerName: 'tsc',
        code: LIMINA_CHECK_ISSUE_CODES.proofCheckerCoverageInvalid,
        facts: {
          checkerName: 'tsc',
          diagnosticReason:
            'run limina graph prepare before collecting checker graph routes.',
          diagnosticTitle: 'Missing generated checker graph entry',
          kind: 'checker-route',
          projection: 'graph',
        },
        task: 'proof:check',
      });
      expect(onStats.mock.calls[0]?.[0].items).toEqual([
        expect.objectContaining({
          itemKind: 'phase',
          name: 'prepare proof inputs',
          status: 'failed',
        }),
        expect.objectContaining({
          issues: 0,
          itemKind: 'check',
          name: 'project routes and configs',
          status: 'passed',
          unit: 'configs',
        }),
      ]);
    });
  });

  it('rejects removed metadata in a declaration base config interpreted by proof', async () => {
    await withFixture(
      createPassingFiles({
        '.limina/tsconfig.typescript.build.json': solutionConfig([
          './tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json',
        ]),
        '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.dts.json':
          JSON.stringify({
            extends: '../../../../../../../packages/pkg/tsconfig.dts.base.json',
            liminaOptions: {
              sourceConfig: '../../../../../../../packages/pkg/tsconfig.json',
            },
          }),
        'packages/pkg/tsconfig.dts.base.json': JSON.stringify({
          extends: './tsconfig.json',
          limina: 'runtime',
        }),
      }),
      async (fixture) => {
        const { chunks, progress } = createProgressCapture({
          onWrite: (message) => {
            if (message.includes('[fail] project routes and configs')) {
              throw new Error('Cannot write proof progress output.');
            }
          },
          stdout: { isTTY: false },
        });

        await expect(
          isRunProofCheck(fixture.config, {
            deferSnapshot: true,
            generatedGraphProvider: async () =>
              createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
            progress,
            report: { defer: true },
          }),
        ).rejects.toThrow(
          'root-level limina metadata is not part of the Limina 0.2.0 tsconfig contract',
        );
        expect(chunks.join('')).toMatch(
          /\[fail\] project routes and configs \((?:<?\d+ms|\d+(?:\.\d+)?s)\)/u,
        );
      },
    );
  });

  it('rejects duplicate ordinary typecheck ownership for implementation sources', async () => {
    await withFixture(createMultiEnvironmentFiles(), async (fixture) => {
      const result = await collectTypedProofFindings(fixture.config);
      const finding = requireProofFinding(
        result.findings,
        LIMINA_CHECK_ISSUE_CODES.proofDuplicateSourceOwner,
      );

      expect(result.passed).toBe(false);
      expect(finding).toMatchObject({
        code: LIMINA_CHECK_ISSUE_CODES.proofDuplicateSourceOwner,
        facts: {
          checkerNames: ['tsc'],
          kind: 'multiple-typecheck-owners',
          ownerProjectPaths: [
            fixture.path('packages/pkg/tsconfig.lib.json'),
            fixture.path('packages/pkg/tsconfig.test.json'),
          ],
          sourcePath: fixture.path('packages/pkg/src/index.ts'),
        },
        packageManifestPath: fixture.path('packages/pkg/package.json'),
        packageName: '@fixture/pkg',
        task: 'proof:check',
      });
    });
  });

  it('reports duplicate checker graph coverage for implementation sources with its own issue code', async () => {
    await withFixture(
      {
        '.limina/tsconfig.typescript.build.json': solutionConfig([
          './tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.alpha.dts.json',
          './tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.beta.dts.json',
        ]),
        'packages/pkg/src/shared.ts': 'export const value = 1;\n',
        '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.alpha.dts.json':
          dtsConfig('../../../../../../../packages/pkg/tsconfig.alpha.json', {
            extra: {
              liminaOptions: {
                sourceConfig:
                  '../../../../../../../packages/pkg/tsconfig.alpha.json',
              },
            },
            outDir: './.tsbuild/alpha',
            rootDir: '../../../../../../../packages/pkg',
            tsBuildInfoFile: './.tsbuild/alpha.tsbuildinfo',
          }),
        'packages/pkg/tsconfig.alpha.json': tsConfig(['src/shared.ts']),
        '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.beta.dts.json':
          dtsConfig('../../../../../../../packages/pkg/tsconfig.beta.json', {
            extra: {
              liminaOptions: {
                sourceConfig:
                  '../../../../../../../packages/pkg/tsconfig.beta.json',
              },
            },
            outDir: './.tsbuild/beta',
            rootDir: '../../../../../../../packages/pkg',
            tsBuildInfoFile: './.tsbuild/beta.tsbuildinfo',
          }),
        'packages/pkg/tsconfig.beta.json': tsConfig(['src/shared.ts']),
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.alpha.json',
          './tsconfig.beta.json',
        ]),
        'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
      },
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config, {
          deferSnapshot: true,
          generatedGraphProvider: async () =>
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
        });
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofDuplicateGraphCoverage,
        );

        expect(result.passed).toBe(false);
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofDuplicateGraphCoverage,
          facts: {
            checkerNames: ['tsc'],
            checkerPreset: 'tsc',
            declarationProjectPaths: [
              fixture.path(
                '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.alpha.dts.json',
              ),
              fixture.path(
                '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.beta.dts.json',
              ),
            ],
            graphEntryPaths: [
              fixture.path('.limina/tsconfig.typescript.build.json'),
            ],
            kind: 'multiple-declaration-projects',
            sourcePath: fixture.path('packages/pkg/src/shared.ts'),
          },
          task: 'proof:check',
        });

        expect(result.issues).toContainEqual(
          expect.objectContaining({
            code: 'LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE',
            filePath: 'packages/pkg/src/shared.ts',
            task: 'proof:check',
            title: 'Duplicate checker graph coverage',
          }),
        );
        expect(result.issues).not.toContainEqual(
          expect.objectContaining({
            code: 'LIMINA_PROOF_DUPLICATE_SOURCE_OWNER',
            title: 'Duplicate checker graph coverage',
          }),
        );
      },
    );
  });

  it.each<{
    checkDuplicateCode: boolean;
    extraFiles: Record<string, string>;
    libInclude: string[];
    name: string;
    sharedPaths: string[];
    testInclude: string[];
  }>([
    {
      checkDuplicateCode: true,
      extraFiles: {
        'packages/pkg/src/shared.d.cts':
          'declare const sharedCommonJsDeclaration: string;\n',
        'packages/pkg/src/shared.d.mts':
          'declare const sharedModuleDeclaration: string;\n',
        'packages/pkg/src/shared.d.ts':
          'declare const sharedGlobalDeclaration: string;\n',
      },
      libInclude: [
        'src/lib.ts',
        'src/shared.d.cts',
        'src/shared.d.mts',
        'src/shared.d.ts',
      ],
      name: 'allows shared declaration input files across generated checker graph dts configs',
      sharedPaths: [
        'packages/pkg/src/shared.d.cts',
        'packages/pkg/src/shared.d.mts',
        'packages/pkg/src/shared.d.ts',
      ],
      testInclude: [
        'test/index.ts',
        'src/shared.d.cts',
        'src/shared.d.mts',
        'src/shared.d.ts',
      ],
    },
    {
      checkDuplicateCode: false,
      extraFiles: {
        'packages/pkg/__typings__/index.d.ts':
          'export interface SharedIndexTyping { value: string; }\n',
        'packages/pkg/__typings__/local.d.ts':
          'export interface SharedLocalTyping { value: string; }\n',
        'packages/pkg/__typings__/typed.d.ts':
          'export interface SharedTypedTyping { value: string; }\n',
      },
      libInclude: [
        '__typings__/index.d.ts',
        '__typings__/local.d.ts',
        '__typings__/typed.d.ts',
        'src/lib.ts',
      ],
      name: 'allows pnpm-like shared typings across generated checker graph dts configs',
      sharedPaths: [
        'packages/pkg/__typings__/index.d.ts',
        'packages/pkg/__typings__/local.d.ts',
        'packages/pkg/__typings__/typed.d.ts',
      ],
      testInclude: [
        '__typings__/index.d.ts',
        '__typings__/local.d.ts',
        '__typings__/typed.d.ts',
        'test/index.ts',
      ],
    },
  ])(
    '$name',
    async ({
      checkDuplicateCode,
      extraFiles,
      libInclude,
      sharedPaths,
      testInclude,
    }) => {
      await withFixture(
        createSharedDeclarationGraphFiles({
          extraFiles,
          libInclude,
          testInclude,
        }),
        async (fixture) => {
          const issues: LiminaCheckIssue[] = [];
          await expect(
            isRunProofCheck(fixture.config, {
              deferSnapshot: true,
              generatedGraphProvider: async () =>
                createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
              issues,
              report: { defer: true },
            }),
          ).resolves.toBe(true);

          if (checkDuplicateCode) {
            expect(issues).not.toContainEqual(
              expect.objectContaining({
                code: 'LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE',
              }),
            );
          }
          for (const filePath of sharedPaths) {
            expect(issues).not.toContainEqual(
              expect.objectContaining({
                filePath,
                title: 'Duplicate checker graph coverage',
              }),
            );
          }
        },
      );
    },
  );

  it.each<{
    expected: boolean;
    files: () => Record<string, string>;
    name: string;
    regions?: (
      config: ResolvedLiminaConfig,
    ) => Partial<NonNullable<ResolvedLiminaConfig['regions']>>;
  }>([
    {
      expected: false,
      files: () => createMultiEnvironmentFiles(),
      name: 'rejects missing typecheck declaration companions',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.dts.json': dtsConfig(undefined, {
            compilerOptions: LIB_COMPILER_OPTIONS,
            include: ['src/**/*.ts'],
            rootDir: 'src',
          }),
        }),
      name: 'ignores inert dts leaves that do not transitively extend their companion',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.dts.base.json': JSON.stringify({
            extends: './tsconfig.json',
          }),
          'packages/pkg/tsconfig.dts.json': dtsConfig(
            './tsconfig.dts.base.json',
            {
              rootDir: 'src',
              tsBuildInfoFile: './.tsbuild/build.tsbuildinfo',
            },
          ),
        }),
      name: 'ignores inert declaration helper configs outside managed entries',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tsconfig.extra.build.json': solutionConfig([
            './packages/pkg/tsconfig.json',
          ]),
        }),
      name: 'ignores inert build graph references to ordinary configs',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tsconfig.build.json': solutionConfig(
            ['./packages/pkg/tsconfig.lib.dts.json'],
            {
              compilerOptions: { strict: true },
              include: ['packages/pkg/src/**/*.ts'],
            },
          ),
        }),
      name: 'ignores inert build graph aggregators with source inputs or compilerOptions',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            omitDeclaration: true,
            rootDir: 'src',
          }),
        }),
      name: 'ignores inert dts leaves without declaration emit semantics',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig(
            './tsconfig.lib.json',
            { rootDir: 'src' },
          ),
          'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts']),
          'packages/pkg/tsconfig.test.json': tsConfig(['src/**/*.ts']),
        }),
      name: 'ignores inert multi-environment directories outside managed entries',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            compilerOptions: {
              lib: ['ES2020'],
              moduleResolution: 'node10',
              strict: false,
              types: ['node'],
            },
            omitDeclaration: true,
          }),
        }),
      name: 'ignores inert dts compiler option drift from the local typecheck config',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            compilerOptions: {
              declarationMap: false,
              incremental: true,
              sourceMap: false,
            },
            rootDir: 'src',
          }),
        }),
      name: 'ignores inert declaration-only compiler option extensions',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/src/extra.ts': 'export const extra = 2;\n',
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            include: ['src/index.ts'],
            omitDeclaration: true,
          }),
        }),
      name: 'ignores inert dts and local file set drift',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            compilerOptions: {
              baseUrl: '.',
              paths: { '#internal/*': ['./src/*'] },
            },
          }),
        }),
      name: 'ignores inert paths and baseUrl drift because module resolution is checked by graph validation',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.alt.dts.json': dtsConfig('./tsconfig.json', {
            rootDir: 'src',
            tsBuildInfoFile: './.tsbuild/alt.tsbuildinfo',
          }),
          'tsconfig.alt.build.json': solutionConfig([
            './packages/pkg/tsconfig.alt.dts.json',
          ]),
        }),
      name: 'ignores inert duplicate same-family checker build owners',
      regions: () => ({
        checkers: {
          tsc: { include: ['tsconfig.json'] },
          tsgo: { include: ['tsconfig.alt.json'] },
        },
      }),
    },
    {
      expected: true,
      files: () => createPassingFiles(),
      name: 'reports missing configured checker entry configs',
      regions: (config) => ({
        checkers: {
          ...(typeof config.regions?.checkers === 'object' &&
            config.regions.checkers),
          'vue-tsc': {
            include: ['packages/pkg/tsconfig.missing.json'],
          },
        },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
        }),
      name: 'normalizes source exclude directory shorthands after default token expansion',
      regions: () => ({
        source: {
          exclude: ['...', 'fixtures'],
          include: [
            'packages/pkg/src/**/*.ts',
            'packages/pkg/fixtures/**/*.ts',
          ],
        },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tools/eslint.config.mjs': 'export default [];\n',
          'tools/tsconfig.json': tsConfig(['eslint.config.mjs'], {
            compilerOptions: { allowJs: true },
            withLib: false,
          }),
        }),
      name: 'accepts JavaScript files included by the checker parsed project',
      regions: () => ({
        source: {
          include: ['packages/pkg/src/**/*.ts', 'tools/eslint.config.mjs'],
        },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tools/eslint.config.mjs': 'export default [];\n',
        }),
      name: 'does not govern MJS files by default',
    },
    {
      expected: false,
      files: () =>
        createPassingFiles({
          'docs/page.md': '# page\n',
        }),
      name: 'uses explicit source include as the complete source boundary',
      regions: () => ({
        source: { include: ['docs/*.md'] },
      }),
    },
    {
      expected: false,
      files: () =>
        createPassingFiles({
          'tools/covered.ts': 'export const value = 1;\n',
          'tools/tsconfig.json': tsConfig(['covered.ts'], { withLib: false }),
          'tools/uncovered.vue':
            '<script setup lang="ts">const value = 2;</script>\n',
        }),
      name: 'automatically includes Vue files in the default source boundary when a Vue semantic checker is active',
      regions: () => ({
        checkers: {
          tsc: packageTscChecker,
          'vue-tsc': { include: ['tools/tsconfig.json'] },
        },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          ...svelteCheckerPeerFiles,
          'tools/anchor.ts': 'export {};\n',
          'tools/covered.svelte': '<script>const value = 1;</script>\n',
          'tools/tsconfig.json': tsConfig(['anchor.ts', 'covered.svelte'], {
            withLib: false,
          }),
        }),
      name: 'accepts Svelte source files when source include expands defaults and Svelte glob',
      regions: () => ({
        checkers: {
          tsc: packageTscChecker,
          'svelte-check': { include: ['tools/tsconfig.json'] },
        },
        source: { include: ['...', '**/*.svelte'] },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'package.json': JSON.stringify({ name: 'fixture' }),
        }),
      name: 'does not require coverage for excluded config json files',
      regions: () => ({
        source: {
          exclude: ['package.json'],
          include: ['packages/pkg/src/**/*.ts', 'package.json'],
        },
      }),
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tsconfig.json': solutionConfig([]),
        }),
      name: 'does not require a shared typecheck root config',
    },
    {
      expected: true,
      files: () => createPassingFiles(),
      name: 'accepts solution-style default tsconfig references',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json'], {
            compilerOptions: { strict: true },
          }),
        }),
      name: 'accepts semantic solutions with non-source-owning compiler options',
    },
    {
      expected: false,
      files: () =>
        createPassingFiles({
          'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json'], {
            liminaOptions: {
              implicitRefs: [
                {
                  path: './packages/pkg/tsconfig.json',
                  reason: 'Aggregators do not own source files.',
                },
              ],
            },
          }),
        }),
      name: 'rejects implicitRefs on solution-style tsconfig aggregators',
    },
    {
      expected: true,
      files: () =>
        createPassingFiles({
          'tsconfig.custom.build.json': solutionConfig([
            './packages/pkg/tsconfig.lib.dts.json',
          ]),
          'tsconfig.build.json': solutionConfig([]),
        }),
      name: 'ignores inert shared graph root build configs',
      regions: () => ({
        checkers: {
          tsc: { include: ['packages/pkg/tsconfig.json'] },
        },
      }),
    },
    {
      expected: true,
      files: () => createPassingFiles(),
      name: 'accepts a direct graph-capable checker entry',
      regions: () => ({
        checkers: {
          tsc: { include: ['packages/pkg/tsconfig.json'] },
        },
      }),
    },
  ])('$name', async ({ expected, files, regions }) => {
    await withFixture(files(), async (fixture) => {
      const config = regions
        ? withRegions(fixture.config, regions(fixture.config))
        : fixture.config;
      await expect(isRunProofCheck(config)).resolves.toBe(expected);
    });
  });

  it.each([
    {
      errorMessage: 'Source project crosses its nearest package.json scope:',
      files: () =>
        createPassingFiles({
          'base.json': JSON.stringify({}),
          'tsconfig.json': JSON.stringify({
            extends: './base.json',
            compilerOptions: { noEmit: true },
            files: ['packages/pkg/src/index.ts'],
            include: ['packages/pkg/src/**/*.ts'],
            references: [{ path: './packages/pkg/tsconfig.json' }],
          }),
        }),
      name: 'rejects default source tsconfig files that still declare project references',
    },
    {
      errorMessage: 'Source typecheck config declares project references',
      files: () => ({
        'packages/dep/src/index.ts': 'export const depValue = 1;\n',
        'packages/dep/tsconfig.json': tsConfig(['src/**/*.ts']),
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts'], {
          extra: { references: [{ path: '../dep/tsconfig.json' }] },
        }),
        'packages/pkg/tsconfig.test.json': tsConfig(['test/**/*.ts']),
        'tsconfig.json': solutionConfig([
          './packages/dep/tsconfig.json',
          './packages/pkg/tsconfig.json',
        ]),
      }),
      name: 'rejects project references in source typecheck leaf configs',
    },
    {
      errorMessage: 'Source typecheck config declares project references',
      files: () =>
        createPassingFiles({
          'root.ts': 'export const rootValue = 1;\n',
          'tsconfig.json': tsConfig(['root.ts'], {
            extra: { references: [] },
          }),
        }),
      name: 'rejects default typecheck tsconfig files with empty references',
    },
  ])('$name', async ({ errorMessage, files }) => {
    await withFixture(files(), async (fixture) => {
      await expect(isRunProofCheck(fixture.config)).rejects.toThrow(
        errorMessage,
      );
    });
  });

  it.each([
    {
      filePath: 'tsconfig.json',
      files: () => {
        const files = createPassingFiles();
        delete files['packages/pkg/tsconfig.json'];
        return files;
      },
      name: 'reports missing local typecheck config files',
      title: 'Invalid solution membership target packages/pkg/tsconfig.json',
    },
    {
      filePath: 'packages/pkg/tsconfig.json',
      files: () =>
        createPassingFiles({
          'packages/pkg/tsconfig.json': solutionConfig([
            './tsconfig.lib.dts.json',
          ]),
        }),
      name: 'rejects declaration configs referenced from default typecheck aggregators',
      title:
        'Invalid solution membership target packages/pkg/tsconfig.lib.dts.json',
    },
  ])('$name', async ({ filePath, files, title }) => {
    await withFixture(files(), async (fixture) => {
      await expect(isRunProofCheck(fixture.config)).rejects.toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
            filePath,
            title,
          }),
        ]),
      });
    });
  });

  it.each([{ types: undefined }, { types: ['*'] }])(
    'accepts the generated projection of automatic type directives for $types',
    async ({ types }) => {
      await withFixture(
        createPassingFiles({
          'packages/pkg/tsconfig.json': stringifyConfig({
            compilerOptions: {
              lib: ['ES2023'],
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              types,
              typeRoots: ['./node_modules/@types'],
            },
            files: ['src/index.ts'],
          }),
          'packages/pkg/node_modules/@types/example/index.d.ts':
            'declare const ambientValue: 7;',
        }),
        async (fixture) => {
          await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
        },
      );
    },
  );

  it.each(['/repo', 'C:/repo'])(
    'compares source-anchored types without changing named types at %s',
    async (rootDirectory) => {
      await withFixture(createPassingFiles(), async (fixture) => {
        await withPreflight(fixture.config, async (preflight) => {
          const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
          for (const [declarationType, expectedFindings] of [
            [`${rootDirectory}/env.d.ts`, 0],
            [`${rootDirectory}/different.d.ts`, 1],
          ] as const) {
            const findings: ProofFinding[] = [];
            addDtsConfigSemanticFindings({
              config: fixture.config,
              dtsConfig: {
                fileNames: [],
                options: { types: [declarationType, 'node', '.hidden'] },
              },
              dtsConfigPath: `${rootDirectory}/generated/tsconfig.dts.json`,
              findings,
              localConfig: {
                fileNames: [],
                options: { types: ['./env.d.ts', 'node', '.hidden'] },
              },
              localConfigPath: `${rootDirectory}/tsconfig.json`,
              workspaceLookup,
            });
            expect(findings).toHaveLength(expectedFindings);
            if (expectedFindings > 0) {
              expect(findings[0]?.facts).toMatchObject({
                kind: 'declaration-option-parity',
                optionName: 'types',
              });
            }
          }
        });
      });
    },
  );

  it('reports changed declaration types even when a prior projection exists for the same configs', async () => {
    await withFixture(createPassingFiles(), async (fixture) => {
      await withPreflight(fixture.config, async (preflight) => {
        const graph = await preflight.ensureGeneratedGraph();
        const receipt = graph.typeInputProjections!.find((entry) =>
          entry.generatedConfig.endsWith('.dts.json'),
        )!;
        const findings: ProofFinding[] = [];
        addDtsConfigSemanticFindings({
          config: fixture.config,
          localConfigPath: receipt.sourceConfig,
          localConfig: { fileNames: [], options: receipt.sourceOptions },
          dtsConfigPath: receipt.generatedConfig,
          dtsConfig: {
            fileNames: [],
            options: {
              ...receipt.generatedOptions,
              types: ['new-ambient-package'],
            },
          },
          typeInputProjection: receipt,
          findings,
          workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
        });
        expect(findings.map((finding) => finding.facts)).toContainEqual(
          expect.objectContaining({
            kind: 'declaration-option-parity',
            optionName: 'types',
            actual: ['new-ambient-package'],
          }),
        );
      });
    });
  });

  it.each([undefined, false, true])(
    'preserves effective TS extension import permission in proof when the source allowance is %s',
    async (allowImportingTsExtensions) => {
      await withFixture(
        createPassingFiles({
          'packages/pkg/tsconfig.json': tsConfig(['src/**/*.ts'], {
            compilerOptions: {
              allowImportingTsExtensions,
              noEmit: true,
              rewriteRelativeImportExtensions: true,
            },
          }),
          'packages/pkg/tsconfig.lib.dts.json': dtsConfig('./tsconfig.json', {
            compilerOptions: { rewriteRelativeImportExtensions: false },
            rootDir: 'src',
          }),
        }),
        async (fixture) => {
          await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
        },
      );
    },
  );

  it.each([
    ['lost', true, undefined],
    ['added', false, true],
  ] as const)(
    'reports effective TS extension import permission %s between companions',
    async (_, sourceRewrite, declarationAllow) => {
      await withFixture(createPassingFiles(), async (fixture) => {
        const fixturePath = createFixturePathResolver(fixture.rootDir);
        await withPreflight(fixture.config, async (preflight) => {
          const findings: ProofFinding[] = [];
          addDtsConfigSemanticFindings({
            config: fixture.config,
            dtsConfig: {
              fileNames: [],
              options: {
                rewriteRelativeImportExtensions: false,
                ...(declarationAllow !== undefined && {
                  allowImportingTsExtensions: declarationAllow,
                }),
              },
            },
            dtsConfigPath: fixturePath('packages/pkg/tsconfig.dts.json'),
            findings,
            localConfig: {
              fileNames: [],
              options: { rewriteRelativeImportExtensions: sourceRewrite },
            },
            localConfigPath: fixturePath('packages/pkg/tsconfig.json'),
            workspaceLookup: await preflight.ensureWorkspaceLookupIndex(),
          });
          expect(findings).toHaveLength(1);
          expect(findings[0]?.facts).toMatchObject({
            kind: 'declaration-option-parity',
            optionName: 'allowImportingTsExtensions',
            expected: sourceRewrite,
            actual: declarationAllow === true,
          });
        });
      });
    },
  );

  it('warns without failing when a single-environment directory wraps a named config in tsconfig.json', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'packages/pkg/tsconfig.lib.json': tsConfig(['src/**/*.ts'], {
          withLib: false,
        }),
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
        );

        expect(result.passed).toBe(true);
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
          facts: {
            defaultConfigPath: fixture.path('packages/pkg/tsconfig.json'),
            directoryPath: fixture.path('packages/pkg'),
            environmentConfigPaths: [
              fixture.path('packages/pkg/tsconfig.lib.json'),
            ],
            kind: 'environment-layout',
            violation: 'single-environment-uses-named-config',
          },
          severity: 'warning',
          task: 'proof:check',
        });
      },
    );
  });

  it('rejects a single named local config when default tsconfig.json does not reference it', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/src/extra.ts': 'export const extra = 2;\n',
        'packages/pkg/tsconfig.json': tsConfig(['src/index.ts'], {
          withLib: false,
        }),
        'packages/pkg/tsconfig.extra.json': tsConfig(['src/extra.ts'], {
          withLib: false,
        }),
        'tsconfig.json': solutionConfig([
          './packages/pkg/tsconfig.json',
          './packages/pkg/tsconfig.extra.json',
        ]),
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
        );

        expect(result.passed).toBe(false);
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
          facts: {
            defaultConfigPath: fixture.path('packages/pkg/tsconfig.json'),
            directoryPath: fixture.path('packages/pkg'),
            environmentConfigPaths: [
              fixture.path('packages/pkg/tsconfig.extra.json'),
            ],
            kind: 'environment-layout',
            violation: 'multiple-environments-not-aggregated',
          },
          task: 'proof:check',
        });
        expect(finding.severity).toBeUndefined();
      },
    );
  });

  it('allows a single named local config alongside a multi-project solution tsconfig.json', async () => {
    await withFixture(
      createPassingFiles({
        'scripts/build.ts': 'export const built = true;\n',
        'tsconfig.json': solutionConfig([
          './tsconfig.root.json',
          './packages/pkg/tsconfig.json',
        ]),
        'tsconfig.root.json': tsConfig(['scripts/**/*.ts'], {
          withLib: false,
        }),
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        const layoutFindings = result.findings.filter(
          (finding) =>
            finding.code ===
            LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
        );

        expect(layoutFindings).toEqual([]);
        expect(result.passed).toBe(true);
      },
    );
  });

  it('rejects incompatible declared constraints across nested solutions', async () => {
    await withFixture(
      {
        'packages/pkg/src/index.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.test.dts.json': dtsConfig(
          './tsconfig.test.json',
          { tsBuildInfoFile: './.tsbuild/test.tsbuildinfo' },
        ),
        'packages/pkg/tsconfig.test.json': tsConfig(['src/**/*.ts'], {
          withLib: false,
        }),
        'packages/pkg/tsconfig.sfc.json': JSON.stringify({
          extends: './tsconfig.test.json',
        }),
        'packages/pkg/tsconfig.sfc.dts.json': dtsConfig('./tsconfig.sfc.json', {
          tsBuildInfoFile: './.tsbuild/vue.tsbuildinfo',
        }),
        'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.test.json']),
        'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
        'tsconfig.build.json': solutionConfig([
          './packages/pkg/tsconfig.test.dts.json',
        ]),
      },
      async (fixture) => {
        const config = withRegions(fixture.config, {
          checkers: {
            tsc: { include: ['tsconfig.json'] },
            'vue-tsc': { include: ['packages/pkg/tsconfig.json'] },
          },
        });
        await expect(
          prepareAndMaterializeGeneratedTsconfigGraph(config),
        ).rejects.toThrow(
          /Checker ownership conflict[\s\S]*checker: tsc[\s\S]*checker: vue-tsc/u,
        );
      },
    );
  });

  it('reports source files outside checker entries and allowlist coverage', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/fixtures/uncovered.ts': 'export const uncovered = 1;\n',
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile,
        );

        expect(result.passed).toBe(false);
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofUncoveredSourceFile,
          facts: {
            candidateCheckerNames: ['tsc'],
            candidateProjectPaths: expect.any(Array),
            configuredSourceExcludes: [],
            configuredSourceIncludes: ['...'],
            coverage: [],
            kind: 'no-checker-or-allowlist-coverage',
            sourcePath: fixture.path('packages/pkg/fixtures/uncovered.ts'),
          },
          filePath: fixture.path('packages/pkg/fixtures/uncovered.ts'),
          hint: expect.any(String),
          packageName: '@fixture/pkg',
          task: 'proof:check',
        });

        await expect(isRunProofCheck(fixture.config)).resolves.toBe(false);

        const snapshot = await readCheckIssueSnapshot(fixture.rootDir);

        expect(snapshot?.issues).toContainEqual(
          expect.objectContaining({
            code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
            filePath: 'packages/pkg/fixtures/uncovered.ts',
            fix: finding.hint,
            locations: [
              {
                filePath: 'packages/pkg/fixtures/uncovered.ts',
                label: 'uncovered source',
              },
            ],
            reason: finding.reason,
            scope: 'packages/pkg/fixtures',
            task: 'proof:check',
            title: 'Source file is not covered by typecheck proof',
          }),
        );
      },
    );
  });

  it('reports fixed default source extensions outside checker coverage', async () => {
    await withFixtureErrorSpy(
      createPassingFiles({
        'packages/pkg/fixtures/config.mjs': 'export default {};\n',
        'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
        'packages/pkg/fixtures/ignored.cjs': 'exports.value = 1;\n',
        'packages/pkg/fixtures/ignored.js': 'export const value = 1;\n',
        'packages/pkg/fixtures/ignored.jsx': 'export const value = <div />;\n',
        'packages/pkg/fixtures/ignored.svelte':
          '<script>const value = 1;</script>\n',
        'packages/pkg/fixtures/ignored.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/pkg/fixtures/uncovered.cts': 'export const value = 1;\n',
        'packages/pkg/fixtures/uncovered.d.cts':
          'export declare const value: number;\n',
        'packages/pkg/fixtures/uncovered.d.mts':
          'export declare const value: number;\n',
        'packages/pkg/fixtures/uncovered.d.ts':
          'export declare const value: number;\n',
        'packages/pkg/fixtures/uncovered.mts': 'export const value = 1;\n',
        'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/fixtures/uncovered.tsx':
          'export const value = <div />;\n',
      }),
      async (fixture) => {
        await expect(isRunProofCheck(fixture.config)).resolves.toBe(false);
        const snapshot = await readCheckIssueSnapshot(fixture.rootDir);
        const issueFiles = snapshot?.issues.map((issue) => issue.filePath);

        expect(issueFiles).toEqual(
          expect.arrayContaining([
            'packages/pkg/fixtures/uncovered.cts',
            'packages/pkg/fixtures/uncovered.d.cts',
            'packages/pkg/fixtures/uncovered.d.mts',
            'packages/pkg/fixtures/uncovered.d.ts',
            'packages/pkg/fixtures/uncovered.mts',
            'packages/pkg/fixtures/uncovered.ts',
            'packages/pkg/fixtures/uncovered.tsx',
          ]),
        );
        for (const ignored of [
          'packages/pkg/fixtures/config.mjs',
          'packages/pkg/fixtures/data.json',
          'packages/pkg/fixtures/ignored.cjs',
          'packages/pkg/fixtures/ignored.js',
          'packages/pkg/fixtures/ignored.jsx',
          'packages/pkg/fixtures/ignored.svelte',
          'packages/pkg/fixtures/ignored.vue',
        ]) {
          expect(issueFiles).not.toContain(ignored);
        }
      },
    );
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('reports Vue and Svelte files outside an explicit Astro owner observation set', async () => {
    await withFixture(
      {
        'packages/app/src/component.svelte': '<h1>Svelte</h1>\n',
        'packages/app/src/component.vue': '<template><h1>Vue</h1></template>\n',
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/src/page.astro': '<h1>Astro</h1>\n',
        'packages/app/package.json': JSON.stringify({
          devDependencies: {
            ...readAstroTestToolchain(requireFromTest).dependencies,
          },
          name: '@fixture/app',
          private: true,
        }),
        'packages/app/tsconfig.json': JSON.stringify({
          include: ['src/**/*'],
        }),
      },
      async (fixture) => {
        for (const [installedName, packageName] of [
          ['astro', 'astro'],
          ['@astrojs/check', '@astrojs/check'],
        ] as const) {
          const targetPath = path.join(
            fixture.rootDir,
            'packages/app/node_modules',
            packageName,
          );
          await mkdir(path.dirname(targetPath), { recursive: true });
          await symlink(
            resolveInstalledPackageRoot(installedName, packageName),
            targetPath,
            'junction',
          );
        }
        const config = withRegions(fixture.config, {
          checkers: {
            astro: { include: ['packages/app/tsconfig.json'] },
          },
          source: { include: ['packages/app/src/**/*'] },
        });
        const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
        expect(
          [...(graph.governedSources.get('astro')?.values() ?? [])].flatMap(
            (source) =>
              source.ownedFileNames.map((filePath) => path.basename(filePath)),
          ),
        ).toEqual(['index.ts', 'page.astro']);
        const result = await collectProofIssues(config);
        const uncoveredFiles = collectUncoveredSourceIssueFiles(result.issues);

        expect(result.passed).toBe(false);
        expect(uncoveredFiles).toEqual([
          'packages/app/src/component.svelte',
          'packages/app/src/component.vue',
        ]);
        expect(uncoveredFiles).not.toContain('packages/app/src/index.ts');
        expect(uncoveredFiles).not.toContain('packages/app/src/page.astro');
      },
    );
  });

  it('accepts an Astro-owned tsconfig with only TypeScript sources in framework capability coverage', async () => {
    await withFixture(
      {
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/package.json': JSON.stringify({
          devDependencies: {
            ...readAstroTestToolchain(requireFromTest).dependencies,
          },
          name: '@fixture/app',
          private: true,
        }),
        'packages/app/tsconfig.json': JSON.stringify({
          extends: 'astro/tsconfigs/strict',
          include: ['src/**/*'],
        }),
      },
      async (fixture) => {
        for (const [installedName, packageName] of [
          ['astro', 'astro'],
          ['@astrojs/check', '@astrojs/check'],
        ] as const) {
          const targetPath = path.join(
            fixture.rootDir,
            'packages/app/node_modules',
            packageName,
          );
          await mkdir(path.dirname(targetPath), { recursive: true });
          await symlink(
            resolveInstalledPackageRoot(installedName, packageName),
            targetPath,
            'junction',
          );
        }
        const result = await collectTypedProofFindings(fixture.config);

        expect(result.passed).toBe(true);
        expect(result.findings).toEqual([]);
      },
    );
  });

  it('matches each explicit dot segment independently and keeps negative filters effective', async () => {
    await withFixture(
      createPassingFiles({
        '.tools/task.ts': 'export {};',
        '.tools/.cache/inner.ts': 'export {};',
        '.other.tools/skip.ts': 'export {};',
        'src/.helper.ts': 'export {};',
        'src/.tools/skip.ts': 'export {};',
      }),
      async (fixture) => {
        const check = async (include: string[]) =>
          collectUncoveredSourceIssueFiles(
            (
              await collectProofIssues(
                withRegions(fixture.config, { source: { include } }),
              )
            ).issues,
          );
        expect((await collectProofIssues(fixture.config)).passed).toBe(true);
        expect(await check(['**/*.ts'])).toEqual([]);
        expect(await check(['...', '*.tools/**/*.ts', 'src/.*.ts'])).toEqual([
          '.tools/task.ts',
          'src/.helper.ts',
        ]);
        expect(
          await check([
            '...',
            '**/.tools/**/*.ts',
            '.tools/.cache/*.ts',
            '!**/skip.ts',
          ]),
        ).toEqual(['.tools/.cache/inner.ts', '.tools/task.ts']);
      },
    );
  });

  it('accepts covered hidden roots by default and keeps strict and negative boundaries', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.json': tsConfig([
          'src/**/*.ts',
          '.vitepress/theme/**/*.ts',
          '.astro/types.d.ts',
        ]),
        'packages/pkg/.vitepress/theme/main.ts': 'export {};',
        'packages/pkg/.astro/types.d.ts': 'export {};',
        'packages/pkg/src/widget.svelte/index.ts': 'export {};',
        'packages/pkg/src/component.astro/helper.ts': 'export {};',
      }),
      async (fixture) => {
        const result = await collectProofIssues(fixture.config);
        expect(result.issues).toEqual([]);
        expect(result.passed).toBe(true);
        for (const source of [
          { include: ['**/*.ts'] },
          { include: ['...', '!**/main.ts'] },
          { exclude: ['...', '**/main.ts'] },
        ]) {
          const strict = await collectProofIssues(
            withRegions(fixture.config, { source }),
          );
          expect(strict.issues.map((issue) => issue.code)).toContain(
            'LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH',
          );
        }
      },
    );
  });

  it('keeps fixed discovery ignores outside on-demand hidden coverage', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.json': tsConfig([
          'src/**/*.ts',
          '.git/private.ts',
          '.limina/internal.ts',
        ]),
        'packages/pkg/.git/private.ts': 'export {};',
        'packages/pkg/.limina/internal.ts': 'export {};',
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofSourceBoundaryMismatch,
        );
        expect(
          finding.facts.sources.map((source) => source.sourcePath),
        ).toEqual([
          fixture.path('packages/pkg/.git/private.ts'),
          fixture.path('packages/pkg/.limina/internal.ts'),
        ]);
      },
    );
  });

  it('checks duplicate ownership of covered hidden implementations', async () => {
    await withFixture(
      createSharedDeclarationGraphFiles({
        extraFiles: { 'packages/pkg/.tools/shared.ts': 'export {};' },
        libInclude: ['src/lib.ts', '.tools/shared.ts'],
        testInclude: ['test/index.ts', '.tools/shared.ts'],
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config, {
          deferSnapshot: true,
          generatedGraphProvider: async () =>
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
        });
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            code: 'LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE',
            filePath: 'packages/pkg/.tools/shared.ts',
          }),
        );
      },
    );
  });

  it('starts defaults at activated dot package roots and keeps explicit globs relative to config', async () => {
    await withFixture(
      {
        '.tools/package.json': stringifyConfig({
          name: 'tools',
          private: true,
        }),
        '.tools/tsconfig.json': tsConfig(['src/**/*.ts']),
        '.tools/src/index.ts': 'export {};',
        '.tools/.cache/other.ts': 'export {};',
      },
      async (fixture) => {
        const context = await collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            {
              directory: fixture.path('.tools'),
              name: 'tools',
              manifest: { name: 'tools' },
            },
          ],
        });
        expect(context.sourceConfigPaths).toEqual([
          fixture.path('.tools/tsconfig.json'),
        ]);
        const selected = async (include: string[]) => [
          ...(await collectExpectedSourceFiles(
            withRegions(fixture.config, { source: { include } }),
            undefined,
            context,
          )),
        ];
        expect(await selected(['...'])).toEqual([
          fixture.path('.tools/src/index.ts'),
        ]);
        expect(await selected(['**/*.ts'])).toEqual([]);
        expect(await selected(['.tools/**/*.ts'])).toEqual([
          fixture.path('.tools/src/index.ts'),
        ]);
        expect(await selected(['...', '!**/index.ts'])).toEqual([]);
      },
    );
  });

  it('expands source include default token exactly like omitted source include at runtime', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/fixtures/config.mjs': 'export default {};\n',
        'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
        'packages/pkg/fixtures/ignored.svelte':
          '<script>const value = 1;</script>\n',
        'packages/pkg/fixtures/ignored.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'packages/pkg/fixtures/uncovered.d.mts':
          'export declare const value: number;\n',
        'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/fixtures/uncovered.tsx':
          'export const value = <div />;\n',
      }),
      async (fixture) => {
        const omitted = await collectProofIssues(fixture.config);
        const ellipsis = await collectProofIssues(
          withRegions(fixture.config, { source: { include: ['...'] } }),
        );
        const ellipsisFiles = collectUncoveredSourceIssueFiles(ellipsis.issues);

        expect(omitted.passed).toBe(false);
        expect(ellipsis.passed).toBe(false);
        expect(ellipsisFiles).toEqual(
          collectUncoveredSourceIssueFiles(omitted.issues),
        );
        expect(ellipsisFiles).toEqual(
          expect.arrayContaining([
            'packages/pkg/fixtures/uncovered.d.mts',
            'packages/pkg/fixtures/uncovered.ts',
            'packages/pkg/fixtures/uncovered.tsx',
          ]),
        );
        for (const ignored of [
          'packages/pkg/fixtures/config.mjs',
          'packages/pkg/fixtures/data.json',
          'packages/pkg/fixtures/ignored.svelte',
          'packages/pkg/fixtures/ignored.vue',
        ]) {
          expect(ellipsisFiles).not.toContain(ignored);
        }
      },
    );
  });

  it('expands source exclude default token exactly like omitted source exclude at runtime', async () => {
    const includedPaths = [
      'packages/pkg/src/**/*.ts',
      'bower_components/**/*.ts',
      'docs/.vitepress/cache/**/*.ts',
      'docs/.vitepress/dist/**/*.ts',
      'examples/app/.astro/**/*.d.ts',
      'examples/app/.svelte-kit/**/*.d.ts',
      'ignored-default/*.ts',
      'jspm_packages/**/*.ts',
      'node_modules/**/*.ts',
      'packages/pkg/dist/**/*.ts',
      'packages/other/dist/**/*.ts',
    ];
    await withFixture(
      createPassingFiles({
        '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
        'bower_components/uncovered.ts': 'export const value = 1;\n',
        'docs/.vitepress/cache/deps.ts': 'export const cached = 1;\n',
        'docs/.vitepress/dist/client.ts': 'export const built = 1;\n',
        'examples/app/.astro/types.d.ts': 'export {};\n',
        'examples/app/.svelte-kit/ambient.d.ts': 'export {};\n',
        'ignored-default/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/keep.ts': 'export const keep = 1;\n',
        'jspm_packages/uncovered.ts': 'export const value = 1;\n',
        'node_modules/uncovered.ts': 'export const value = 1;\n',
        'packages/other/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': packageDistributionTsconfig(),
      }),
      async (fixture) => {
        const omitted = await collectProofIssues(
          withRegions(fixture.config, { source: { include: includedPaths } }),
        );
        const ellipsis = await collectProofIssues(
          withRegions(fixture.config, {
            source: { exclude: ['...'], include: includedPaths },
          }),
        );
        const ellipsisFiles = collectUncoveredSourceIssueFiles(ellipsis.issues);

        expect(omitted.passed).toBe(false);
        expect(ellipsis.passed).toBe(false);
        expect(ellipsisFiles).toEqual(
          collectUncoveredSourceIssueFiles(omitted.issues),
        );
        expect(ellipsisFiles).toEqual(
          expect.arrayContaining([
            'examples/app/.astro/types.d.ts',
            'examples/app/.svelte-kit/ambient.d.ts',
            'ignored-default/hidden.ts',
            'ignored-default/keep.ts',
            'packages/other/dist/uncovered.ts',
          ]),
        );
        for (const excluded of [
          'bower_components/uncovered.ts',
          'docs/.vitepress/cache/deps.ts',
          'docs/.vitepress/dist/client.ts',
          'jspm_packages/uncovered.ts',
          'node_modules/uncovered.ts',
          'packages/pkg/dist/uncovered.ts',
        ]) {
          expect(ellipsisFiles).not.toContain(excluded);
        }
      },
    );
  });

  it('applies dependency and explicit output source excludes when source exclude is omitted', async () => {
    await withFixture(
      createPassingFiles({
        'bower_components/uncovered.ts': 'export const value = 1;\n',
        'coverage/uncovered.ts': 'export const value = 1;\n',
        'dist/uncovered.ts': 'export const value = 1;\n',
        'jspm_packages/uncovered.ts': 'export const value = 1;\n',
        'node_modules/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': packageDistributionTsconfig(),
      }),
      async (fixture) => {
        const result = await collectProofIssues(
          withRegions(fixture.config, {
            source: {
              include: [
                'packages/pkg/src/**/*.ts',
                'bower_components/**/*.ts',
                'coverage/**/*.ts',
                'dist/**/*.ts',
                'jspm_packages/**/*.ts',
                'node_modules/**/*.ts',
                'packages/pkg/dist/**/*.ts',
              ],
            },
          }),
        );
        const issueFiles = collectUncoveredSourceIssueFiles(result.issues);

        expect(result.passed).toBe(false);
        expect(issueFiles).toEqual(
          expect.arrayContaining([
            'coverage/uncovered.ts',
            'dist/uncovered.ts',
          ]),
        );
        for (const excluded of [
          'bower_components/uncovered.ts',
          'jspm_packages/uncovered.ts',
          'node_modules/uncovered.ts',
          'packages/pkg/dist/uncovered.ts',
        ]) {
          expect(issueFiles).not.toContain(excluded);
        }
      },
    );
  });

  it('reports tsconfig-covered files outside the configured source boundary', async () => {
    await withFixtureErrorSpy(
      createPassingFiles({
        'packages/pkg/fixtures/covered.ts': 'export const covered = 1;\n',
        'packages/pkg/tsconfig.json': tsConfig([
          'src/**/*.ts',
          'fixtures/**/*.ts',
        ]),
      }),
      async (fixture, getErrorOutput) => {
        const config = withRegions(fixture.config, {
          source: { include: ['packages/pkg/src/**/*.ts'] },
        });
        const result = await collectTypedProofFindings(config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofSourceBoundaryMismatch,
        );

        expect(result.passed).toBe(false);
        const expectedSources = [
          {
            coverage: expect.arrayContaining([
              expect.objectContaining({ type: 'graph' }),
              expect.objectContaining({ type: 'checker' }),
            ]),
            sourcePath: fixture.path('packages/pkg/fixtures/covered.ts'),
            packageManifestPath: fixture.path('packages/pkg/package.json'),
            packageName: '@fixture/pkg',
            packageRoot: fixture.path('packages/pkg'),
          },
        ];
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofSourceBoundaryMismatch,
          facts: {
            configuredSourceExcludes: [],
            configuredSourceIncludes: ['packages/pkg/src/**/*.ts'],
            kind: 'coverage-outside-source-boundary',
            repositoryRoot: toPortablePath(fixture.rootDir),
            sources: expect.arrayContaining(expectedSources),
          },
          hint: expect.any(String),
          task: 'proof:check',
        });
        await expect(isRunProofCheck(config)).resolves.toBe(false);
        const output = getErrorOutput();
        expect(output).toContain(
          'Typecheck proof source boundary does not match tsconfig coverage',
        );
        expect(output).toContain('packages/pkg/fixtures/covered.ts');
        expect(output).toContain(
          'regions.source and tsconfig*.json coverage describe different module sets',
        );
      },
    );
  });

  it.each<{
    contains: string[];
    files: () => Record<string, string>;
    name: string;
    notContains?: string[];
    regions?: Partial<NonNullable<ResolvedLiminaConfig['regions']>>;
  }>([
    {
      contains: ['ignored-default/hidden.ts', 'ignored-default/keep.ts'],
      files: () =>
        createPassingFiles({
          '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
          'ignored-default/hidden.ts': 'export const hidden = 1;\n',
          'ignored-default/keep.ts': 'export const keep = 1;\n',
        }),
      name: 'does not apply root .gitignore patterns in the default source exclude',
      regions: { source: { include: ['ignored-default/*.ts'] } },
    },
    {
      contains: [
        'bower_components/uncovered.ts',
        'docs/.vitepress/cache/deps.ts',
        'examples/app/.astro/types.d.ts',
        'examples/app/.svelte-kit/ambient.d.ts',
        'jspm_packages/uncovered.ts',
        'packages/pkg/dist/uncovered.ts',
      ],
      files: () =>
        createPassingFiles({
          'bower_components/uncovered.ts': 'export const value = 1;\n',
          'custom-ignore/hidden.ts': 'export const hidden = 1;\n',
          'docs/.vitepress/cache/deps.ts': 'export const cached = 1;\n',
          'examples/app/.astro/types.d.ts': 'export {};\n',
          'examples/app/.svelte-kit/ambient.d.ts': 'export {};\n',
          'jspm_packages/uncovered.ts': 'export const value = 1;\n',
          'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
          'packages/pkg/tsconfig.json': packageDistributionTsconfig(),
        }),
      name: 'does not use default source excludes when source exclude is configured without default token',
      notContains: ['custom-ignore/hidden.ts'],
      regions: {
        source: {
          exclude: ['custom-ignore/**'],
          include: [
            'packages/pkg/src/**/*.ts',
            'bower_components/**/*.ts',
            'custom-ignore/**/*.ts',
            'docs/.vitepress/cache/**/*.ts',
            'examples/app/.astro/**/*.d.ts',
            'examples/app/.svelte-kit/**/*.d.ts',
            'jspm_packages/**/*.ts',
            'packages/pkg/dist/**/*.ts',
          ],
        },
      },
    },
    {
      contains: [
        'ignored-default/hidden.ts',
        'ignored-default/keep.ts',
        'examples/app/.astro/types.d.ts',
        'examples/app/.svelte-kit/ambient.d.ts',
      ],
      files: () =>
        createPassingFiles({
          '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
          'custom-ignore/hidden.ts': 'export const hidden = 1;\n',
          'docs/.vitepress/cache/deps.ts': 'export const cached = 1;\n',
          'docs/.vitepress/dist/client.ts': 'export const built = 1;\n',
          'examples/app/.astro/types.d.ts': 'export {};\n',
          'examples/app/.svelte-kit/ambient.d.ts': 'export {};\n',
          'ignored-default/hidden.ts': 'export const hidden = 1;\n',
          'ignored-default/keep.ts': 'export const keep = 1;\n',
          'node_modules/uncovered.ts': 'export const value = 1;\n',
        }),
      name: 'expands default source exclude bundle when source exclude includes default token',
      notContains: [
        'custom-ignore/hidden.ts',
        'docs/.vitepress/cache/deps.ts',
        'docs/.vitepress/dist/client.ts',
        'node_modules/uncovered.ts',
      ],
      regions: {
        source: {
          exclude: ['...', 'custom-ignore/**'],
          include: [
            'packages/pkg/src/**/*.ts',
            'custom-ignore/**/*.ts',
            'docs/.vitepress/cache/**/*.ts',
            'docs/.vitepress/dist/**/*.ts',
            'examples/app/.astro/**/*.d.ts',
            'examples/app/.svelte-kit/**/*.d.ts',
            'ignored-default/*.ts',
            'node_modules/**/*.ts',
          ],
        },
      },
    },
    {
      contains: [
        'Typecheck proof source boundary does not match tsconfig coverage',
        'tools/eslint.config.mjs',
      ],
      files: () =>
        createPassingFiles({
          'tools/eslint.config.mjs': 'export default [];\n',
          'tools/tsconfig.json': tsConfig(['eslint.config.mjs'], {
            compilerOptions: { allowJs: true },
            withLib: false,
          }),
        }),
      name: 'reports checker-covered MJS files when explicit source include omits the default token',
      regions: {
        source: { include: ['packages/pkg/src/**/*.ts'] },
      },
    },
    {
      contains: [
        'Typecheck proof source boundary does not match tsconfig coverage',
        'tools/eslint.config.mjs',
      ],
      files: () =>
        createPassingFiles({
          'tools/eslint.config.mjs': 'export default [];\n',
          'tools/tsconfig.json': tsConfig(['eslint.config.mjs'], {
            compilerOptions: { allowJs: true },
            withLib: false,
          }),
        }),
      name: 'reports checker-covered on-demand MJS files when matched by regions.source.exclude',
      regions: {
        source: { exclude: ['...', 'tools/eslint.config.mjs'] },
      },
    },
    {
      contains: [
        'Typecheck proof source boundary does not match tsconfig coverage',
        'tools/eslint.config.mjs',
      ],
      files: () =>
        createPassingFiles({
          'tools/eslint.config.mjs': 'export default [];\n',
          'tools/tsconfig.json': tsConfig(['eslint.config.mjs'], {
            compilerOptions: { allowJs: true },
            withLib: false,
          }),
        }),
      name: 'reports checker-covered on-demand MJS files when excluded by a negative regions.source.include pattern',
      regions: {
        source: { include: ['...', '!tools/**'] },
      },
    },
    {
      contains: [
        'Source file is not covered by typecheck proof',
        'eslint.config.mjs',
      ],
      files: () =>
        createPassingFiles({
          'eslint.config.mjs': 'export default [];\n',
        }),
      name: 'reports JavaScript config files outside checker and allowlist coverage',
      regions: {
        source: {
          include: ['packages/pkg/src/**/*.ts', 'eslint.config.mjs'],
        },
      },
    },
    {
      contains: [
        'packages/pkg/fixtures/data.json',
        'packages/pkg/src/index.ts',
        'Typecheck proof source boundary does not match tsconfig coverage',
      ],
      files: () =>
        createPassingFiles({
          'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
        }),
      name: 'uses explicit JSON source include as a replacement boundary',
      regions: { source: { include: ['**/*.json'] } },
    },
    {
      contains: [
        'packages/pkg/fixtures/config.mjs',
        'packages/pkg/fixtures/data.json',
        'packages/pkg/fixtures/uncovered.ts',
      ],
      files: () =>
        createPassingFiles({
          'packages/pkg/fixtures/config.mjs': 'export default {};\n',
          'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
          'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
        }),
      name: 'expands default source include when source include contains default token',
      regions: { source: { include: ['...', '**/*.json', '**/*.mjs'] } },
    },
    {
      contains: [
        'Source file is not covered by typecheck proof',
        'tools/uncovered.svelte',
      ],
      files: () =>
        createPassingFiles({
          ...svelteCheckerPeerFiles,
          'tools/anchor.ts': 'export {};\n',
          'tools/covered.svelte': '<script>const value = 1;</script>\n',
          'tools/uncovered.svelte': '<script>const value = 2;</script>\n',
          'tools/tsconfig.json': tsConfig(['anchor.ts', 'covered.svelte'], {
            withLib: false,
          }),
        }),
      name: 'automatically includes Svelte files in the default source boundary when a Svelte semantic checker is active',
      regions: {
        checkers: {
          tsc: packageTscChecker,
          'svelte-check': { include: ['tools/tsconfig.json'] },
        },
      },
    },
  ])('$name', async ({ contains, files, notContains = [], regions }) => {
    await withFixtureErrorSpy(files(), async (fixture, getErrorOutput) => {
      const config = regions
        ? withRegions(fixture.config, regions)
        : fixture.config;
      await expect(isRunProofCheck(config)).resolves.toBe(false);
      const output = getErrorOutput();

      for (const expectedText of contains) {
        expect(output).toContain(expectedText);
      }
      for (const unexpectedText of notContains) {
        expect(output).not.toContain(unexpectedText);
      }
    });
  });

  it('does not let source include pull files from nested workspace regions', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/fixture/pnpm-workspace.yaml': 'packages: []\n',
        'packages/pkg/fixture/src/uncovered.ts': 'export const value = 1;\n',
      }),
      async (fixture) => {
        const result = await collectProofIssues(
          withRegions(fixture.config, {
            source: {
              include: [
                'packages/pkg/src/**/*.ts',
                'packages/pkg/fixture/**/*.ts',
              ],
            },
          }),
        );

        expect(result.passed).toBe(true);
        expect(collectUncoveredSourceIssueFiles(result.issues)).not.toContain(
          'packages/pkg/fixture/src/uncovered.ts',
        );
      },
    );
  });

  it.each([
    {
      name: 'governs root source files when the root package is activated',
      regions: undefined,
    },
    {
      name: 'keeps explicit root source include inside the activated root package',
      regions: { source: { include: ['random/**/*.ts'] } },
    },
  ])('$name', async ({ regions }) => {
    await withFixture(
      createPassingFiles({
        'random/unowned.ts': 'export const value = 1;\n',
      }),
      async (fixture) => {
        const config = regions
          ? withRegions(fixture.config, regions)
          : fixture.config;
        const result = await collectProofIssues(config);

        expect(result.passed).toBe(false);
        expect(collectUncoveredSourceIssueFiles(result.issues)).toContain(
          'random/unowned.ts',
        );
      },
    );
  });

  it('does not govern root source files when the current package set excludes the root package', async () => {
    await withFixture(
      createPassingFiles({
        'random/unowned.ts': 'export const value = 1;\n',
      }),
      async (fixture) => {
        const sourceFiles = await collectExpectedSourceFiles(
          fixture.config,
          createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
          await collectValidatedWorkspaceContext({
            config: fixture.config,
            rawPackages: [
              {
                directory: path.join(fixture.rootDir, 'packages/pkg'),
                manifest: { name: '@fixture/pkg', private: true },
                name: '@fixture/pkg',
              },
            ],
          }),
        );

        expect(
          [...sourceFiles].map((filePath) =>
            toPortableRelativePath(fixture.rootDir, filePath),
          ),
        ).not.toContain('random/unowned.ts');
      },
    );
  });

  it('filters external island candidates with ../ selectors without applying root-scoped directory excludes', async () => {
    await withFixture(
      createPassingFiles({ '.gitignore': '**/*.ts\n' }),
      async (fixture) => {
        const externalRoot = await createTemporaryDirectory(
          'limina-proof-external-',
        );
        try {
          const externalSourcePath = path.join(externalRoot, 'src/index.ts');
          const externalDotDirectorySourcePath = path.join(
            externalRoot,
            '.svelte-kit/keep.ts',
          );
          await writeText(
            path.join(externalRoot, 'package.json'),
            stringifyConfig({ name: '@fixture/external', private: true }),
          );
          await writeText(externalSourcePath, 'export const value = 1;\n');
          await writeText(
            externalDotDirectorySourcePath,
            'export const keep = true;\n',
          );
          const externalRelative = toPortableRelativePath(
            fixture.rootDir,
            externalRoot,
          );
          const config = withRegions(fixture.config, {
            source: {
              exclude: ['...', '**/.svelte-kit/**'],
              include: [
                `${externalRelative}/src/**/*.ts`,
                `${externalRelative}/.svelte-kit/**/*.ts`,
              ],
            },
          });
          const context = await collectValidatedWorkspaceContext({
            config,
            rawPackages: [
              {
                directory: externalRoot,
                manifest: { name: '@fixture/external', private: true },
                name: '@fixture/external',
              },
            ],
          });
          const sourceFiles = await collectExpectedSourceFiles(
            config,
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
            context,
          );

          expect(sourceFiles.has(toPortablePath(externalSourcePath))).toBe(
            true,
          );
          expect(
            sourceFiles.has(toPortablePath(externalDotDirectorySourcePath)),
          ).toBe(true);
        } finally {
          await rm(externalRoot, { force: true, recursive: true });
        }
      },
    );
  });

  it('reports allowlist entries outside the configured source boundary', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/fixtures/ignored.md': 'not part of source proof\n',
      }),
      async (fixture) => {
        const config = {
          ...fixture.config,
          proof: {
            allowlist: [
              {
                file: 'packages/pkg/fixtures/ignored.md',
                reason: 'markdown files are outside proof source boundary',
              },
            ],
          },
        };
        const result = await collectTypedProofFindings(config);
        const finding = requireProofFinding(
          result.findings,
          LIMINA_CHECK_ISSUE_CODES.proofAllowlistInvalid,
        );

        expect(result.passed).toBe(false);
        expect(finding).toMatchObject({
          code: LIMINA_CHECK_ISSUE_CODES.proofAllowlistInvalid,
          facts: {
            configuredPath: 'packages/pkg/fixtures/ignored.md',
            coverage: [],
            kind: 'entry-coverage',
            repositoryRoot: toPortablePath(fixture.rootDir),
            resolvedPath: fixture.path('packages/pkg/fixtures/ignored.md'),
            ruleIndex: 0,
            sourcePath: fixture.path('packages/pkg/fixtures/ignored.md'),
            violation: 'outside-source-boundary',
          },
          task: 'proof:check',
        });

        await expect(isRunProofCheck(config)).resolves.toBe(false);
      },
    );
  });

  it('accepts source files covered by the proof allowlist', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/fixtures/allowed.ts': 'export const allowed = 1;\n',
      }),
      async (fixture) => {
        const onStats = vi.fn<(stats: LiminaCheckRunTaskStats) => void>();
        const { chunks, progress } = createProgressCapture({
          stdout: { isTTY: false },
        });

        await expect(
          isRunProofCheck(
            {
              ...fixture.config,
              proof: {
                allowlist: [
                  {
                    file: 'packages/pkg/fixtures/allowed.ts',
                    reason:
                      'fixture intentionally lives outside TypeScript entries',
                  },
                ],
              },
            },
            { onStats, progress },
          ),
        ).resolves.toBe(true);
        expect(chunks.join('')).toMatch(
          /\[pass\] expected source files \((?:<?\d+ms|\d+(?:\.\d+)?s)\)/u,
        );
        expect(
          onStats.mock.calls[0]?.[0].items?.map((item) => ({
            itemKind: item.itemKind,
            name: item.name,
            ...(item.itemKind !== 'phase' && { unit: item.unit }),
          })),
        ).toEqual([
          { itemKind: 'phase', name: 'prepare proof inputs' },
          {
            itemKind: 'check',
            name: 'project routes and configs',
            unit: 'configs',
          },
          {
            itemKind: 'check',
            name: 'checker coverage targets',
            unit: 'targets',
          },
          { itemKind: 'phase', name: 'expected source files' },
          { itemKind: 'check', name: 'proof allowlist', unit: 'rules' },
          { itemKind: 'check', name: 'source coverage', unit: 'files' },
        ]);
      },
    );
  });

  it('accepts user-authored tsconfig.build.json and tsconfig.dts.json leaves', async () => {
    await withFixture(
      {
        'packages/pkg/package.json': JSON.stringify({
          name: '@fixture/pkg',
          type: 'module',
        }),
        'packages/pkg/src/build.ts': 'export const build = 1;\n',
        'packages/pkg/src/dts.ts': 'export const dts = 2;\n',
        'packages/pkg/tsconfig.build.json': tsConfig(['src/build.ts'], {
          withLib: false,
        }),
        'packages/pkg/tsconfig.dts.json': tsConfig(['src/dts.ts'], {
          withLib: false,
        }),
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.build.json',
          './tsconfig.dts.json',
        ]),
        'tsconfig.json': solutionConfig(['./packages/pkg/tsconfig.json']),
      },
      async (fixture) => {
        await expect(
          isRunProofCheck(fixture.config, {
            deferSnapshot: true,
            report: { defer: true },
          }),
        ).resolves.toBe(true);
      },
    );
  });

  it('accepts on-demand JS/JSON and Vue extra extensions while keeping duplicate ownership and finalOwner boundaries intact', async () => {
    await withFixture(
      createPassingFiles({
        'docs/Covered.vue': '<script setup lang="ts">const ok = 1;</script>\n',
        'docs/.vitepress/theme/Panel.vue':
          '<script setup lang="ts">const ok = 1;</script>\n',
        'docs/.sandbox/Unused.vue': '<template>Unused</template>\n',
        'docs/README.md': '# Uncovered docs stay optional\n',
        'docs/guide.md':
          '# Covered guide\n\n<script setup lang="ts">\nconst count = 1;\n</script>\n',
        'docs/tsconfig.json': stringifyConfig({
          compilerOptions: {
            lib: ['ES2023', 'DOM'],
            module: 'ESNext',
            moduleResolution: 'Bundler',
            noEmit: true,
            resolveJsonModule: true,
            strict: true,
            target: 'ES2022',
            types: [],
          },
          vueCompilerOptions: {
            vitePressExtensions: ['.md'],
          },
          include: ['Covered.vue', '.vitepress/theme/Panel.vue', 'guide.md'],
        }),
        'tools/eslint.config.mjs': 'export default [];\n',
        'tools/tsconfig.json': tsConfig(['eslint.config.mjs'], {
          compilerOptions: { allowJs: true },
          withLib: false,
        }),
        'packages/pkg/data.json': JSON.stringify({ ok: true }),
        'packages/pkg/src/test.ts': 'export const testValue = 1;\n',
        'packages/pkg/tsconfig.lib.json': tsConfig(
          ['src/index.ts', 'data.json'],
          { compilerOptions: { resolveJsonModule: true } },
        ),
        'packages/pkg/tsconfig.test.json': tsConfig(['src/test.ts']),
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
      }),
      async (fixture) => {
        const autoConfig: ResolvedLiminaConfig = {
          ...fixture.config,
          regions: undefined,
        };
        const result = await collectTypedProofFindings(autoConfig);
        expect(result.passed).toBe(true);
        expect(result.findings).toEqual([]);
      },
    );
  });

  it('reports duplicate checker graph coverage when two configs cover the same on-demand JS file', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/src/shared.mjs': 'export const shared = 1;\n',
        'packages/pkg/tsconfig.lib.json': tsConfig(
          ['src/index.ts', 'src/shared.mjs'],
          { compilerOptions: { allowJs: true } },
        ),
        'packages/pkg/tsconfig.test.json': tsConfig(['src/shared.mjs'], {
          compilerOptions: { allowJs: true },
        }),
        'packages/pkg/tsconfig.json': solutionConfig([
          './tsconfig.lib.json',
          './tsconfig.test.json',
        ]),
      }),
      async (fixture) => {
        const result = await collectTypedProofFindings(fixture.config);
        expect(result.passed).toBe(false);
        expect(result.findings).toContainEqual(
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.proofDuplicateGraphCoverage,
            filePath: fixture.path('packages/pkg/src/shared.mjs'),
          }),
        );
      },
    );
  });

  it('does not derive framework main extensions from execution finalOwner when frozen semanticAuthority is typescript', async () => {
    await withFixture(
      createPassingFiles({
        'packages/pkg/src/ignored.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
      }),
      async (fixture) => {
        const graph = createCheckerGraphCoverageProofGeneratedGraph(
          fixture.rootDir,
        );
        const configPath = fixture.path('packages/pkg/tsconfig.json');
        graph.ownershipPlan.typeConfigs.set(configPath, {
          configPath,
          evidence: [],
          finalOwner: 'vue-tsc',
          frozenSemanticAuthority: {
            family: 'typescript',
            kind: 'locked',
            source: 'baseline',
          },
          kind: 'type',
          localOwner: { kind: 'pending' },
          semanticAuthority: {
            family: 'typescript',
            kind: 'locked',
            source: 'baseline',
          },
        });
        const context = await collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            {
              directory: path.join(fixture.rootDir, 'packages/pkg'),
              manifest: { name: '@fixture/pkg', private: true },
              name: '@fixture/pkg',
            },
          ],
        });
        const sourceFiles = await collectExpectedSourceFiles(
          fixture.config,
          graph,
          context,
        );
        expect(
          [...sourceFiles].map((filePath) =>
            toPortableRelativePath(fixture.rootDir, filePath),
          ),
        ).not.toContain('packages/pkg/src/ignored.vue');
      },
    );
  });

  it.each([0, 1])(
    'accepts governed Vue coverage with the provider generation %s',
    async (generation) => {
      await withFixture(
        createPassingFiles({
          'tools/covered.vue':
            '<script setup lang="ts">const value = 1;</script>\n',
          'tools/tsconfig.json': tsConfig(['covered.vue'], { withLib: false }),
        }),
        async (fixture) => {
          const config = withRegions(fixture.config, {
            checkers: {
              tsc: packageTscChecker,
              'vue-tsc': { include: ['tools/tsconfig.json'] },
            },
          });
          await withPreflight(config, async (preflight) => {
            if (generation > 0) {
              createPreflightGenerationController(
                preflight,
              ).startNextGeneration();
            }
            expect(preflight.providers.projectConfigs.generation).toBe(
              generation,
            );
            await expect(isRunProofCheck(config, { preflight })).resolves.toBe(
              true,
            );
          });
        },
      );
    },
  );
});
