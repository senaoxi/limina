import { getActiveCheckers, type ResolvedLiminaInputs } from '#config/runner';
import {
  getRawReferencePaths,
  isDefaultTsconfigPath,
  TsconfigInputError,
} from '#core/tsconfig/actions';
import { toPosixPath, toRelativePath } from '#utils/path';
import {
  createAutoEntrySelectionOptions,
  createCheckerEntrySelectionOptions,
  selectCheckerEntryPaths,
} from '../../../checkers/entry-selection';
import { hasDotSegment } from '../../../discovery-patterns';
import type { WorkspaceDescriptorCandidate } from '../types';

function isHiddenConfig(candidate: WorkspaceDescriptorCandidate): boolean {
  return (
    candidate.kind === 'tsconfig' &&
    hasDotSegment(
      toPosixPath(toRelativePath(candidate.ownerDirectory, candidate.path)),
    )
  );
}

function collectEntryPaths(
  config: ResolvedLiminaInputs,
  candidates: readonly WorkspaceDescriptorCandidate[],
): Set<string> {
  const owners = new Map(
    candidates
      .filter((candidate) => candidate.kind === 'tsconfig')
      .map((candidate) => [candidate.path, candidate.ownerDirectory]),
  );
  const context = {
    config,
    sourceConfigPaths: owners.keys().toArray(),
    packageRootForPath: (file: string) => owners.get(file),
  };
  const selections = [
    createAutoEntrySelectionOptions(config),
    ...getActiveCheckers(config).map(createCheckerEntrySelectionOptions),
  ];
  return new Set(
    selections.flatMap(
      (options) =>
        selectCheckerEntryPaths(context, options).effectiveEntryPaths,
    ),
  );
}

function readReferences(config: ResolvedLiminaInputs, file: string): string[] {
  try {
    return getRawReferencePaths(config, file);
  } catch (error) {
    // The graph parser reports malformed inputs. They cannot open other paths.
    if (error instanceof TsconfigInputError) return [];
    throw error;
  }
}

export type RegionDescriptorSelector = (
  candidates: WorkspaceDescriptorCandidate[],
) => WorkspaceDescriptorCandidate[];

// Recompute reachability after each output cut. Only a surviving entry or a
// declared reference can admit a hidden config, never its entire directory.
export function createRegionDescriptorSelector(
  config: ResolvedLiminaInputs,
  universe: readonly WorkspaceDescriptorCandidate[],
): RegionDescriptorSelector {
  const hidden = new Set(
    universe.filter(isHiddenConfig).map((candidate) => candidate.path),
  );
  if (hidden.size === 0) return (candidates) => candidates;
  const entries = collectEntryPaths(config, universe);
  const references = new Map<string, string[]>();
  return (candidates) => {
    const available = new Set(candidates.map((candidate) => candidate.path));
    const reached = entries.intersection(available);
    const pending = [...reached];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (!isDefaultTsconfigPath(file)) continue;
      const targets = references.get(file) ?? readReferences(config, file);
      references.set(file, targets);
      for (const target of targets) {
        if (!available.has(target) || reached.has(target)) continue;
        reached.add(target);
        pending.push(target);
      }
    }
    return candidates.filter(
      (candidate) => !hidden.has(candidate.path) || reached.has(candidate.path),
    );
  };
}
