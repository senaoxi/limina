import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { existsSync, readFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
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
import { prepareAndMaterializeGeneratedTsconfigGraph } from './helpers/generated-graph';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';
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

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

function stringifyConfig(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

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

async function createFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  rootDir: string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-proof-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  const fixtureFiles = createFixtureFiles(files);

  for (const [relativePath, text] of Object.entries(fixtureFiles)) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }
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
    cleanup: async () => {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    },
    config: withFixtureGovernanceRoot({
      configPath: path.join(rootDirectory, 'limina.config.mjs'),
      rootDir: rootDirectory,
      scope: {
        checkers: {
          tsc: {
            include: ['tsconfig.json', '**/tsconfig.json'],
          },
        },
      },
    }),
    rootDir: rootDirectory,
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
    'packages/pkg/tsconfig.json': JSON.stringify({
      compilerOptions: {
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        target: 'ES2023',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        {
          path: './packages/pkg/tsconfig.json',
        },
      ],
    }),
    ...overrides,
  };
}

function createSingleEnvironmentFiles(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    'packages/pkg/src/index.ts': 'export const value = 1;\n',
    'packages/pkg/tsconfig.json': JSON.stringify({
      compilerOptions: {
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        target: 'ES2023',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        {
          path: './packages/pkg/tsconfig.json',
        },
      ],
    }),
    ...overrides,
  };
}

