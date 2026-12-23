import type { ResolvedLiminaInputs } from '#config/runner';
import { ancestorDirectories } from '#utils/ancestor-directories';
import { compareCodeUnits } from '#utils/collections';
import {
  normalizeAbsolutePath,
  normalizeAbsolutePathIdentity,
} from '#utils/path';
import { LiminaStructuredError } from '../../../../check-reporting/errors';
import type { PackageScopeRegionBoundary } from '../../regions';
import {
  canonicalProjectedPathSync,
  createWorkspaceIssue,
  displayWorkspacePath,
  isInsideOrEqual,
} from '../shared';
import type { WorkspaceDescriptorCandidate } from '../types';
import {
  createRegionDescriptorSelector,
  type RegionDescriptorSelector,
} from './tsconfig-discovery';

interface StabilityState {
  candidates: WorkspaceDescriptorCandidate[];
  outputs: Set<string>;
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
  exemptRoot?: string,
): boolean {
  // Keep the original spellings for the exact package-root exemption. The
  // shared predicate also decides drive roots and drive-like POSIX filenames.
  const isContainingRoot = (root: string) =>
    root !== exemptRoot && isInsideOrEqual(root, target);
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
  outputs: readonly string[],
): (file: string) => boolean {
  const roots = indexRoots(outputs);
  return (file) => roots.size > 0 && isDescriptorInsideRoots(roots, file);
}

export function outsideOutputs(
  descriptors: readonly WorkspaceDescriptorCandidate[],
  outputs: ReadonlySet<string>,
): WorkspaceDescriptorCandidate[] {
  if (outputs.size === 0) return [...descriptors];
  const lexical = indexRoots(outputs);
  const canonical = indexRoots([...outputs].map(canonicalProjectedPathSync));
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
    (candidate) =>
      !isDescriptorInsideRoots(roots, candidate.path, candidate.rootDir),
  );
}

function collectVisibleOutputs(options: {
  explicitOutputs: ReadonlyMap<string, string>;
  packageOutputs: ReadonlySet<string>;
  visible: readonly WorkspaceDescriptorCandidate[];
}): Set<string> {
  const visibleTsconfigPaths = new Set(
    options.visible
      .filter((candidate) => candidate.kind === 'tsconfig')
      .map((candidate) => candidate.path),
  );
  const outputs = new Set(options.packageOutputs);
  for (const [producer, outputRoot] of options.explicitOutputs) {
    if (visibleTsconfigPaths.has(producer)) outputs.add(outputRoot);
  }
  return outputs;
}

function createCycleError(
  config: ResolvedLiminaInputs,
  outputs: ReadonlySet<string>,
): LiminaStructuredError {
  return new LiminaStructuredError('Workspace output set does not stabilize.', [
    createWorkspaceIssue({
      code: 'LIMINA_WORKSPACE_OUTPUT_CYCLE',
      config,
      evidence: [...outputs].map(
        (root) => `output root: ${displayWorkspacePath(config.rootDir, root)}`,
      ),
      filePath: config.configPath,
      fix: 'Remove self-output or mutually hiding tsconfig output declarations.',
      reason:
        'Descriptor visibility and tsconfig-declared output roots repeat without reaching a stable state.',
      title: 'Workspace output visibility cycle',
    }),
  ]);
}

export function resolveStableDescriptors(options: {
  config: ResolvedLiminaInputs;
  explicitOutputs: ReadonlyMap<string, string>;
  packageBoundaries: readonly PackageScopeRegionBoundary[];
  packageOutputs: ReadonlySet<string>;
  universe: readonly WorkspaceDescriptorCandidate[];
  selectDescriptors?: RegionDescriptorSelector;
}): StabilityState {
  const selectDescriptors =
    options.selectDescriptors ??
    createRegionDescriptorSelector(options.config, options.universe);
  let currentOutputs = new Set(options.packageOutputs);
  const seenOutputSets = new Set<string>();

  while (true) {
    const key = JSON.stringify([...currentOutputs].sort(compareCodeUnits));
    if (seenOutputSets.has(key))
      throw createCycleError(options.config, currentOutputs);
    seenOutputSets.add(key);
    const candidates = outsideOutputs(options.universe, currentOutputs);
    const visible = selectDescriptors(
      classifyVisibleDescriptors({
        candidates,
        packageBoundaries: options.packageBoundaries,
      }),
    );
    const outputs = collectVisibleOutputs({ ...options, visible });
    // The output roots determine the candidates for this generation.
    if (
      outputs.size === currentOutputs.size &&
      outputs.isSubsetOf(currentOutputs)
    ) {
      return { candidates: visible, outputs };
    }
    currentOutputs = outputs;
  }
}
