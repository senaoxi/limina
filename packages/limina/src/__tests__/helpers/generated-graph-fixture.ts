import type {
  CheckerConfigMode,
  ResolvedLiminaConfig,
  SourceCheckConfig,
} from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { createImportAnalysisContext } from '#core/import-graph/context';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';
import { expect, vi } from 'vitest';
import {
  createTemporaryDirectory,
  stringifyConfig as json,
  writeFiles,
} from './fixture-files';
import { createFixtureToolchain } from './fixture-toolchain';
import { prepareAndMaterializeGeneratedTsconfigGraph as prepareGeneratedTsconfigGraph } from './generated-graph';
import { withFixtureGovernanceRoot } from './governance-root';
import { createFixturePathResolver } from './path';

export const execFileAsync = promisify(execFile);
export const requireFromTest = createRequire(import.meta.url);

export const {
  resolveInstalledPackageRoot,
  linkInstalledPackage,
  linkAstroToolchain,
  linkVueToolchain,
} = createFixtureToolchain(requireFromTest);

export async function createFixture(
  files: Record<string, string>,
  options: {
    astroToolchain?: boolean;
    source?: SourceCheckConfig;
    svelteCompiler?: boolean;
    svelteTransform?: boolean;
  } = {},
) {
  const rootDirectory = await createTemporaryDirectory(
    'limina-generated-graph-',
  );
  const hasAstro = Object.keys(files).some((filePath) =>
    filePath.endsWith('.astro'),
  );
  const hasSvelte = Object.keys(files).some((filePath) =>
    filePath.endsWith('.svelte'),
  );
  const fixtureFiles = {
    'package.json': json({
      dependencies: hasAstro
        ? readAstroTestToolchain(requireFromTest).dependencies
        : undefined,
      name: 'root',
      private: true,
    }),
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  };

  await writeFiles(rootDirectory, fixtureFiles);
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

  const config = withFixtureGovernanceRoot({
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
    regions: { checkers: { tsc: { include: ['packages/**/tsconfig.json'] } } },
    ...(options.source !== undefined && { source: options.source }),
  });
  function withCheckers(checkers: CheckerConfigMode): ResolvedLiminaConfig {
    return { ...config, regions: { scope: config.regions?.scope, checkers } };
  }
  return {
    config,
    rootDir: rootDirectory,
    path: createFixturePathResolver(rootDirectory),
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    withCheckers,
    prepare(
      checkers?: CheckerConfigMode,
      options?: Parameters<typeof prepareGeneratedTsconfigGraph>[1],
    ) {
      return prepareGeneratedTsconfigGraph(
        checkers === undefined ? config : withCheckers(checkers),
        options,
      );
    },
  };
}

export async function withFixture<T>(
  files: Record<string, string>,
  run: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<T>,
  options?: Parameters<typeof createFixture>[1],
): Promise<T> {
  const fixture = await createFixture(files, options);
  try {
    return await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

export const STANDARD_COMPILER_OPTIONS = {
  module: 'ESNext',
  moduleResolution: 'bundler',
  strict: true,
  target: 'ES2023',
  types: [] as string[],
};

export function tsConfig(
  include: string[],
  compilerOptions?: Record<string, unknown>,
): string {
  return json({
    compilerOptions: compilerOptions
      ? { ...STANDARD_COMPILER_OPTIONS, ...compilerOptions }
      : STANDARD_COMPILER_OPTIONS,
    include,
  });
}

export const bundlerOptions = {
  module: 'ESNext',
  moduleResolution: 'Bundler',
  types: [],
};

export const compositeOptions = {
  composite: true,
  target: 'ES2022',
  ...bundlerOptions,
};

export function filesConfig(
  files: string[],
  compilerOptions: Record<string, unknown>,
): string {
  return json({ compilerOptions, files });
}

export function generatedBuildConfigs(
  graph: GeneratedTsconfigGraphResult,
  source: string,
) {
  return [
    graph.sourceToDts.get('tsc')!.get(source)!,
    graph.configToOutputBuild.get('tsc')!.get(source)!.path,
  ];
}

export function edgePairs(graph: GeneratedTsconfigGraphResult) {
  return graph.dependencyEdges.map((edge) => [
    edge.fromConfigPath,
    edge.toConfigPath,
  ]);
}

export function runCheckerBuild(
  cwd: string,
  configPath: string,
  bin = requireFromTest.resolve('typescript/bin/tsc'),
) {
  return execFileAsync(
    process.execPath,
    [bin, '-b', configPath, '--pretty', 'false'],
    { cwd },
  );
}

export function createSpiedImportAnalysis() {
  const base = createImportAnalysisContext();
  const resolveSupplementalImport = vi.fn(base.resolveSupplementalImport!);
  return {
    context: { ...base, resolveSupplementalImport },
    resolveSupplementalImport,
  };
}

export async function readAppReferences(
  rootDirectory: string,
  checkerName = 'tsc',
): Promise<{ path: string }[]> {
  const generatedConfig = JSON.parse(
    await readFile(
      path.join(
        rootDirectory,
        `.limina/tsconfig/checkers/${checkerName}/projects/packages/app/tsconfig.dts.json`,
      ),
      'utf8',
    ),
  ) as { references?: { path: string }[] };
  return generatedConfig.references ?? [];
}

export const examplePackageJson = json({
  name: '@example/pkg',
  private: true,
});

export function parseGeneratedProject(
  configPath: string,
  overrides: ts.CompilerOptions = {},
): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, overrides, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      );
    },
  })!;
  expect(parsed.errors).toEqual([]);
  return parsed;
}

export function generatedDeclaration(
  project: ts.ParsedCommandLine,
  source: string,
): string {
  const declarations = ts
    .getOutputFileNames(project, source, !ts.sys.useCaseSensitiveFileNames)
    .filter((file) => /\.d\.[cm]?ts$/.test(file));
  expect(declarations).toHaveLength(1);
  return normalizeAbsolutePath(declarations[0]!);
}

export async function buildGeneratedProject(
  root: string,
  configPath: string,
  project: ts.ParsedCommandLine,
): Promise<string[]> {
  try {
    await runCheckerBuild(root, configPath);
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

export function directGeneratedReferences(
  project: ts.ParsedCommandLine,
): string[] {
  return (project.projectReferences ?? [])
    .map(({ path: referencePath }) => normalizeAbsolutePath(referencePath))
    .sort(compareCodeUnits);
}

export async function readGeneratedIndexDeclaration(
  rootDirectory: string,
): Promise<string> {
  const matches = (await readdir(rootDirectory, { recursive: true })).filter(
    (filePath) => path.basename(filePath) === 'index.d.ts',
  );
  expect(matches).toHaveLength(1);
  return readFile(path.join(rootDirectory, matches[0]!), 'utf8');
}

export async function linkWorkspacePackage(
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
