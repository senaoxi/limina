import type { ResolvedLiminaInputs } from '#config/runner';
import { isOrdinaryTypecheckConfigPath } from '#core/tsconfig/actions';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import { currentProfile } from '../../../application/analysis/observability';
import { observeAsyncWork } from '../../analysis-profile';
import type { WorkspacePackage } from '../actions';
import type { ExtendedPackageScope, WorkspaceRegionBoundary } from '../regions';
import { collectPackageIslands } from './descriptors/island';
import { resolveStableDescriptors } from './descriptors/stability';
import type { DirectoryReplay } from './descriptors/types';
import {
  applyWorkspacePackageExclusions,
  compileExclusionRules,
  validateNestedPackageExclusions,
  validateWorkspacePackageExclusions,
} from './exclusions';
import { createValidatedOutputAuthorities } from './outputs/authorities';
import { collectPackageOutputDeclarations } from './outputs/collection';
import { createOutputRootValidator } from './outputs/validation';
import {
  assertNoSameRootOverlap,
  collectPackageIdentities,
} from './package-identities';
import { registerSourceInventory } from './source-inventory';
import type {
  ValidatedWorkspaceContext,
  WorkspaceDescriptorCandidate,
  WorkspacePackageIdentity,
} from './types';

interface CollectedWorkspaceIslands {
  descriptorStamps: Map<string, string | undefined>;
  boundaries: WorkspaceRegionBoundary[];
  extendedPackageScopes: ExtendedPackageScope[];
  universe: WorkspaceDescriptorCandidate[];
}

async function collectWorkspaceIslands(options: {
  config: ResolvedLiminaInputs;
  identities: readonly WorkspacePackageIdentity[];
  replay?: DirectoryReplay;
  rules: ReturnType<typeof compileExclusionRules>;
  workspacePackageRoots: ReadonlySet<string>;
}): Promise<CollectedWorkspaceIslands> {
  const islands = await collectPackageIslands(options);
  const descriptorStamps = new Map(
    islands.flatMap((island) => [...island.descriptorStamps]),
  );
  registerSourceInventory(
    descriptorStamps,
    options.identities.map(({ package: owner }, index) => [
      owner.directory,
      islands[index]!,
    ]),
    options.replay,
  );
  return {
    boundaries: [
      ...islands.flatMap((island) => island.workspaceBoundaries),
      ...islands.flatMap((island) => island.boundaries),
    ],
    extendedPackageScopes: islands.flatMap((island) => island.extendedScopes),
    descriptorStamps,
    universe: islands.flatMap((island) => island.descriptors),
  };
}

function filterStableBoundaries(options: {
  boundaries: readonly WorkspaceRegionBoundary[];
  stablePaths: ReadonlySet<string>;
}): WorkspaceRegionBoundary[] {
  return options.boundaries.filter((boundary) => {
    const descriptorPath =
      boundary.kind === 'workspace-root'
        ? boundary.descriptor.path
        : boundary.packageJsonPath;
    return options.stablePaths.has(descriptorPath);
  });
}

function filterStableScopes(options: {
  scopes: readonly ExtendedPackageScope[];
  stablePaths: ReadonlySet<string>;
}): ExtendedPackageScope[] {
  return options.scopes.filter((scope) =>
    options.stablePaths.has(scope.packageJsonPath),
  );
}

function collectStableSourceConfigPaths(
  candidates: readonly WorkspaceDescriptorCandidate[],
): string[] {
  return candidates
    .filter((candidate) => candidate.kind === 'tsconfig')
    .map((candidate) => candidate.path)
    .sort(compareCodeUnits);
}

export async function collectWorkspaceInputSnapshot(options: {
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  replay?: DirectoryReplay;
}): Promise<{
  islands: Awaited<ReturnType<typeof collectWorkspaceIslands>>;
  packageIdentities: Awaited<ReturnType<typeof collectPackageIdentities>>;
  packages: WorkspacePackage[];
  activatedPackageRoots: string[];
  rules: ReturnType<typeof compileExclusionRules>;
}> {
  const rules = compileExclusionRules(options.config);
  validateWorkspacePackageExclusions({
    config: options.config,
    rawPackages: options.rawPackages,
    rules,
  });
  const packages = applyWorkspacePackageExclusions({
    config: options.config,
    rawPackages: options.rawPackages,
    rules,
  });
  await assertNoSameRootOverlap({ config: options.config, packages });
  const packageIdentities = await collectPackageIdentities({
    config: options.config,
    packages,
  });
  const workspacePackageRoots = new Set(
    options.rawPackages.map((workspacePackage) =>
      normalizeAbsolutePath(workspacePackage.directory),
    ),
  );
  const islands = await observeAsyncWork(
    currentProfile(),
    'workspace-island-discovery',
    () =>
      collectWorkspaceIslands({
        config: options.config,
        identities: packageIdentities,
        replay: options.replay,
        rules,
        workspacePackageRoots,
      }),
  );
  const activatedPackageRoots = packages.map((workspacePackage) =>
    normalizeAbsolutePath(workspacePackage.directory),
  );
  return { islands, packageIdentities, packages, activatedPackageRoots, rules };
}

