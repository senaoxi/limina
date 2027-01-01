import type { ResolvedLiminaInputs } from '#config/runner';
import { ancestorDirectories } from '#utils/ancestor-directories';
import { compareCodeUnits } from '#utils/collections';
import {
  normalizeAbsolutePath,
  normalizeAbsolutePathIdentity,
} from '#utils/path';
import {
  type CanonicalProjectedPathCache,
  createCanonicalProjectedPathCache,
} from '#utils/physical-file-identity';
import { LiminaStructuredError } from '../../../../check-reporting/errors';
import type {
  PackageScopeRegionBoundary,
  WorkspaceRegionBoundary,
} from '../../regions';
import {
  createSourceOutputValidator,
  throwOutputIssues,
} from '../outputs/collection';
import type { OutputRootValidator } from '../outputs/validation';
import {
  canonicalProjectedPathSync,
  createWorkspaceIssue,
  displayWorkspacePath,
  isInsideOrEqual,
} from '../shared';
import type { WorkspaceDescriptorCandidate } from '../types';
import { createRegionDescriptorSelector } from './tsconfig-discovery';

interface StabilityState {
  candidates: WorkspaceDescriptorCandidate[];
  outputs: Set<string>;
  explicitOutputs: Map<string, string>;
}

type RootsByPath = Map<string, string[]>;

const driveRoot = /^[A-Za-z]:\/$/u;

function containmentKey(value: string): string {
  const normalized = normalizeAbsolutePathIdentity(
    normalizeAbsolutePath(value),
  );
  return driveRoot.test(normalized) ? normalized.toUpperCase() : normalized;
}

function indexRoots(roots: Iterable<string>): RootsByPath {
  const index: RootsByPath = new Map();
  for (const root of roots) {
    const key = containmentKey(root);
    const matches = index.get(key);
    if (matches === undefined) index.set(key, [root]);
    else matches.push(root);
  }
  return index;
}

function isDescriptorInsideRoots(
  roots: RootsByPath,
  target: string,
  candidate?: WorkspaceDescriptorCandidate,
): boolean {
  // A package cut only hides descriptors of its own island. A deeper
  // activation has its own configs and output roots. Outputs, in contrast,
  // apply across all islands and have no candidate exemption.
  const isContainingRoot = (root: string) =>
    root !== candidate?.rootDir &&
    isInsideOrEqual(root, target) &&
    (!candidate || isInsideOrEqual(candidate.ownerDirectory, root));
  const normalized = containmentKey(target);
  if (driveRoot.test(normalized)) {
    return roots.values().some((group) => group.some(isContainingRoot));
  }
  for (const ancestor of ancestorDirectories(normalized)) {
    if (roots.get(ancestor)?.some(isContainingRoot)) return true;
  }
  return false;
}

export function createOutputMatcher(
  outputs: Iterable<string>,
): (file: string) => boolean {
  let roots: RootsByPath | undefined;
  return (file) => {
    roots ??= indexRoots(outputs);
    return roots.size > 0 && isDescriptorInsideRoots(roots, file);
  };
}

export function outsideOutputs(
  descriptors: readonly WorkspaceDescriptorCandidate[],
  outputs: ReadonlySet<string>,
  canonicalCache?: CanonicalProjectedPathCache,
): WorkspaceDescriptorCandidate[] {
  if (outputs.size === 0) return [...descriptors];
  const lexical = indexRoots(outputs);
  const canonical = indexRoots(
    [...outputs].map((output) =>
      canonicalProjectedPathSync(output, canonicalCache),
    ),
  );
  return descriptors.filter(
    (candidate) =>
      !isDescriptorInsideRoots(lexical, candidate.path) &&
      !isDescriptorInsideRoots(canonical, candidate.canonicalPath),
  );
}

function classifyVisibleDescriptors(options: {
  candidates: WorkspaceDescriptorCandidate[];
  packageBoundaries: readonly PackageScopeRegionBoundary[];
}): WorkspaceDescriptorCandidate[] {
  if (options.packageBoundaries.length === 0) return options.candidates;
  const paths = new Set(options.candidates.map((candidate) => candidate.path));
  const roots = indexRoots(
    options.packageBoundaries
      .filter((boundary) => paths.has(boundary.packageJsonPath))
      .map((boundary) => boundary.rootDir),
  );
  return options.candidates.filter(
    (candidate) => !isDescriptorInsideRoots(roots, candidate.path, candidate),
  );
}

