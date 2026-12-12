import type { ResolvedCheckerConfig } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { toPosixPath, toRelativePath } from '#utils/path';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import { compareDependencyEdges } from './dependency-edge-order';
import type {
  GeneratedKnipPackageConfig,
  GeneratedKnipPackageDiagnostic,
} from './generated-knip';
import {
  createExecutionTargets,
  createOwnershipManifest,
} from './manifest-ownership';
import { generatedGraphManifestVersion } from './manifest-version';
import type {
  GeneratedBuildModule,
  GeneratedBuildModuleManifest,
  GeneratedDependencyEdge,
  GeneratedTsconfigGraphManifest,
  GovernedSourceUnit,
  SourceProject,
} from './types';

function toManifestPath(rootDirectory: string, filePath: string): string {
  return toPosixPath(toRelativePath(rootDirectory, filePath));
}

function sortedRecord<T>(entries: [string, T][]): Record<string, T> {
  return Object.fromEntries(
    entries.sort(([left], [right]) => compareCodeUnits(left, right)),
  );
}

function createBuildModuleRecord(
  rootDirectory: string,
  modules: ReadonlyMap<string, GeneratedBuildModule> | undefined,
): Record<string, GeneratedBuildModuleManifest> {
  if (modules === undefined) return {};
  return sortedRecord(
    [...modules].map(([sourceConfigPath, module]) => [
      toManifestPath(rootDirectory, sourceConfigPath),
      { kind: module.kind, path: toManifestPath(rootDirectory, module.path) },
    ]),
  );
}

function createManifestCheckers(
  options: Omit<ManifestInput, 'dependencyEdges'>,
): GeneratedTsconfigGraphManifest['checkers'] {
  const checkers: GeneratedTsconfigGraphManifest['checkers'] = {};
  const { rootDir } = options;
  const sortedCheckers = [...options.checkers].sort((left, right) =>
    compareCodeUnits(left.name, right.name),
  );
  for (const { name } of sortedCheckers) {
    const entry = options.checkerEntries.get(name);
    if (!entry) continue;
    const projects = options.projectsByChecker.get(name) ?? [];
    const sources = options.governedSourcesByChecker.get(name) ?? [];
    const pairs = projects.map(({ configPath, dtsConfigPath }) => ({
      source: toManifestPath(rootDir, configPath),
      dts: toManifestPath(rootDir, dtsConfigPath),
    }));
    checkers[name] = {
      configToOutputBuild: createBuildModuleRecord(
        rootDir,
        options.configToOutputBuildByChecker.get(name),
      ),
      entry: toManifestPath(rootDir, entry),
      name,
      roots: sources
        .map((unit) => toManifestPath(rootDir, unit.configPath))
        .sort(compareCodeUnits),
      sourceToBuild: createBuildModuleRecord(
        rootDir,
        options.sourceToBuildByChecker.get(name),
      ),
      sourceToDts: sortedRecord(pairs.map(({ source, dts }) => [source, dts])),
      dtsToSource: sortedRecord(pairs.map(({ source, dts }) => [dts, source])),
    };
  }
  return checkers;
}

export function createDependencyEdgeManifest(
  edge: GeneratedDependencyEdge,
  rootDirectory: string,
): GeneratedTsconfigGraphManifest['dependencyEdges'][number] {
  const base = {
    file: edge.file,
    fromChecker: edge.fromChecker,
    fromConfig: toManifestPath(rootDirectory, edge.fromConfigPath),
    importedSpecifier: edge.importedSpecifier,
    kind: edge.kind,
    resolvedFile: toManifestPath(rootDirectory, edge.resolvedFilePath),
    toChecker: edge.toChecker,
    toConfig: toManifestPath(rootDirectory, edge.toConfigPath),
  };
  return edge.kind === 'declaration-provider'
    ? { ...base, cacheReuse: edge.cacheReuse, kind: edge.kind }
    : { ...base, kind: edge.kind };
}

export function createManifestDependencyEdges(
  dependencyEdges: readonly GeneratedDependencyEdge[],
  rootDirectory: string,
): GeneratedTsconfigGraphManifest['dependencyEdges'] {
  return [...dependencyEdges]
    .sort(compareDependencyEdges)
    .map((edge) => createDependencyEdgeManifest(edge, rootDirectory));
}