function createMultiEnvironmentFiles(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return createPassingFiles({
    'packages/pkg/tsconfig.lib.json': JSON.stringify({
      compilerOptions: {
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        target: 'ES2023',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'packages/pkg/tsconfig.test.json': JSON.stringify({
      compilerOptions: {
        lib: ['ES2023'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        target: 'ES2023',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'packages/pkg/tsconfig.json': JSON.stringify({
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
    ...overrides,
  });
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
    const fixture = await createFixture({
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
    });
    const config: ResolvedLiminaConfig = {
      ...fixture.config,
      scope: {
        ...fixture.config.scope,
        checkers: { auto: {} },
        source: {
          include: [
            'packages/native/src/index.ts',
            'packages/vue/src/**/*.{ts,vue}',
          ],
        },
      },
    };
    try {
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
        toPortablePath(path.relative(path.dirname(dtsPath), extra)),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts a single-environment dts leaf paired with default tsconfig.json', async () => {
    const fixture = await createFixture(createPassingFiles());

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('proves framework ownership, targets, and non-build projections', async () => {
    const fixture = await createFixture({
      'node_modules/svelte-check/package.json': stringifyConfig({
        name: 'svelte-check',
        version: '4.0.0',
      }),
      'node_modules/typescript/package.json': stringifyConfig({
        name: 'tsc',
        version: '5.9.0',
      }),
      'packages/app/node_modules/svelte-check/package.json': stringifyConfig({
        name: 'svelte-check',
        version: '4.0.0',
      }),
      'packages/app/node_modules/typescript/package.json': stringifyConfig({
        name: 'tsc',
        version: '5.9.0',
      }),
      'packages/app/src/App.svelte':
        '<script lang="ts">export const value = 1;</script>\n',
      'packages/app/src/index.ts': 'export const nativeValue = 1;\n',
      'packages/app/tsconfig.json': stringifyConfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.svelte'],
      }),
      'tsconfig.json': stringifyConfig({
        files: [],
        references: [{ path: './packages/app/tsconfig.json' }],
      }),
    });
    const config: ResolvedLiminaConfig = {
      ...fixture.config,
      scope: {
        regions: fixture.config.scope?.regions,
        checkers: { auto: {} },
        source: { include: ['...', '**/*.svelte'] },
      },
    };

    try {
      const graph = await prepareAndMaterializeGeneratedTsconfigGraph(config);
      const checkerName = 'svelte-check';
      const sourceConfigPath = normalizeAbsolutePath(
        path.join(fixture.rootDir, 'packages/app/tsconfig.json'),
      );
      const baseline = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => graph,
      });

      expect(baseline.findings.map((finding) => finding.facts)).toEqual([]);
      expect(baseline.passed).toBe(true);

      const missingCapability = cloneFrameworkProofGraph(graph);
      missingCapability.governedSources
        .get(checkerName)!
        .get(sourceConfigPath)!.frameworkCapabilities = [];
      const missingResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => missingCapability,
      });
      expect(
        findCheckerCoverageFact(missingResult.findings, 'framework-capability')
          ?.facts,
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
      const duplicateResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => duplicateCapability,
      });
      expect(
        findCheckerCoverageFact(
          duplicateResult.findings,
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
      const primaryResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => duplicatePrimary,
      });
      expect(
        findCheckerCoverageFact(primaryResult.findings, 'primary-owner')?.facts,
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
      const projectionResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => invalidProjection,
      });
      expect(
        findCheckerCoverageFact(projectionResult.findings, 'build-projection')
          ?.facts,
      ).toMatchObject({
        kind: 'build-projection',
        violation: 'declaration-provider-mismatch',
      });

      const invalidSolutionKind = cloneFrameworkProofGraph(graph);
      const invalidKindUnit = invalidSolutionKind.governedSources
        .get(checkerName)!
        .get(sourceConfigPath)!;
      invalidKindUnit.buildProjection = {
        dtsConfigPath,
        kind: 'declaration-project',
      };
      const solutionKindResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => invalidSolutionKind,
      });
      expect(
        findCheckerCoverageFact(solutionKindResult.findings, 'build-projection')
          ?.facts,
      ).toMatchObject({
        kind: 'build-projection',
        violation: 'solution-kind-mismatch',
      });

      const temporaryDirectory = await mkdtemp(
        path.join(tmpdir(), 'limina-proof-missing-deps-'),
      );
      const missingDependencyRoot = await realpath(temporaryDirectory);
      const missingTarget = cloneFrameworkProofGraph(graph);
      missingTarget.governedSources
        .get(checkerName)!
        .get(sourceConfigPath)!.frameworkCapabilities[0]!.packageRootDir =
        missingDependencyRoot;
      const targetResult = await collectTypedProofFindings(config, {
        generatedGraphProvider: async () => missingTarget,
      });
      expect(
        findCheckerCoverageFact(targetResult.findings, 'framework-target')
          ?.facts,
      ).toMatchObject({
        family: 'svelte',
        kind: 'framework-target',
        violation: 'preflight-failed',
      });
      await rm(missingDependencyRoot, { force: true, recursive: true });
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects missing typecheck declaration companions', async () => {
    const fixture = await createFixture(createMultiEnvironmentFiles());

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('emits a typed checker-coverage finding for a missing generated entry', async () => {
    const fixture = await createFixture(createPassingFiles());
    const onStats = vi.fn<(stats: LiminaCheckRunTaskStats) => void>();
    const chunks: string[] = [];
    const flow = new LiminaFlowReporter({
      env: { CI: 'true' },
      output: {
        write: (line) => {
          chunks.push(line);
        },
      },
    });
    const progress = createTaskProgressReporter(flow.tree('proof check'));

    try {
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert dts leaves that do not transitively extend their companion', async () => {
    const fixture = await createFixture(
      createSingleEnvironmentFiles({
        'packages/pkg/tsconfig.dts.json': JSON.stringify({
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            strict: true,
            target: 'ES2023',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert declaration helper configs outside managed entries', async () => {
    const fixture = await createFixture(
      createSingleEnvironmentFiles({
        'packages/pkg/tsconfig.dts.base.json': JSON.stringify({
          extends: './tsconfig.json',
        }),
        'packages/pkg/tsconfig.dts.json': JSON.stringify({
          extends: './tsconfig.dts.base.json',
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            tsBuildInfoFile: './.tsbuild/build.tsbuildinfo',
          },
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects removed metadata in a declaration base config interpreted by proof', async () => {
    const fixture = await createFixture(
      createSingleEnvironmentFiles({
        '.limina/tsconfig.typescript.build.json': JSON.stringify({
          files: [],
          references: [
            {
              path: '../packages/pkg/tsconfig.dts.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.dts.json': JSON.stringify({
          extends: './tsconfig.dts.base.json',
          liminaOptions: {
            sourceConfig: './tsconfig.json',
          },
        }),
        'packages/pkg/tsconfig.dts.base.json': JSON.stringify({
          extends: './tsconfig.json',
          limina: 'runtime',
        }),
      }),
    );
    const chunks: string[] = [];
    const flow = new LiminaFlowReporter({
      env: { CI: 'true' },
      output: {
        write: (message) => {
          chunks.push(message);
          if (message.includes('[fail] project routes and configs')) {
            throw new Error('Cannot write proof progress output.');
          }
        },
      },
      stdout: { isTTY: false },
    });
    const progress = createTaskProgressReporter(flow.tree('proof check'));

    try {
      await expect(
        isRunProofCheck(fixture.config, {
          deferSnapshot: true,
          generatedGraphProvider: async () =>
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
          progress,
          report: {
            defer: true,
          },
        }),
      ).rejects.toThrow(
        'root-level limina metadata is not part of the Limina 0.2.0 tsconfig contract',
      );
      expect(chunks.join('')).toMatch(
        /\[fail\] project routes and configs \((?:<?\d+ms|\d+(?:\.\d+)?s)\)/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert build graph references to ordinary configs', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.extra.build.json': JSON.stringify({
          files: [],
          references: [
            {
              path: './packages/pkg/tsconfig.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects duplicate ordinary typecheck ownership for implementation sources', async () => {
    const fixture = await createFixture(createMultiEnvironmentFiles());

    try {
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
            toPortablePath(
              path.join(fixture.rootDir, 'packages/pkg/tsconfig.lib.json'),
            ),
            toPortablePath(
              path.join(fixture.rootDir, 'packages/pkg/tsconfig.test.json'),
            ),
          ],
          sourcePath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/src/index.ts'),
          ),
        },
        packageManifestPath: toPortablePath(
          path.join(fixture.rootDir, 'packages/pkg/package.json'),
        ),
        packageName: '@fixture/pkg',
        task: 'proof:check',
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports duplicate checker graph coverage for implementation sources with its own issue code', async () => {
    const fixture = await createFixture({
      '.limina/tsconfig.typescript.build.json': JSON.stringify({
        files: [],
        references: [
          {
            path: '../packages/pkg/tsconfig.alpha.dts.json',
          },
          {
            path: '../packages/pkg/tsconfig.beta.dts.json',
          },
        ],
      }),
      'packages/pkg/src/shared.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.alpha.dts.json': JSON.stringify({
        extends: './tsconfig.alpha.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/alpha',
          tsBuildInfoFile: './.tsbuild/alpha.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.alpha.json',
        },
      }),
      'packages/pkg/tsconfig.alpha.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/shared.ts'],
      }),
      'packages/pkg/tsconfig.beta.dts.json': JSON.stringify({
        extends: './tsconfig.beta.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/beta',
          tsBuildInfoFile: './.tsbuild/beta.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.beta.json',
        },
      }),
      'packages/pkg/tsconfig.beta.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/shared.ts'],
      }),
      'packages/pkg/tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './tsconfig.alpha.json',
          },
          {
            path: './tsconfig.beta.json',
          },
        ],
      }),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
    });
    try {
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
            toPortablePath(
              path.join(
                fixture.rootDir,
                'packages/pkg/tsconfig.alpha.dts.json',
              ),
            ),
            toPortablePath(
              path.join(fixture.rootDir, 'packages/pkg/tsconfig.beta.dts.json'),
            ),
          ],
          graphEntryPaths: [
            toPortablePath(
              path.join(
                fixture.rootDir,
                '.limina/tsconfig.typescript.build.json',
              ),
            ),
          ],
          kind: 'multiple-declaration-projects',
          sourcePath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/src/shared.ts'),
          ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows shared declaration input files across generated checker graph dts configs', async () => {
    const fixture = await createFixture({
      '.limina/tsconfig.typescript.build.json': JSON.stringify({
        files: [],
        references: [
          {
            path: '../packages/pkg/tsconfig.lib.dts.json',
          },
          {
            path: '../packages/pkg/tsconfig.test.dts.json',
          },
        ],
      }),
      'packages/pkg/src/lib.ts': 'export const lib = 1;\n',
      'packages/pkg/src/shared.d.cts':
        'declare const sharedCommonJsDeclaration: string;\n',
      'packages/pkg/src/shared.d.mts':
        'declare const sharedModuleDeclaration: string;\n',
      'packages/pkg/src/shared.d.ts':
        'declare const sharedGlobalDeclaration: string;\n',
      'packages/pkg/test/index.ts': 'export const test = 1;\n',
      'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
        extends: './tsconfig.lib.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/lib',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.lib.json',
        },
      }),
      'packages/pkg/tsconfig.lib.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: [
          'src/lib.ts',
          'src/shared.d.cts',
          'src/shared.d.mts',
          'src/shared.d.ts',
        ],
      }),
      'packages/pkg/tsconfig.test.dts.json': JSON.stringify({
        extends: './tsconfig.test.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/test',
          tsBuildInfoFile: './.tsbuild/test.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.test.json',
        },
      }),
      'packages/pkg/tsconfig.test.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: [
          'test/index.ts',
          'src/shared.d.cts',
          'src/shared.d.mts',
          'src/shared.d.ts',
        ],
      }),
      'packages/pkg/tsconfig.json': JSON.stringify({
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
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
    });
    const issues: LiminaCheckIssue[] = [];

    try {
      await expect(
        isRunProofCheck(fixture.config, {
          deferSnapshot: true,
          generatedGraphProvider: async () =>
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
          issues,
          report: {
            defer: true,
          },
        }),
      ).resolves.toBe(true);

      expect(issues).not.toContainEqual(
        expect.objectContaining({
          code: 'LIMINA_PROOF_DUPLICATE_GRAPH_COVERAGE',
        }),
      );
      expect(issues).not.toContainEqual(
        expect.objectContaining({
          filePath: 'packages/pkg/src/shared.d.cts',
          title: 'Duplicate checker graph coverage',
        }),
      );
      expect(issues).not.toContainEqual(
        expect.objectContaining({
          filePath: 'packages/pkg/src/shared.d.mts',
          title: 'Duplicate checker graph coverage',
        }),
      );
      expect(issues).not.toContainEqual(
        expect.objectContaining({
          filePath: 'packages/pkg/src/shared.d.ts',
          title: 'Duplicate checker graph coverage',
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('allows pnpm-like shared typings across generated checker graph dts configs', async () => {
    const fixture = await createFixture({
      '.limina/tsconfig.typescript.build.json': JSON.stringify({
        files: [],
        references: [
          {
            path: '../packages/pkg/tsconfig.lib.dts.json',
          },
          {
            path: '../packages/pkg/tsconfig.test.dts.json',
          },
        ],
      }),
      'packages/pkg/__typings__/index.d.ts':
        'export interface SharedIndexTyping { value: string; }\n',
      'packages/pkg/__typings__/local.d.ts':
        'export interface SharedLocalTyping { value: string; }\n',
      'packages/pkg/__typings__/typed.d.ts':
        'export interface SharedTypedTyping { value: string; }\n',
      'packages/pkg/src/lib.ts': 'export const lib = 1;\n',
      'packages/pkg/test/index.ts': 'export const test = 1;\n',
      'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
        extends: './tsconfig.lib.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/lib',
          tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.lib.json',
        },
      }),
      'packages/pkg/tsconfig.lib.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: [
          '__typings__/index.d.ts',
          '__typings__/local.d.ts',
          '__typings__/typed.d.ts',
          'src/lib.ts',
        ],
      }),
      'packages/pkg/tsconfig.test.dts.json': JSON.stringify({
        extends: './tsconfig.test.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild/test',
          tsBuildInfoFile: './.tsbuild/test.tsbuildinfo',
        },
        liminaOptions: {
          sourceConfig: './tsconfig.test.json',
        },
      }),
      'packages/pkg/tsconfig.test.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: [
          '__typings__/index.d.ts',
          '__typings__/local.d.ts',
          '__typings__/typed.d.ts',
          'test/index.ts',
        ],
      }),
      'packages/pkg/tsconfig.json': JSON.stringify({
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
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
    });
    const issues: LiminaCheckIssue[] = [];

    try {
      await expect(
        isRunProofCheck(fixture.config, {
          deferSnapshot: true,
          generatedGraphProvider: async () =>
            createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
          issues,
          report: {
            defer: true,
          },
        }),
      ).resolves.toBe(true);

      for (const filePath of [
        'packages/pkg/__typings__/index.d.ts',
        'packages/pkg/__typings__/local.d.ts',
        'packages/pkg/__typings__/typed.d.ts',
      ]) {
        expect(issues).not.toContainEqual(
          expect.objectContaining({
            filePath,
            title: 'Duplicate checker graph coverage',
          }),
        );
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert build graph aggregators with source inputs or compilerOptions', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.build.json': JSON.stringify({
          compilerOptions: {
            strict: true,
          },
          files: [],
          include: ['packages/pkg/src/**/*.ts'],
          references: [
            {
              path: './packages/pkg/tsconfig.lib.dts.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert dts leaves without declaration emit semantics', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            composite: true,
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          },
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert multi-environment directories outside managed entries', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.lib.json',
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          },
        }),
        'packages/pkg/tsconfig.lib.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
        'packages/pkg/tsconfig.test.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects default source tsconfig files that still declare project references', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'base.json': JSON.stringify({}),
        'tsconfig.json': JSON.stringify({
          extends: './base.json',
          compilerOptions: {
            noEmit: true,
          },
          files: ['packages/pkg/src/index.ts'],
          include: ['packages/pkg/src/**/*.ts'],
          references: [
            {
              path: './packages/pkg/tsconfig.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).rejects.toThrow(
        'Source project crosses its nearest package.json scope:',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports missing local typecheck config files', async () => {
    const files = createPassingFiles();
    delete files['packages/pkg/tsconfig.json'];
    const fixture = await createFixture(files);

    try {
      await expect(isRunProofCheck(fixture.config)).rejects.toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
            filePath: 'tsconfig.json',
            title:
              'Invalid solution membership target packages/pkg/tsconfig.json',
          }),
        ]),
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([{ types: undefined }, { types: ['*'] }])(
    'accepts the generated projection of automatic type directives for $types',
    async ({ types }) => {
      const fixture = await createFixture(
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
      );
      try {
        await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['/repo', 'C:/repo'])(
    'compares source-anchored types without changing named types at %s',
    async (rootDirectory) => {
      const fixture = await createFixture(createPassingFiles());
      const preflight = new LiminaPreflightManager({ config: fixture.config });
      try {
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
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('reports changed declaration types even when a prior projection exists for the same configs', async () => {
    const fixture = await createFixture(createPassingFiles());
    const preflight = new LiminaPreflightManager({ config: fixture.config });
    try {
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
    } finally {
      preflight.dispose();
      await fixture.cleanup();
    }
  });

  it('ignores inert dts compiler option drift from the local typecheck config', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            composite: true,
            lib: ['ES2020'],
            moduleResolution: 'node10',
            noEmit: false,
            outDir: './.tsbuild',
            strict: false,
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
            types: ['node'],
          },
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([undefined, false, true])(
    'preserves effective TS extension import permission in proof when the source allowance is %s',
    async (allowImportingTsExtensions) => {
      const fixture = await createFixture(
        createPassingFiles({
          'packages/pkg/tsconfig.json': JSON.stringify({
            compilerOptions: {
              allowImportingTsExtensions,
              lib: ['ES2023'],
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
          'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
            extends: './tsconfig.json',
            compilerOptions: {
              composite: true,
              declaration: true,
              emitDeclarationOnly: true,
              noEmit: false,
              outDir: './.tsbuild',
              rewriteRelativeImportExtensions: false,
              rootDir: 'src',
              tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
            },
          }),
        }),
      );

      try {
        await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each([
    ['lost', true, undefined],
    ['added', false, true],
  ] as const)(
    'reports effective TS extension import permission %s between companions',
    async (_, sourceRewrite, declarationAllow) => {
      const fixture = await createFixture(createPassingFiles());
      const fixturePath = createFixturePathResolver(fixture.rootDir);
      const preflight = new LiminaPreflightManager({ config: fixture.config });
      try {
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
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('ignores inert declaration-only compiler option extensions', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            composite: true,
            declaration: true,
            declarationMap: false,
            emitDeclarationOnly: true,
            incremental: true,
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            sourceMap: false,
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          },
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert dts and local file set drift', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/src/extra.ts': 'export const extra = 2;\n',
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            composite: true,
            noEmit: false,
            outDir: './.tsbuild',
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          },
          include: ['src/index.ts'],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert paths and baseUrl drift because module resolution is checked by graph validation', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            baseUrl: '.',
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            noEmit: false,
            outDir: './.tsbuild',
            paths: {
              '#internal/*': ['./src/*'],
            },
            tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
          },
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects declaration configs referenced from default typecheck aggregators', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.json': JSON.stringify({
          files: [],
          references: [
            {
              path: './tsconfig.lib.dts.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).rejects.toMatchObject({
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed,
            filePath: 'packages/pkg/tsconfig.json',
            title:
              'Invalid solution membership target packages/pkg/tsconfig.lib.dts.json',
          }),
        ]),
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects single-environment directories that keep a scoped local config', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.json': JSON.stringify({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
        'packages/pkg/tsconfig.lib.json': JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      }),
    );

    try {
      const result = await collectTypedProofFindings(fixture.config);
      const finding = requireProofFinding(
        result.findings,
        LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
      );

      expect(result.passed).toBe(false);
      expect(finding).toMatchObject({
        code: LIMINA_CHECK_ISSUE_CODES.proofDefaultTsconfigInvalid,
        facts: {
          defaultConfigPath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
          ),
          directoryPath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg'),
          ),
          environmentConfigPaths: [
            toPortablePath(
              path.join(fixture.rootDir, 'packages/pkg/tsconfig.lib.json'),
            ),
          ],
          kind: 'environment-layout',
          violation: 'single-environment-uses-named-config',
        },
        task: 'proof:check',
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert duplicate same-family checker build owners', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/tsconfig.alt.dts.json': JSON.stringify({
          extends: './tsconfig.json',
          compilerOptions: {
            composite: true,
            declaration: true,
            emitDeclarationOnly: true,
            noEmit: false,
            outDir: './.tsbuild',
            rootDir: 'src',
            tsBuildInfoFile: './.tsbuild/alt.tsbuildinfo',
          },
        }),
        'tsconfig.alt.build.json': JSON.stringify({
          files: [],
          references: [
            {
              path: './packages/pkg/tsconfig.alt.dts.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                include: ['tsconfig.json'],
              },
              tsgo: {
                include: ['tsconfig.alt.json'],
              },
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects incompatible declared constraints across nested solutions', async () => {
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.test.dts.json': JSON.stringify({
        extends: './tsconfig.test.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild',
          tsBuildInfoFile: './.tsbuild/test.tsbuildinfo',
        },
      }),
      'packages/pkg/tsconfig.test.json': JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/tsconfig.sfc.json': JSON.stringify({
        extends: './tsconfig.test.json',
      }),
      'packages/pkg/tsconfig.sfc.dts.json': JSON.stringify({
        extends: './tsconfig.sfc.json',
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          noEmit: false,
          outDir: './.tsbuild',
          tsBuildInfoFile: './.tsbuild/vue.tsbuildinfo',
        },
      }),
      'packages/pkg/tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
      'tsconfig.build.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/pkg/tsconfig.test.dts.json',
          },
        ],
      }),
    });

    try {
      const config: ResolvedLiminaConfig = {
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          checkers: {
            tsc: {
              include: ['tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/pkg/tsconfig.json'],
            },
          },
        },
      };
      await expect(
        prepareAndMaterializeGeneratedTsconfigGraph(config),
      ).rejects.toThrow(
        /Checker ownership conflict[\s\S]*checker: tsc[\s\S]*checker: vue-tsc/u,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports missing configured checker entry configs', async () => {
    const fixture = await createFixture(createPassingFiles());

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              ...(typeof fixture.config.scope?.checkers === 'object' &&
                fixture.config.scope.checkers),
              'vue-tsc': {
                include: ['packages/pkg/tsconfig.missing.json'],
              },
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports source files outside checker entries and allowlist coverage', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/uncovered.ts': 'export const uncovered = 1;\n',
      }),
    );

    try {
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
          sourcePath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/fixtures/uncovered.ts'),
          ),
        },
        filePath: toPortablePath(
          path.join(fixture.rootDir, 'packages/pkg/fixtures/uncovered.ts'),
        ),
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports fixed default source extensions outside checker coverage', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/config.mjs': `export default {};
`,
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
    );

    try {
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
      expect(issueFiles).not.toContain('packages/pkg/fixtures/config.mjs');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/data.json');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/ignored.cjs');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/ignored.js');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/ignored.jsx');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/ignored.svelte');
      expect(issueFiles).not.toContain('packages/pkg/fixtures/ignored.vue');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('reports Vue and Svelte files outside an explicit Astro owner observation set', async () => {
    const fixture = await createFixture({
      'packages/app/src/component.svelte': '<h1>Svelte</h1>\n',
      'packages/app/src/component.vue': '<template><h1>Vue</h1></template>\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/src/page.astro': '<h1>Astro</h1>\n',
      'packages/app/.astro/types.d.ts': 'declare module "astro:content" {}\n',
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
    });

    try {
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
      const config: ResolvedLiminaConfig = {
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          checkers: {
            astro: {
              include: ['packages/app/tsconfig.json'],
            },
          },
          source: {
            include: ['packages/app/src/**/*'],
          },
        },
      };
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
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it('expands source include default token exactly like omitted source include at runtime', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/config.mjs': `export default {};
`,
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
    );

    try {
      const omitted = await collectProofIssues(fixture.config);
      const ellipsis = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          source: {
            include: ['...'],
          },
        },
      });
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
      expect(ellipsisFiles).not.toContain('packages/pkg/fixtures/config.mjs');
      expect(ellipsisFiles).not.toContain('packages/pkg/fixtures/data.json');
      expect(ellipsisFiles).not.toContain(
        'packages/pkg/fixtures/ignored.svelte',
      );
      expect(ellipsisFiles).not.toContain('packages/pkg/fixtures/ignored.vue');
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses root gitignore patterns in the default source exclude', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
        'ignored-default/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/keep.ts': 'export const keep = 1;\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['ignored-default/*.ts'],
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain('ignored-default/keep.ts');
      expect(output).not.toContain('ignored-default/hidden.ts');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('expands source exclude default token exactly like omitted source exclude at runtime', async () => {
    const includedPaths = [
      'packages/pkg/src/**/*.ts',
      'bower_components/**/*.ts',
      'ignored-default/*.ts',
      'jspm_packages/**/*.ts',
      'node_modules/**/*.ts',
      'packages/pkg/dist/**/*.ts',
      'packages/other/dist/**/*.ts',
    ];
    const fixture = await createFixture(
      createPassingFiles({
        '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
        'bower_components/uncovered.ts': 'export const value = 1;\n',
        'ignored-default/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/keep.ts': 'export const keep = 1;\n',
        'jspm_packages/uncovered.ts': 'export const value = 1;\n',
        'node_modules/uncovered.ts': 'export const value = 1;\n',
        'packages/other/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: {
              outDir: 'dist',
            },
          },
        }),
      }),
    );

    try {
      const omitted = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          source: {
            include: includedPaths,
          },
        },
      });
      const ellipsis = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          source: {
            exclude: ['...'],
            include: includedPaths,
          },
        },
      });
      const ellipsisFiles = collectUncoveredSourceIssueFiles(ellipsis.issues);

      expect(omitted.passed).toBe(false);
      expect(ellipsis.passed).toBe(false);
      expect(ellipsisFiles).toEqual(
        collectUncoveredSourceIssueFiles(omitted.issues),
      );
      expect(ellipsisFiles).toEqual(
        expect.arrayContaining([
          'ignored-default/keep.ts',
          'packages/other/dist/uncovered.ts',
        ]),
      );
      expect(ellipsisFiles).not.toContain('bower_components/uncovered.ts');
      expect(ellipsisFiles).not.toContain('ignored-default/hidden.ts');
      expect(ellipsisFiles).not.toContain('jspm_packages/uncovered.ts');
      expect(ellipsisFiles).not.toContain('node_modules/uncovered.ts');
      expect(ellipsisFiles).not.toContain('packages/pkg/dist/uncovered.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not use default source excludes when source exclude is configured without default token', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        '.gitignore': 'ignored-default/*.ts\n',
        'bower_components/uncovered.ts': 'export const value = 1;\n',
        'custom-ignore/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/hidden.ts': 'export const hidden = 1;\n',
        'jspm_packages/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: {
              outDir: 'dist',
            },
          },
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              exclude: ['custom-ignore/**'],
              include: [
                'packages/pkg/src/**/*.ts',
                'bower_components/**/*.ts',
                'custom-ignore/**/*.ts',
                'ignored-default/*.ts',
                'jspm_packages/**/*.ts',
                'packages/pkg/dist/**/*.ts',
              ],
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain('bower_components/uncovered.ts');
      expect(output).toContain('ignored-default/hidden.ts');
      expect(output).toContain('jspm_packages/uncovered.ts');
      expect(output).toContain('packages/pkg/dist/uncovered.ts');
      expect(output).not.toContain('custom-ignore/hidden.ts');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('expands default source exclude bundle when source exclude includes default token', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        '.gitignore': 'ignored-default/*.ts\n!ignored-default/keep.ts\n',
        'custom-ignore/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/hidden.ts': 'export const hidden = 1;\n',
        'ignored-default/keep.ts': 'export const keep = 1;\n',
        'node_modules/uncovered.ts': 'export const value = 1;\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              exclude: ['...', 'custom-ignore/**'],
              include: [
                'packages/pkg/src/**/*.ts',
                'custom-ignore/**/*.ts',
                'ignored-default/*.ts',
                'node_modules/**/*.ts',
              ],
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain('ignored-default/keep.ts');
      expect(output).not.toContain('custom-ignore/hidden.ts');
      expect(output).not.toContain('ignored-default/hidden.ts');
      expect(output).not.toContain('node_modules/uncovered.ts');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('normalizes source exclude directory shorthands after default token expansion', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              exclude: ['...', 'fixtures'],
              include: [
                'packages/pkg/src/**/*.ts',
                'packages/pkg/fixtures/**/*.ts',
              ],
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('applies dependency and explicit output source excludes when source exclude is omitted', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'bower_components/uncovered.ts': 'export const value = 1;\n',
        'coverage/uncovered.ts': 'export const value = 1;\n',
        'dist/uncovered.ts': 'export const value = 1;\n',
        'jspm_packages/uncovered.ts': 'export const value = 1;\n',
        'node_modules/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/dist/uncovered.ts': 'export const value = 1;\n',
        'packages/pkg/tsconfig.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: {
              outDir: 'dist',
            },
          },
        }),
      }),
    );

    try {
      const result = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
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
        },
      });
      const issueFiles = collectUncoveredSourceIssueFiles(result.issues);

      expect(result.passed).toBe(false);
      expect(issueFiles).toEqual(
        expect.arrayContaining(['coverage/uncovered.ts', 'dist/uncovered.ts']),
      );
      expect(issueFiles).not.toContain('bower_components/uncovered.ts');
      expect(issueFiles).not.toContain('jspm_packages/uncovered.ts');
      expect(issueFiles).not.toContain('node_modules/uncovered.ts');
      expect(issueFiles).not.toContain('packages/pkg/dist/uncovered.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports tsconfig-covered files outside the configured source boundary', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/covered.ts': 'export const covered = 1;\n',
        'packages/pkg/tsconfig.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts', 'fixtures/**/*.ts'],
        }),
      }),
    );
    const config = {
      ...fixture.config,
      scope: {
        regions: fixture.config.scope?.regions,
        ...fixture.config.scope,
        source: {
          include: ['packages/pkg/src/**/*.ts'],
        },
      },
    };

    try {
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
          sourcePath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/fixtures/covered.ts'),
          ),
          packageManifestPath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/package.json'),
          ),
          packageName: '@fixture/pkg',
          packageRoot: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg'),
          ),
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
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Typecheck proof source boundary does not match tsconfig coverage',
      );
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'packages/pkg/fixtures/covered.ts',
      );
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'scope.source and tsconfig*.json coverage describe different module sets',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('accepts JavaScript files included by the checker parsed project', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tools/eslint.config.mjs': `export default [];
`,
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            allowJs: true,
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['eslint.config.mjs'],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['packages/pkg/src/**/*.ts', 'tools/eslint.config.mjs'],
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not govern MJS files by default', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tools/eslint.config.mjs': `export default [];
`,
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports checker-covered MJS files outside the default source boundary', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'tools/eslint.config.mjs': `export default [];
`,
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            allowJs: true,
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['eslint.config.mjs'],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain(
        'Typecheck proof source boundary does not match tsconfig coverage',
      );
      expect(output).toContain('tools/eslint.config.mjs');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reports JavaScript config files outside checker and allowlist coverage', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'eslint.config.mjs': `export default [];
`,
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['packages/pkg/src/**/*.ts', 'eslint.config.mjs'],
            },
          },
        }),
      ).resolves.toBe(false);
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Source file is not covered by typecheck proof',
      );
      expect(errorSpy.mock.calls.join('\n')).toContain('eslint.config.mjs');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('uses explicit source include as the complete source boundary', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'docs/page.md': '# page\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['docs/*.md'],
            },
          },
        }),
      ).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not let source include pull files from nested workspace regions', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixture/pnpm-workspace.yaml': 'packages: []\n',
        'packages/pkg/fixture/src/uncovered.ts': 'export const value = 1;\n',
      }),
    );

    try {
      const result = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          source: {
            include: [
              'packages/pkg/src/**/*.ts',
              'packages/pkg/fixture/**/*.ts',
            ],
          },
        },
      });

      expect(result.passed).toBe(true);
      expect(collectUncoveredSourceIssueFiles(result.issues)).not.toContain(
        'packages/pkg/fixture/src/uncovered.ts',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('governs root source files when the root package is activated', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'random/unowned.ts': 'export const value = 1;\n',
      }),
    );

    try {
      const result = await collectProofIssues(fixture.config);

      expect(result.passed).toBe(false);
      expect(collectUncoveredSourceIssueFiles(result.issues)).toContain(
        'random/unowned.ts',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not govern root source files when the current package set excludes the root package', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'random/unowned.ts': 'export const value = 1;\n',
      }),
    );

    try {
      const sourceFiles = await collectExpectedSourceFiles(
        fixture.config,
        createCheckerGraphCoverageProofGeneratedGraph(fixture.rootDir),
        await collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            {
              directory: path.join(fixture.rootDir, 'packages/pkg'),
              manifest: {
                name: '@fixture/pkg',
                private: true,
              },
              name: '@fixture/pkg',
            },
          ],
        }),
      );

      expect(
        [...sourceFiles].map((filePath) =>
          path.relative(fixture.rootDir, filePath),
        ),
      ).not.toContain('random/unowned.ts');
    } finally {
      await fixture.cleanup();
    }
  });

  it('filters external island candidates with ../ selectors without applying root .gitignore', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        '.gitignore': '**/*.ts\n',
      }),
    );
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-proof-external-'),
    );
    const externalRoot = await realpath(temporaryDirectory);
    const externalSourcePath = path.join(externalRoot, 'src/index.ts');
    await writeText(
      path.join(externalRoot, 'package.json'),
      stringifyConfig({ name: '@fixture/external', private: true }),
    );
    await writeText(externalSourcePath, 'export const value = 1;\n');
    const externalPattern = `${path
      .relative(fixture.rootDir, externalRoot)
      .split(path.sep)
      .join('/')}/src/**/*.ts`;
    const config: ResolvedLiminaConfig = {
      ...fixture.config,
      scope: {
        regions: fixture.config.scope?.regions,
        ...fixture.config.scope,
        source: { include: [externalPattern] },
      },
    };

    try {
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

      expect(sourceFiles.has(toPortablePath(externalSourcePath))).toBe(true);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('keeps explicit root source include inside the activated root package', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'random/unowned.ts': 'export const value = 1;\n',
      }),
    );

    try {
      const result = await collectProofIssues({
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          source: {
            include: ['random/**/*.ts'],
          },
        },
      });

      expect(result.passed).toBe(false);
      expect(collectUncoveredSourceIssueFiles(result.issues)).toContain(
        'random/unowned.ts',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses explicit JSON source include as a replacement boundary', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['**/*.json'],
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain('packages/pkg/fixtures/data.json');
      expect(output).toContain('packages/pkg/src/index.ts');
      expect(output).toContain(
        'Typecheck proof source boundary does not match tsconfig coverage',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('expands default source include when source include contains default token', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/config.mjs': `export default {};
`,
        'packages/pkg/fixtures/data.json': JSON.stringify({ ok: true }),
        'packages/pkg/fixtures/uncovered.ts': 'export const value = 1;\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['...', '**/*.json', '**/*.mjs'],
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain('packages/pkg/fixtures/config.mjs');
      expect(output).toContain('packages/pkg/fixtures/data.json');
      expect(output).toContain('packages/pkg/fixtures/uncovered.ts');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reports allowlist entries outside the configured source boundary', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/ignored.md': 'not part of source proof\n',
      }),
    );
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

    try {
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
          resolvedPath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/fixtures/ignored.md'),
          ),
          ruleIndex: 0,
          sourcePath: toPortablePath(
            path.join(fixture.rootDir, 'packages/pkg/fixtures/ignored.md'),
          ),
          violation: 'outside-source-boundary',
        },
        task: 'proof:check',
      });

      await expect(isRunProofCheck(config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts source files covered by the proof allowlist', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'packages/pkg/fixtures/allowed.ts': 'export const allowed = 1;\n',
      }),
    );
    const onStats = vi.fn<(stats: LiminaCheckRunTaskStats) => void>();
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
    const progress = createTaskProgressReporter(flow.tree('proof check'));

    try {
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports checker-covered Vue source files outside the default source boundary', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        'tools/covered.vue':
          '<script setup lang="ts">const value = 1;</script>\n',
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['covered.vue'],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
                include: ['packages/pkg/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['tools/tsconfig.json'],
              },
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain(
        'Typecheck proof source boundary does not match tsconfig coverage',
      );
      expect(output).toContain('tools/covered.vue');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('does not include unchecked Vue files in the default source boundary', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tools/covered.ts': 'export const value = 1;\n',
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['covered.ts'],
        }),
        'tools/uncovered.vue':
          '<script setup lang="ts">const value = 2;</script>\n',
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
                include: ['packages/pkg/tsconfig.json'],
              },
              'vue-tsc': {
                include: ['tools/tsconfig.json'],
              },
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([0, 1])(
    'accepts governed Vue coverage with the provider generation %s',
    async (generation) => {
      const fixture = await createFixture(
        createPassingFiles({
          'tools/covered.vue':
            '<script setup lang="ts">const value = 1;</script>\n',
          'tools/tsconfig.json': JSON.stringify({
            compilerOptions: {
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              target: 'ES2023',
              types: [],
            },
            include: ['covered.vue'],
          }),
        }),
      );

      const config: ResolvedLiminaConfig = {
        ...fixture.config,
        scope: {
          regions: fixture.config.scope?.regions,
          ...fixture.config.scope,
          checkers: {
            tsc: {
              exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
              include: ['packages/pkg/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['tools/tsconfig.json'],
            },
          },
          source: {
            include: ['...', '**/*.vue'],
          },
        },
      };
      const preflight = new LiminaPreflightManager({ config });
      try {
        if (generation > 0)
          createPreflightGenerationController(preflight).startNextGeneration();
        expect(preflight.providers.projectConfigs.generation).toBe(generation);
        await expect(isRunProofCheck(config, { preflight })).resolves.toBe(
          true,
        );
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('reports checker-covered Svelte source files outside the default source boundary', async () => {
    const errorSpy = vi
      .spyOn(ProofLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture(
      createPassingFiles({
        ...svelteCheckerPeerFiles,
        'tools/anchor.ts': 'export {};\n',
        'tools/covered.svelte': '<script>const value = 1;</script>\n',
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['anchor.ts', 'covered.svelte'],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
                include: ['packages/pkg/tsconfig.json'],
              },
              'svelte-check': {
                include: ['tools/tsconfig.json'],
              },
            },
          },
        }),
      ).resolves.toBe(false);
      const output = errorSpy.mock.calls.join('\n');

      expect(output).toContain(
        'Typecheck proof source boundary does not match tsconfig coverage',
      );
      expect(output).toContain('tools/covered.svelte');
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('accepts Svelte source files when source include expands defaults and Svelte glob', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        ...svelteCheckerPeerFiles,
        'tools/anchor.ts': 'export {};\n',
        'tools/covered.svelte': '<script>const value = 1;</script>\n',
        'tools/tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['anchor.ts', 'covered.svelte'],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                exclude: ['**/tsconfig*.dts.json', '**/tsconfig*.build.json'],
                include: ['packages/pkg/tsconfig.json'],
              },
              'svelte-check': {
                include: ['tools/tsconfig.json'],
              },
            },
            source: {
              include: ['...', '**/*.svelte'],
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not require coverage for excluded config json files', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'package.json': JSON.stringify({
          name: 'fixture',
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            source: {
              include: ['packages/pkg/src/**/*.ts', 'package.json'],
              exclude: ['package.json'],
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not require a shared typecheck root config', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects project references in source typecheck leaf configs', async () => {
    const fixture = await createFixture({
      'packages/dep/src/index.ts': 'export const depValue = 1;\n',
      'packages/dep/tsconfig.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': JSON.stringify({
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
      'packages/pkg/tsconfig.lib.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
        references: [
          {
            path: '../dep/tsconfig.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.test.json': JSON.stringify({
        compilerOptions: {
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*.ts'],
      }),
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          {
            path: './packages/dep/tsconfig.json',
          },
          {
            path: './packages/pkg/tsconfig.json',
          },
        ],
      }),
    });

    try {
      await expect(isRunProofCheck(fixture.config)).rejects.toThrow(
        'Source typecheck config declares project references',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts solution-style default tsconfig references', async () => {
    const fixture = await createFixture(createPassingFiles());

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects default typecheck tsconfig files with empty references', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'root.ts': 'export const rootValue = 1;\n',
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            lib: ['ES2023'],
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['root.ts'],
          references: [],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).rejects.toThrow(
        'Source typecheck config declares project references',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts semantic solutions with non-source-owning compiler options', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            strict: true,
          },
          files: [],
          references: [
            {
              path: './packages/pkg/tsconfig.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects implicitRefs on solution-style tsconfig aggregators', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.json': JSON.stringify({
          files: [],
          liminaOptions: {
            implicitRefs: [
              {
                path: './packages/pkg/tsconfig.json',
                reason: 'Aggregators do not own source files.',
              },
            ],
          },
          references: [
            {
              path: './packages/pkg/tsconfig.json',
            },
          ],
        }),
      }),
    );

    try {
      await expect(isRunProofCheck(fixture.config)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('ignores inert shared graph root build configs', async () => {
    const fixture = await createFixture(
      createPassingFiles({
        'tsconfig.custom.build.json': JSON.stringify({
          files: [],
          references: [
            {
              path: './packages/pkg/tsconfig.lib.dts.json',
            },
          ],
        }),
        'tsconfig.build.json': JSON.stringify({
          files: [],
          references: [],
        }),
      }),
    );

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts a direct graph-capable checker entry', async () => {
    const fixture = await createFixture(createPassingFiles());

    try {
      await expect(
        isRunProofCheck({
          ...fixture.config,
          scope: {
            regions: fixture.config.scope?.regions,
            ...fixture.config.scope,
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
      ).resolves.toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });
});
