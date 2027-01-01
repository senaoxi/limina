import type { ResolvedLiminaConfig } from '#config/runner';
import { type AnalysisProviderSet, createAnalysisProviders } from '#core';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { nativeAnalysisContexts } from '../core/build-graph/native-analysis-payload';
import { collectProofInputs } from '../governance/proof-inputs';
import { runPipeline } from '../pipeline/runner';
import { LiminaPreflightManager } from '../preflight';
import { createSourceCheckState } from '../source-check/run-state';
import {
  createTemporaryDirectory,
  stringifyConfig as stringifyJson,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder } from './helpers/metrics';
import { createFixturePathResolver } from './helpers/path';

const requireFromTest = createRequire(import.meta.url);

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

async function linkInstalledPackage(options: {
  installedName: string;
  packageName: string;
  rootDir: string;
}): Promise<void> {
  const readPackageName = (manifestPath: string): string | undefined => {
    try {
      return (
        JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }
      ).name;
    } catch {
      return undefined;
    }
  };
  let packageRoot: string | undefined;
  try {
    const manifestPath = requireFromTest.resolve(
      `${options.installedName}/package.json`,
    );
    if (readPackageName(manifestPath) === options.packageName) {
      packageRoot = path.dirname(manifestPath);
    }
  } catch {
    // Some supported checker packages hide package.json behind exports.
  }
  let directory = path.dirname(requireFromTest.resolve(options.installedName));
  while (packageRoot === undefined) {
    if (
      readPackageName(path.join(directory, 'package.json')) ===
      options.packageName
    ) {
      packageRoot = directory;
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(
        `Unable to find ${options.packageName} for ${options.installedName}.`,
      );
    }
    directory = parent;
  }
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

async function linkFrameworkToolchains(
  packageRootDirectory: string,
): Promise<void> {
  await Promise.all([
    linkInstalledPackage({
      installedName: '@astrojs/check',
      packageName: '@astrojs/check',
      rootDir: packageRootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'astro',
      packageName: 'astro',
      rootDir: packageRootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'svelte-v4-min',
      packageName: 'svelte',
      rootDir: packageRootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'svelte2tsx',
      packageName: 'svelte2tsx',
      rootDir: packageRootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'typescript',
      packageName: 'typescript',
      rootDir: packageRootDirectory,
    }),
  ]);
}

