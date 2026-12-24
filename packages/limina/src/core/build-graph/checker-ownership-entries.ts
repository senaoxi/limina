import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import {
  assertValidEntryPaths,
  selectWorkspaceEntries,
} from '../checkers/entry-selection';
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

export async function resolveOwnershipEntries(options: {
  config: ResolvedLiminaInputs;
  sourceConfigPaths: readonly string[];
  packageRootForPath?: (configPath: string) => string | undefined;
}): Promise<{
  namedSelections: ResolvedCheckerEntrySelection[];
  activeEntryPaths: string[];
}> {
  const { namedSelections, autoSelection } = selectWorkspaceEntries(options);
  for (const { checker, selection } of namedSelections) {
    assertValidEntryPaths({
      checkerName: checker.name,
      entryPaths: selection.includedEntryPaths,
      rootDir: options.config.rootDir,
    });
  }
  return {
    namedSelections,
    activeEntryPaths: collectActiveEntryPaths({
      autoEntryPaths: autoSelection.effectiveEntryPaths,
      namedSelections,
    }),
  };
}