function compareKnipScripts(
  left: GeneratedKnipPackageConfig['scripts'][number],
  right: GeneratedKnipPackageConfig['scripts'][number],
): number {
  return (
    compareCodeUnits(left.name, right.name) ||
    compareCodeUnits(left.configPath, right.configPath) ||
    compareCodeUnits(left.command, right.command) ||
    compareCodeUnits(left.mode, right.mode) ||
    compareCodeUnits(left.checker ?? '', right.checker ?? '')
  );
}

function canonicalizeKnipPackageConfig(
  config: GeneratedKnipPackageConfig,
): GeneratedKnipPackageConfig {
  return {
    ...config,
    references: [...config.references].sort(compareCodeUnits),
    scripts: [...config.scripts].sort(compareKnipScripts),
  };
}

function compareKnipPackageConfigs(
  left: GeneratedKnipPackageConfig,
  right: GeneratedKnipPackageConfig,
): number {
  return (
    compareCodeUnits(left.packageJsonPath, right.packageJsonPath) ||
    compareCodeUnits(left.configPath, right.configPath) ||
    compareCodeUnits(left.packageDirectory, right.packageDirectory) ||
    compareCodeUnits(left.packageName ?? '', right.packageName ?? '')
  );
}

function compareKnipDiagnostics(
  left: GeneratedKnipPackageDiagnostic,
  right: GeneratedKnipPackageDiagnostic,
): number {
  return (
    compareCodeUnits(left.packageJsonPath, right.packageJsonPath) ||
    compareCodeUnits(left.scriptName ?? '', right.scriptName ?? '') ||
    compareCodeUnits(left.reason, right.reason) ||
    compareCodeUnits(left.command ?? '', right.command ?? '') ||
    compareCodeUnits(left.packageName ?? '', right.packageName ?? '')
  );
}

interface ManifestInput {
  purpose?: GeneratedTsconfigGraphManifest['purpose'];
  checkerEntries: Map<string, string>;
  checkers: ResolvedCheckerConfig[];
  configToOutputBuildByChecker: Map<string, Map<string, GeneratedBuildModule>>;
  generatedKnipDiagnostics: GeneratedKnipPackageDiagnostic[];
  generatedKnipPackageConfigs: GeneratedKnipPackageConfig[];
  governedSourcesByChecker: Map<string, GovernedSourceUnit[]>;
  ownedArtifacts: string[];
  ownershipPlan?: CheckerOwnershipPlan;
  projectsByChecker: Map<string, SourceProject[]>;
  dependencyEdges: GeneratedDependencyEdge[];
  rootDir: string;
  sourceToBuildByChecker: Map<string, Map<string, GeneratedBuildModule>>;
}

export function createManifestSections(
  options: Omit<ManifestInput, 'dependencyEdges'>,
): Omit<
  GeneratedTsconfigGraphManifest,
  'dependencyEdges' | 'declarationBindings'
> {
  const checkers = createManifestCheckers(options);
  return {
    version: generatedGraphManifestVersion,
    purpose: options.purpose ?? 'complete',
    generatedBy: 'limina',
    checkers,
    knip: {
      diagnostics: [...options.generatedKnipDiagnostics].sort(
        compareKnipDiagnostics,
      ),
      packages: options.generatedKnipPackageConfigs
        .map(canonicalizeKnipPackageConfig)
        .sort(compareKnipPackageConfigs),
    },
    ownedArtifacts: [...options.ownedArtifacts].sort(compareCodeUnits),
    ownership: createOwnershipManifest(options),
    targets: createExecutionTargets({
      checkers,
      governedSourcesByChecker: options.governedSourcesByChecker,
      rootDir: options.rootDir,
    }),
  };
}

export function createManifest(
  options: ManifestInput,
): GeneratedTsconfigGraphManifest {
  return {
    ...createManifestSections(options),
    dependencyEdges: createManifestDependencyEdges(
      options.dependencyEdges,
      options.rootDir,
    ),
  };
}
