import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { isDeepStrictEqual } from 'node:util';
import {
  assertValidEntryPaths,
  selectWorkspaceEntries,
  workspaceEntrySelectors,
  type WorkspaceEntrySelectors,
} from '../checkers/entry-selection';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import type { ResolvedCheckerEntrySelection } from './types';

function collectActiveEntryPaths(options: {
  autoEntryPaths: readonly string[];
  namedSelections: readonly ResolvedCheckerEntrySelection[];
}): string[] {
  return [
    ...new Set([
      ...options.autoEntryPaths,
      ...options.namedSelections.flatMap(
        (selection) => selection.selection.effectiveEntryPaths,
      ),
    ]),
  ].sort(compareCodeUnits);
}

interface OwnershipEntries {
  namedSelections: ResolvedCheckerEntrySelection[];
  activeEntryPaths: string[];
}

const pendingEntries = new WeakMap<
  WorkspaceRegionPathIndex,
  {
    config: ResolvedLiminaInputs;
    paths: readonly string[];
    selectors: WorkspaceEntrySelectors;
    entries: OwnershipEntries;
  }
>();

export async function resolveOwnershipEntries(options: {
  config: ResolvedLiminaInputs;
  sourceConfigPaths: readonly string[];
  activatedRegions: WorkspaceRegionPathIndex;
}): Promise<OwnershipEntries> {
  const { activatedRegions, config, sourceConfigPaths } = options;
  const previous = pendingEntries.get(activatedRegions);
  pendingEntries.delete(activatedRegions);
  const selectors = workspaceEntrySelectors(config);
  if (
    previous?.config === config &&
    previous.paths.length === sourceConfigPaths.length &&
    previous.paths.every((path, index) => path === sourceConfigPaths[index]) &&
    isDeepStrictEqual(previous.selectors, selectors)
  )
    return previous.entries;
  const { namedSelections, autoSelection } = selectWorkspaceEntries(
    {
      config,
      sourceConfigPaths,
      packageRootForPath: (file) =>
        activatedRegions.findPackageForPath(file)?.directory,
    },
    selectors,
  );
  for (const { checker, selection } of namedSelections) {
    assertValidEntryPaths({
      checkerName: checker.name,
      entryPaths: selection.includedEntryPaths,
      rootDir: options.config.rootDir,
    });
  }
  const entries = {
    namedSelections,
    activeEntryPaths: collectActiveEntryPaths({
      autoEntryPaths: autoSelection.effectiveEntryPaths,
      namedSelections,
    }),
  };
  pendingEntries.set(activatedRegions, {
    config,
    paths: [...sourceConfigPaths],
    ...structuredClone({ selectors, entries }),
  });
  return entries;
}