async function createCoreFixture(): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  core: AnalysisProviderSet;
  rootDir: string;
}> {
  const rootDirectory = await createTemporaryDirectory('limina-core-');
  const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
    regions: {
      checkers: {
        tsc: {
          include: ['packages/a/tsconfig.json'],
        },
      },
    },
  });

  await writeText(
    config.configPath,
    `export default {};
`,
  );
  await writeText(
    path.join(rootDirectory, 'pnpm-workspace.yaml'),
    "packages:\n  - 'packages/*'\n",
  );
  await writeText(
    path.join(rootDirectory, 'package.json'),
    stringifyJson({
      name: 'fixture',
      private: true,
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/a/package.json'),
    stringifyJson({
      dependencies: {
        ...readAstroTestToolchain(requireFromTest).dependencies,
        svelte: '4.0.0',
      },
      name: '@fixture/a',
      version: '1.0.0',
    }),
  );
  await linkFrameworkToolchains(path.join(rootDirectory, 'packages/a'));
  await writeText(
    path.join(rootDirectory, 'packages/a/tsconfig.json'),
    stringifyJson({
      files: [],
      references: [{ path: './tsconfig.lib.json' }],
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/a/tsconfig.lib.json'),
    stringifyJson({
      compilerOptions: buildCompilerOptions,
      include: ['src/**/*.ts'],
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/a/src/index.ts'),
    "import './dep';\nexport const value = 1;\n",
  );
  await writeText(
    path.join(rootDirectory, 'packages/a/src/dep.ts'),
    'export const dep = 1;\n',
  );

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config,
    core: createAnalysisProviders(config),
    rootDir: rootDirectory,
  };
}

describe('AnalysisProviderSet', () => {
  it('defers Native compiler collection until after the Svelte route probe', async () => {
    const fixture = await createCoreFixture();

    try {
      await expect(
        fixture.core.buildGraph.canExcludeSvelteCheckProjects(),
      ).resolves.toBe(true);
      expect(
        fixture.core.projectDependencies.nativeObservations,
      ).toBeUndefined();

      await expect(
        fixture.core.buildGraph.hasSvelteCheckProjects(),
      ).resolves.toBe(false);
      expect(
        fixture.core.projectDependencies.nativeObservations
          ?.contexts()
          .map((context) => context.authority.phase)
          .toArray(),
      ).toEqual(['locked']);

      const graph = await fixture.core.buildGraph.getGraph();
      expect(graph.checkers.map((checker) => checker.name)).toEqual(['tsc']);
      expect(
        graph.dependencyAnalysis?.nativeEvidence
          ?.flatMap(nativeAnalysisContexts)
          .map((context) => context.authority.phase),
      ).toEqual(['locked']);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps graph analysis read-only until explicit preparation', async () => {
    const fixture = await createCoreFixture();
    const generatedDirectory = path.join(fixture.rootDir, '.limina');

    try {
      const analysis = await fixture.core.buildGraph.getGraph();

      expect(analysis.changed).toBe(true);
      expect(existsSync(generatedDirectory)).toBe(false);

      const manager = new LiminaPreflightManager({
        config: fixture.config,
        providers: fixture.core,
      });
      try {
        const receipt = await manager.ensureGeneratedArtifactsMaterialized();
        expect(receipt.graph).toBe(analysis);
        expect(existsSync(generatedDirectory)).toBe(true);
      } finally {
        manager.dispose();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('scopes import records to a provider generation', async () => {
    const fixture = await createCoreFixture();
    const file = createFixturePathResolver(fixture.rootDir);
    const filePath = file('packages/a/src/index.ts');
    const specifiers = ({ imports }: AnalysisProviderSet) =>
      imports
        .collectImportsFromFile(filePath, fixture.rootDir)
        .map((record) => record.specifier);

    try {
      expect(specifiers(fixture.core)).toEqual(['./dep']);

      await writeText(filePath, "import './other';\nexport const value = 2;\n");
      await writeText(
        file('packages/a/src/other.ts'),
        'export const other = 1;\n',
      );

      expect(specifiers(fixture.core)).toEqual(['./dep']);

      const nextGeneration = createAnalysisProviders(fixture.config);
      try {
        expect(specifiers(nextGeneration)).toEqual(['./other']);
      } finally {
        nextGeneration.dispose();
      }
    } finally {
      fixture.core.dispose();
      await fixture.cleanup();
    }
  });

  it('resolves a source import within its owning library project', async () => {
    const fixture = await createCoreFixture();
    const file = createFixturePathResolver(fixture.rootDir);
    const projectPath = file('packages/a/tsconfig.lib.json');
    const filePath = file('packages/a/src/index.ts');
    const preflight = new LiminaPreflightManager({
      config: fixture.config,
      providers: fixture.core,
    });

    try {
      const project = await fixture.core.tsconfig.getProject(projectPath);
      expect(project.configPath).toBe(projectPath);
      expect(project.fileNames).toContain(filePath);
      expect(project.ownedFileNames).toContain(filePath);
      expect(project.resolverConfigPath).toBe(projectPath);

      const route = await preflight.ensureSourceGraphProjectExtensions();
      const { entries, projectFacts } =
        await preflight.ensureSourceGovernanceFacts(route);
      expect(entries).toHaveLength(1);
      const [entry] = entries;
      expect(entry!.sourceConfigPath).toBe(projectPath);
      const runtime = projectFacts.get(entry!.project.configPath)!.runtime;
      expect(runtime.failures).toEqual([]);
      expect(runtime.dependencies).toMatchObject([
        {
          importRecord: { filePath, specifier: './dep' },
          resolvedFilePath: file('packages/a/src/dep.ts'),
        },
      ]);
    } finally {
      preflight.dispose();
      await fixture.cleanup();
    }
  });

  it('keeps the package root and owned files of the named library config', async () => {
    const fixture = await createCoreFixture();
    const file = createFixturePathResolver(fixture.rootDir);

    try {
      const graph = await fixture.core.buildGraph.getGraph();
      const unit = graph.governedSources
        .get('tsc')
        ?.get(file('packages/a/tsconfig.lib.json'));

      expect(unit?.packageRootDir).toBe(file('packages/a'));
      expect(unit?.ownedFileNames).toContain(file('packages/a/src/index.ts'));
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps frozen Source membership per named config when a companion glob overlaps', async () => {
    const fixture = await createCoreFixture();
    const file = createFixturePathResolver(fixture.rootDir);
    const libraryConfig = file('packages/a/tsconfig.lib.json');
    const testConfig = file('packages/a/tsconfig.test.json');
    const sharedDirectory = 'shared/**/*';
    try {
      await writeText(
        file('packages/a/tsconfig.json'),
        stringifyJson({
          files: [],
          references: [
            { path: './tsconfig.lib.json' },
            { path: './tsconfig.test.json' },
          ],
        }),
      );
      await writeText(
        libraryConfig,
        stringifyJson({
          compilerOptions: buildCompilerOptions,
          include: ['src/**/*.ts', sharedDirectory],
        }),
      );
      await writeText(
        testConfig,
        stringifyJson({
          compilerOptions: buildCompilerOptions,
          include: ['tests/**/*.ts', sharedDirectory],
        }),
      );
      const testRoot = file('packages/a/tests/sample.ts');
      await writeText(testRoot, 'export const sample = true;');
      await writeText(
        file('packages/a/shared/Ignored.vue'),
        '<template>Hello</template>',
      );

      const state = await createSourceCheckState(fixture.config, {
        preflight: new LiminaPreflightManager({
          config: fixture.config,
          providers: fixture.core,
        }),
      });
      const sources = new Map(
        state.sourceProjectEntries.map((entry) => [
          entry.project.resolverConfigPath,
          entry.fileNames,
        ]),
      );
      expect(sources.get(libraryConfig)).toEqual([
        file('packages/a/src/dep.ts'),
        file('packages/a/src/index.ts'),
      ]);
      expect(sources.get(testConfig)).toEqual([testRoot]);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const family of ['astro', 'svelte'] as const) {
    it(`governs pure .${family} sources across the graph, Source and Proof`, async () => {
      const fixture = await createCoreFixture();
      const fixturePath = createFixturePathResolver(fixture.rootDir);
      const sourceConfigPath = fixturePath('packages/a/tsconfig.lib.json');
      const sourceFilePath = fixturePath(`packages/a/src/App.${family}`);
      fixture.config.regions = {
        ...fixture.config.regions,
        checkers: {
          [family === 'astro' ? 'astro' : 'svelte-check']: {
            include: ['packages/a/tsconfig.json'],
          },
        },
      };
      await writeText(
        sourceConfigPath,
        stringifyJson({
          compilerOptions: buildCompilerOptions,
          include: [`src/**/*.${family}`],
        }),
      );
      await writeText(sourceFilePath, '<h1>Framework source</h1>\n');

      try {
        const graph = await fixture.core.buildGraph.getGraph();
        const checkerName = family === 'astro' ? 'astro' : 'svelte-check';
        const unit = graph.governedSources
          .get(checkerName)
          ?.get(sourceConfigPath);
        const projection = unit?.buildProjection;
        const projectedConfigPath =
          projection === undefined
            ? sourceConfigPath
            : 'buildConfigPath' in projection
              ? projection.buildConfigPath
              : projection.kind === 'framework-checker'
                ? sourceConfigPath
                : projection.dtsConfigPath;
        const sourceGraph =
          await fixture.core.tsconfig.getSourceGraphProjects();
        const sourceProject = sourceGraph.projects.find(
          (project) => project.configPath === projectedConfigPath,
        );
        const preflight = new LiminaPreflightManager({
          config: fixture.config,
          providers: fixture.core,
        });
        const sourceState = await createSourceCheckState(fixture.config, {
          preflight,
        });
        const { coverage } = await collectProofInputs(
          fixture.config,
          preflight,
          graph,
        );

        expect(unit?.packageRootDir).toBe(fixturePath('packages/a'));
        expect(unit?.ownedFileNames).toEqual([sourceFilePath]);
        expect(sourceProject?.ownedFileNames).toEqual([sourceFilePath]);
        expect(sourceProject?.resolverConfigPath).toBe(sourceConfigPath);
        expect(
          sourceState.sourceProjectEntries.find(
            (entry) => entry.project.configPath === projectedConfigPath,
          )?.fileNames,
        ).toEqual([sourceFilePath]);
        expect(coverage.files).toBeGreaterThan(0);
        expect(coverage.gaps.map((gap) => gap.file)).not.toContain(
          sourceFilePath,
        );
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it('shares one workspace path and lookup index within a provider generation', async () => {
    const fixture = await createCoreFixture();
    const metrics = createTestMetricsRecorder();
    const core = createAnalysisProviders(fixture.config, undefined, metrics);
    const filePath = path.join(fixture.rootDir, 'packages/a/src/index.ts');

    try {
      await core.buildGraph.getGraph();
      const pathIndex = await core.workspace.getPathIndex();
      const lookupIndex = await core.workspace.getLookupIndex();
      expect(await core.workspace.getPathIndex()).toBe(pathIndex);
      expect(await core.workspace.getLookupIndex()).toBe(lookupIndex);
      expect(lookupIndex.findOwnerForFile(filePath)).toMatchObject({
        name: '@fixture/a',
      });

      const preflight = new LiminaPreflightManager({
        config: fixture.config,
        metrics,
        providers: core,
      });
      expect(await preflight.ensureWorkspaceLookupIndex()).toBe(lookupIndex);
      expect(await preflight.ensureWorkspacePathIndex()).toBe(pathIndex);

      const snapshot = metrics.snapshot();
      const metricCount = (name: string, kind: string): number | undefined =>
        snapshot.find((metric) => metric.name === name && metric.kind === kind)
          ?.count;
      expect(metricCount('provider-cache-miss', 'workspace-path-index')).toBe(
        1,
      );
      expect(metricCount('provider-cache-miss', 'workspace-lookup-index')).toBe(
        1,
      );
      expect(
        metricCount('provider-cache-hit', 'workspace-path-index'),
      ).toBeGreaterThan(0);
      expect(
        metricCount('provider-cache-hit', 'workspace-lookup-index'),
      ).toBeGreaterThan(0);

      const nextGeneration = createAnalysisProviders(fixture.config);
      expect(await nextGeneration.workspace.getPathIndex()).not.toBe(pathIndex);
      expect(await nextGeneration.workspace.getLookupIndex()).not.toBe(
        lookupIndex,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('starts a new analysis generation after external commands', async () => {
    const fixture = await createCoreFixture();
    const preflight = new LiminaPreflightManager({
      config: fixture.config,
    });
    const initialProviders = preflight.providers;
    const initialRunId = preflight.run.id;
    fixture.config.pipelines = {
      demo: [
        {
          args: ['-e', 'process.exit(0)'],
          command: process.execPath,
          type: 'command',
        },
      ],
    };

    try {
      await expect(
        runPipeline(fixture.config, 'demo', {
          preflight,
        }),
      ).resolves.toBe(true);
      expect(preflight.run.generation).toBe('1');
      expect(preflight.run.id).not.toBe(initialRunId);
      expect(preflight.providers).not.toBe(initialProviders);
    } finally {
      await fixture.cleanup();
    }
  });
});