export async function collectValidatedWorkspaceContext(options: {
  deferOutputFields?: boolean;
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  replay?: DirectoryReplay;
}): Promise<ValidatedWorkspaceContext> {
  return collectValidatedWorkspaceContextFromSnapshot({
    ...options,
    inputSnapshot: await collectWorkspaceInputSnapshot(options),
  });
}

function appendVirtualTsconfigDescriptors(options: {
  candidates: readonly WorkspaceDescriptorCandidate[];
  config: ResolvedLiminaInputs;
}): WorkspaceDescriptorCandidate[] {
  const virtualFiles = options.config.virtualFiles;
  if (virtualFiles === undefined || virtualFiles.size === 0) {
    return [...options.candidates];
  }
  const existingPaths = new Set(
    options.candidates.map((candidate) => candidate.path),
  );
  const siblingByDirectory = new Map<string, WorkspaceDescriptorCandidate>();
  for (const candidate of options.candidates) {
    if (candidate.kind !== 'tsconfig') continue;
    const directory = path.dirname(candidate.path);
    if (!siblingByDirectory.has(directory)) {
      siblingByDirectory.set(directory, candidate);
    }
  }
  const appended: WorkspaceDescriptorCandidate[] = [];
  for (const rawPath of virtualFiles.keys()) {
    const normalized = normalizeAbsolutePath(rawPath);
    if (
      existingPaths.has(normalized) ||
      !isOrdinaryTypecheckConfigPath(normalized)
    ) {
      continue;
    }
    const sibling = siblingByDirectory.get(path.dirname(normalized));
    if (sibling === undefined) continue;
    const fileName = path.basename(normalized);
    const canonicalDirectory = path.dirname(sibling.canonicalPath);
    const displayDirectory = path.dirname(sibling.displayPath);
    appended.push({
      canonicalPath: normalizeAbsolutePath(
        path.join(canonicalDirectory, fileName),
      ),
      displayPath: normalizeAbsolutePath(path.join(displayDirectory, fileName)),
      kind: 'tsconfig',
      ownerDirectory: sibling.ownerDirectory,
      path: normalized,
      rootDir: sibling.rootDir,
    });
    existingPaths.add(normalized);
  }
  return appended.length === 0
    ? [...options.candidates]
    : [...options.candidates, ...appended];
}

// Internal projection of one discovery generation. Callers must retain its
// config/region authority; output declarations and physical write authority
// are validated again for each projection.
export async function collectValidatedWorkspaceContextFromSnapshot(options: {
  deferOutputFields?: boolean;
  config: ResolvedLiminaInputs;
  rawPackages: readonly WorkspacePackage[];
  inputSnapshot: Awaited<ReturnType<typeof collectWorkspaceInputSnapshot>>;
}): Promise<ValidatedWorkspaceContext> {
  const { islands, packageIdentities, packages, activatedPackageRoots, rules } =
    options.inputSnapshot;
  const governanceRoot = options.config.governanceRoot;
  const universe = appendVirtualTsconfigDescriptors({
    candidates: islands.universe,
    config: options.config,
  });
  const validateOutputRoot = createOutputRootValidator(
    options.config,
    activatedPackageRoots,
  );
  const declarations = await collectPackageOutputDeclarations({
    activatedPackageRoots,
    config: options.config,
    validateOutputRoot,
  });
  const stable = await observeAsyncWork(
    currentProfile(),
    'workspace-region-projection',
    () =>
      resolveStableDescriptors({
        deferOutputFields: options.deferOutputFields,
        activatedPackageRoots,
        boundaries: islands.boundaries,
        config: options.config,
        packageOutputs: declarations.packageOutputs,
        universe,
        validateOutputRoot,
      }),
  );
  validateNestedPackageExclusions({
    config: options.config,
    rawPackages: options.rawPackages,
    rules,
    stableCandidates: stable.candidates,
    workspaceBoundaries: islands.boundaries.filter(
      (boundary) => boundary.kind === 'workspace-root',
    ),
  });
  const stablePaths = new Set(
    stable.candidates.map((candidate) => candidate.path),
  );
  const sourceConfigPaths = collectStableSourceConfigPaths(stable.candidates);
  const authorities = await createValidatedOutputAuthorities({
    activatedPackageRoots,
    config: options.config,
    declarations: new Map([
      ...declarations.declaredPackageOutputs,
      ...stable.explicitOutputs,
    ]),
  });
  return {
    boundaries: filterStableBoundaries({
      boundaries: islands.boundaries,
      stablePaths,
    }),
    configRootDir: normalizeAbsolutePath(options.config.rootDir),
    descriptorCandidates: stable.candidates,
    descriptorStamps: islands.descriptorStamps,
    extendedPackageScopes: filterStableScopes({
      scopes: islands.extendedPackageScopes,
      stablePaths,
    }),
    outputMutationAuthorities: authorities.outputMutationAuthorities,
    outputRoots: [...stable.outputs].sort(compareCodeUnits),
    packageIdentities,
    packages,
    rawPackages: [...options.rawPackages],
    sourceConfigPaths,
    workspaceMutationGeneration: authorities.workspaceMutationGeneration,
    governanceRoot,
    workspaceRootDir: governanceRoot.rootDir,
  };
}
