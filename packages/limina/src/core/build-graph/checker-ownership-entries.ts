import { getActiveCheckers, type ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import {
  createAutoEntrySelectionOptions,
  createCheckerEntrySelectionOptions,
  resolveCheckerEntrySelection,
} from '../checkers/entry-selection';
import type { ResolvedCheckerEntrySelection } from './types';

async function collectNamedSelections(options: {
  config: ResolvedLiminaInputs;
  sourceConfigPaths: readonly string[];
}): Promise<ResolvedCheckerEntrySelection[]> {
  return Promise.all(
    getActiveCheckers(options.config).map(async (checker) => ({
      checker,
      selection: await resolveCheckerEntrySelection(
        {
          config: options.config,
          sourceConfigPaths: options.sourceConfigPaths,
        },
        createCheckerEntrySelectionOptions(checker),
      ),
    })),
  );
}

async function collectAutoEntryPaths(options: {
  config: ResolvedLiminaInputs;
  sourceConfigPaths: readonly string[];
  packageRootForPath?: (configPath: string) => string | undefined;
}): Promise<string[]> {
  const selection = await resolveCheckerEntrySelection(
    {
      config: options.config,
      sourceConfigPaths: options.sourceConfigPaths,
      packageRootForPath: options.packageRootForPath,
    },
    createAutoEntrySelectionOptions(options.config),
  );
  return selection.effectiveEntryPaths;
}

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
  const namedSelections = await collectNamedSelections(options);
  const autoEntryPaths = await collectAutoEntryPaths(options);
  return {
    namedSelections,
    activeEntryPaths: collectActiveEntryPaths({
      autoEntryPaths,
      namedSelections,
    }),
  };
}