function createCycleError(
  config: ResolvedLiminaInputs,
  declarations: ReadonlyMap<string, string>,
): LiminaStructuredError {
  return new LiminaStructuredError('Workspace output set does not stabilize.', [
    createWorkspaceIssue({
      code: 'LIMINA_WORKSPACE_OUTPUT_CYCLE',
      config,
      evidence: [...declarations].map(
        ([file, root]) =>
          `${displayWorkspacePath(config.rootDir, file)} declares output root: ${displayWorkspacePath(config.rootDir, root)}`,
      ),
      filePath: config.configPath,
      fix: 'Remove self-output or mutually hiding tsconfig output declarations.',
      reason:
        'Descriptor visibility and tsconfig-declared output roots repeat without reaching a stable state.',
      title: 'Workspace output visibility cycle',
    }),
  ]);
}

// Resolve unlisted symlinks only after checking the spelling of the reference.
// A physical lookup must not inspect a config in an excluded package.
export function createConfigAliasGuard(options: {
  activatedPackageRoots: readonly string[];
  boundaries: readonly WorkspaceRegionBoundary[];
}): (file: string) => boolean {
  const regions = new Map(
    options.boundaries.map(({ rootDir }) => [containmentKey(rootDir), false]),
  );
  for (const root of options.activatedPackageRoots)
    regions.set(containmentKey(root), true);
  return (file) => {
    const directories = ancestorDirectories(containmentKey(file));
    for (const directory of directories) {
      const active = regions.get(directory);
      if (active !== undefined) return active;
    }
    return false;
  };
}

export async function resolveStableDescriptors(options: {
  deferOutputFields?: boolean;
  activatedPackageRoots: readonly string[];
  boundaries: readonly WorkspaceRegionBoundary[];
  config: ResolvedLiminaInputs;
  packageOutputs: ReadonlySet<string>;
  universe: readonly WorkspaceDescriptorCandidate[];
  validateOutputRoot?: OutputRootValidator;
  // Migration needs a package-only view to repair invalid source declarations.
  packageOutputsOnly?: boolean;
}): Promise<StabilityState> {
  const packageBoundaries = options.boundaries.filter(
    (boundary) => boundary.kind === 'package-scope',
  );
  const canonicalCache = createCanonicalProjectedPathCache();
  const universe = outsideOutputs(
    options.universe,
    options.packageOutputs,
    canonicalCache,
  );
  const inRegion = createConfigAliasGuard(options);
  const isPackageOutput = createOutputMatcher(options.packageOutputs);
  const selectDescriptors = createRegionDescriptorSelector(
    options.config,
    universe,
    (file) => inRegion(file) && !isPackageOutput(file),
  );
  const validateSources = options.packageOutputsOnly
    ? undefined
    : createSourceOutputValidator(
        options.config,
        options.activatedPackageRoots,
        options.deferOutputFields,
        options.validateOutputRoot,
      );
  let currentOutputs = new Set(options.packageOutputs);
  const seenOutputSets = new Set([
    JSON.stringify([...currentOutputs].sort(compareCodeUnits)),
  ]);
  let previousDeclarations = new Map<string, string>();

  while (true) {
    const candidates =
      currentOutputs.size === options.packageOutputs.size
        ? universe
        : outsideOutputs(universe, currentOutputs, canonicalCache);
    const { visible, declarations } = selectDescriptors(
      classifyVisibleDescriptors({
        candidates,
        packageBoundaries,
      }),
      createOutputMatcher(currentOutputs),
    );
    const { explicitOutputs, issues } = (await validateSources?.(
      declarations,
    )) ?? { explicitOutputs: new Map<string, string>(), issues: [] };
    const outputs = new Set([
      ...options.packageOutputs,
      ...explicitOutputs.values(),
    ]);
    if (
      outputs.size === currentOutputs.size &&
      outputs.isSubsetOf(currentOutputs)
    ) {
      throwOutputIssues(issues);
      return { candidates: visible, outputs, explicitOutputs };
    }
    const key = JSON.stringify([...outputs].sort(compareCodeUnits));
    if (seenOutputSets.has(key)) {
      const changed = new Map([...previousDeclarations, ...explicitOutputs]);
      for (const [file, root] of changed) {
        if (currentOutputs.has(root) === outputs.has(root))
          changed.delete(file);
      }
      throw createCycleError(options.config, changed);
    }
    seenOutputSets.add(key);
    previousDeclarations = explicitOutputs;
    currentOutputs = outputs;
  }
}
