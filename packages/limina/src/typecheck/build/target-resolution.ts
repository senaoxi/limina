import { getCheckerAdapter } from '#checkers';
import type {
  BuildCheckerPreset,
  ResolvedCheckerConfig,
  ResolvedLiminaConfig,
} from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { isLiminaArtifactPath } from '#core/tsconfig/actions';
import { uniqueSortedStrings } from '#utils/collections';
import { normalizeAbsolutePath, toRelativePath } from '#utils/path';
import type { LiminaPreflightManager } from '../../preflight';
import { resolvePreflight } from '../../preflight';
import {
  formatTypecheckOnlyBuildProblem,
  resolveBuildConfigPath,
} from './config-path';
import {
  type BuildTargetDescriptor,
  getManagedBuildTargets,
  getManagedConfigCheckers,
} from './target-descriptors';

export type OutputBuildResolutionKind =
  | 'managed-dependency'
  | 'managed-output'
  | 'outputless-project'
  | 'outputless-solution'
  | 'typecheck-only'
  | 'unmanaged';

export interface ResolveBuildTargetOptions {
  checker?: BuildCheckerPreset;
  config: ResolvedLiminaConfig;
  configPath?: string;
  providers?: AnalysisProviderSet;
  cwd: string;
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  preflight?: LiminaPreflightManager;
  project?: string;
  raw?: boolean;
}

export type ResolvedBuildTarget =
  | {
      availableCheckers: string[];
      allCheckers: ResolvedCheckerConfig[];
      checkerTargets: BuildTargetDescriptor[];
      generatedGraph: GeneratedTsconfigGraphResult;
      kind: 'managed';
      matchingCheckers: ResolvedCheckerConfig[];
      resolutionKind: OutputBuildResolutionKind;
      selectedChecker?: BuildCheckerPreset;
      sourceConfigPath: string;
    }
  | {
      checker: BuildCheckerPreset;
      kind: 'raw';
      targetConfigPath: string;
    };

function isBuildCapable(descriptor: BuildTargetDescriptor): boolean {
  return getCheckerAdapter(descriptor.checker.name)?.execution === 'build';
}

function selectCheckerTargets(options: {
  checker: BuildCheckerPreset | undefined;
  targets: readonly BuildTargetDescriptor[];
}): BuildTargetDescriptor[] {
  return options.checker === undefined
    ? [...options.targets]
    : options.targets.filter(({ checker }) => checker.name === options.checker);
}

function getOutputlessResolutionKind(
  targets: readonly BuildTargetDescriptor[],
): OutputBuildResolutionKind {
  const kinds = uniqueSortedStrings(
    targets.map(({ buildModule }) => buildModule.kind),
  );
  return kinds.includes('solution')
    ? 'outputless-solution'
    : 'outputless-project';
}

function getMissingOutputResolutionKind(options: {
  buildCapableDeclarationTargets: readonly BuildTargetDescriptor[];
  declarationTargets: readonly BuildTargetDescriptor[];
}): OutputBuildResolutionKind {
  if (options.declarationTargets.length === 0) return 'unmanaged';
  return options.buildCapableDeclarationTargets.length === 0
    ? 'typecheck-only'
    : getOutputlessResolutionKind(options.buildCapableDeclarationTargets);
}

function getResolutionKind(options: {
  buildCapableDeclarationTargets: readonly BuildTargetDescriptor[];
  checkerTargets: readonly BuildTargetDescriptor[];
  declarationTargets: readonly BuildTargetDescriptor[];
  dependencyTargetSelection: boolean;
}): OutputBuildResolutionKind {
  if (options.checkerTargets.length > 0) {
    return options.dependencyTargetSelection
      ? 'managed-dependency'
      : 'managed-output';
  }
  return getMissingOutputResolutionKind(options);
}

function isFrameworkDependencyTarget(options: {
  generatedGraph: GeneratedTsconfigGraphResult;
  target: BuildTargetDescriptor;
}): boolean {
  return (
    options.generatedGraph.governedSources
      .get(options.target.checker.name)
      ?.get(options.target.sourceConfigPath)?.buildProjection.kind ===
    'transparent-solution'
  );
}

function getSelectedCheckerField(checker: BuildCheckerPreset | undefined): {
  selectedChecker?: BuildCheckerPreset;
} {
  return checker === undefined ? {} : { selectedChecker: checker };
}

function assertRawPreset(options: {
  checker: BuildCheckerPreset | undefined;
  projectRootDir: string;
  targetConfigPath: string;
}): asserts options is {
  checker: BuildCheckerPreset;
  projectRootDir: string;
  targetConfigPath: string;
} {
  if (options.checker !== undefined) return;
  throw new Error(
    [
      'Invalid raw build invocation:',
      `  config: ${toRelativePath(
        options.projectRootDir,
        options.targetConfigPath,
      )}`,
      '  reason: limina build --raw requires --preset.',
    ].join('\n'),
  );
}

function assertRawUserConfig(options: {
  projectRootDir: string;
  targetConfigPath: string;
}): void {
  if (!isLiminaArtifactPath(options.targetConfigPath, options.projectRootDir)) {
    return;
  }
  throw new Error(
    [
      'Invalid raw build config:',
      `  config: ${toRelativePath(
        options.projectRootDir,
        options.targetConfigPath,
      )}`,
      '  reason: raw build expects a user-authored tsconfig, not a .limina generated config.',
    ].join('\n'),
  );
}

function resolveRawBuildTarget(options: {
  checker: BuildCheckerPreset | undefined;
  projectRootDir: string;
  targetConfigPath: string;
}): ResolvedBuildTarget {
  assertRawPreset(options);
  assertRawUserConfig(options);
  return {
    checker: options.checker,
    kind: 'raw',
    targetConfigPath: options.targetConfigPath,
  };
}

async function resolveManagedBuildTarget(options: {
  request: ResolveBuildTargetOptions;
  sourceConfigPath: string;
}): Promise<ResolvedBuildTarget> {
  const generatedGraph = (
    await resolvePreflight(
      options.request.config,
      options.request,
    ).ensureGeneratedArtifactsMaterialized()
  ).graph;
  const allCheckers = generatedGraph.checkers;
  const matchingCheckers = getManagedConfigCheckers({
    allCheckers,
    generatedGraph,
    sourceConfigPath: options.sourceConfigPath,
  });
  const solution = generatedGraph.ownershipPlan.solutions.get(
    options.sourceConfigPath,
  );
  const managed = getManagedBuildTargets({
    allCheckers,
    generatedGraph,
    rootDir: options.request.config.rootDir,
    sourceConfigPath: options.sourceConfigPath,
  });
  const buildCapableDeclarationTargets =
    managed.declarationTargets.filter(isBuildCapable);
  const buildCapableOutputTargets =
    managed.outputTargets.filter(isBuildCapable);
  const frameworkDependencyTargets = buildCapableDeclarationTargets.filter(
    (target) => isFrameworkDependencyTarget({ generatedGraph, target }),
  );
  const isDependencyTargetSelection = buildCapableOutputTargets.length === 0;
  const selectableTargets = isDependencyTargetSelection
    ? frameworkDependencyTargets
    : buildCapableOutputTargets;
  const checkerTargets = selectCheckerTargets({
    checker: options.request.checker,
    targets: selectableTargets,
  });
  return {
    allCheckers,
    availableCheckers: uniqueSortedStrings(
      selectableTargets.map(({ checker }) => checker.name),
    ),
    checkerTargets,
    generatedGraph,
    kind: 'managed',
    matchingCheckers,
    resolutionKind:
      solution !== undefined && checkerTargets.length === 0
        ? matchingCheckers.length > 0 &&
          matchingCheckers.every(
            (checker) => getCheckerAdapter(checker.name)?.execution !== 'build',
          )
          ? 'typecheck-only'
          : 'outputless-solution'
        : getResolutionKind({
            buildCapableDeclarationTargets,
            checkerTargets,
            declarationTargets: managed.declarationTargets,
            dependencyTargetSelection: isDependencyTargetSelection,
          }),
    ...getSelectedCheckerField(options.request.checker),
    sourceConfigPath: options.sourceConfigPath,
  };
}

export async function resolveBuildTarget(
  options: ResolveBuildTargetOptions,
): Promise<ResolvedBuildTarget> {
  const projectRootDirectory = normalizeAbsolutePath(options.config.rootDir);
  const targetConfigPath = resolveBuildConfigPath({
    configPath: options.configPath,
    cwd: options.cwd,
    project: options.project,
    rootDir: projectRootDirectory,
  });
  if (options.raw === true) {
    return resolveRawBuildTarget({
      checker: options.checker,
      projectRootDir: projectRootDirectory,
      targetConfigPath,
    });
  }
  return resolveManagedBuildTarget({
    request: options,
    sourceConfigPath: targetConfigPath,
  });
}

export {
  collectManagedDeclarationBuildTargets,
  createRawBuildChecker,
  getBuildTargetDescriptorKey,
  getOutputDeclarationCopyContexts,
} from './target-descriptors';
export type {
  BuildTargetDescriptor,
  ManagedDeclarationBuildTarget,
} from './target-descriptors';
function formatUnmanagedProblem(configLine: string): string {
  return [
    'Unmanaged Limina output build config:',
    configLine,
    '  reason: limina build <config> only accepts source configs managed by Limina checker.include.',
    '  fix: add the owning tsconfig.json entry to a build-capable checker include, or use limina build <config> --raw --preset <checker> for a direct raw build.',
  ].join('\n');
}

function formatOutputlessSolutionProblem(configLine: string): string {
  return [
    'No output-enabled source configs were found under this solution config.',
    configLine,
    '  reason: the solution is Limina-managed, but none of its recursive referenced source leaves declare liminaOptions.outputs.',
    '  fix: Add liminaOptions.outputs to at least one referenced source leaf.',
  ].join('\n');
}

function formatOutputlessProjectProblem(configLine: string): string {
  return [
    'Missing Limina output build options:',
    configLine,
    '  reason: this Limina-managed source config does not declare liminaOptions.outputs.',
    '  fix: add liminaOptions.outputs to this source config, or use limina build <config> --raw --preset <checker> for a direct raw build.',
  ].join('\n');
}

const resolutionProblemFormatters: Readonly<
  Partial<Record<OutputBuildResolutionKind, (configLine: string) => string>>
> = {
  unmanaged: formatUnmanagedProblem,
  'outputless-project': formatOutputlessProjectProblem,
  'outputless-solution': formatOutputlessSolutionProblem,
};

export function formatOutputBuildTargetResolutionProblem(options: {
  matchingCheckers: readonly ResolvedCheckerConfig[];
  projectRootDir: string;
  resolutionKind: OutputBuildResolutionKind;
  sourceConfigPath: string;
}): string {
  const configLine = `  config: ${toRelativePath(
    options.projectRootDir,
    options.sourceConfigPath,
  )}`;
  const formatter = resolutionProblemFormatters[options.resolutionKind];
  if (formatter !== undefined) return formatter(configLine);
  return formatTypecheckOnlyBuildProblem({
    checkers: options.matchingCheckers,
    projectRootDir: options.projectRootDir,
    sourceConfigPath: options.sourceConfigPath,
  });
}
