import {
  getActiveCheckers,
  getAutoCheckerConfig,
  type ResolvedCheckerConfig,
  type ResolvedLiminaInputs,
} from '#config/runner';
import {
  normalizeAbsolutePath,
  toPosixPath,
  toRelativePath,
} from '#utils/path';
import { createDiscoveryMatcher } from '../discovery-patterns';
import { isDefaultTsconfigPath } from '../tsconfig/config-paths';
import {
  type ProcessedEntryPatterns,
  processEntryPatterns,
} from './entry-patterns';

export interface CheckerEntrySelection {
  effectiveEntryPaths: string[];
  includedEntryPaths: string[];
}

export interface CheckerEntrySelectionContext {
  config: ResolvedLiminaInputs;
  sourceConfigPaths: readonly string[];
  packageRootForPath?: (configPath: string) => string | undefined;
}

export interface CheckerEntrySelectionOptions {
  checkerName: string;
  exclude: readonly string[];
  include: readonly string[];
  matchRelativeToPackageRoot?: boolean;
}

function filterExcludedEntries(
  config: ResolvedLiminaInputs,
  includedEntryPaths: readonly string[],
  excludePatterns: readonly string[],
): string[] {
  const patterns = processEntryPatterns(config.rootDir, excludePatterns);

  if (patterns.positive.length === 0) {
    return [...includedEntryPaths];
  }

  const isExcluded = createDiscoveryMatcher(patterns.positive, 'exclude');
  const isRestored = createDiscoveryMatcher(patterns.negative, 'exclude');
  return includedEntryPaths.filter((entryPath) => {
    const relative = toPosixPath(toRelativePath(config.rootDir, entryPath));
    return !isExcluded(relative) || isRestored(relative);
  });
}

function entryRelativePath(
  configPath: string,
  rootDirectory: string,
  packageRootForPath?: (configPath: string) => string | undefined,
): string {
  const ownerDirectory = packageRootForPath?.(configPath);
  if (ownerDirectory !== undefined) {
    const local = toPosixPath(toRelativePath(ownerDirectory, configPath));
    if (local !== '' && !local.startsWith('../')) return local;
  }
  return toPosixPath(toRelativePath(rootDirectory, configPath));
}

function collectIncludedEntryPaths(
  context: CheckerEntrySelectionContext,
  includePatterns: ProcessedEntryPatterns,
  shouldMatchRelativeToPackageRoot = false,
): string[] {
  const isIncluded = createDiscoveryMatcher(
    includePatterns.positive,
    'include',
  );
  const isRemoved = createDiscoveryMatcher(includePatterns.negative, 'exclude');
  const packageRootForPath = shouldMatchRelativeToPackageRoot
    ? context.packageRootForPath
    : undefined;
  const discoveredPaths = context.sourceConfigPaths.filter((configPath) => {
    const relative = entryRelativePath(
      configPath,
      context.config.rootDir,
      packageRootForPath,
    );
    return isIncluded(relative) && !isRemoved(relative);
  });

  return [...new Set(discoveredPaths.map(normalizeAbsolutePath))].sort(
    (left, right) => left.localeCompare(right),
  );
}

function formatInvalidEntryError(options: {
  checkerName: string;
  invalidEntryPaths: readonly string[];
  rootDir: string;
}): string {
  return [
    'Checker include matched non-entry tsconfig files:',
    `  checker: ${options.checkerName}`,
    ...options.invalidEntryPaths.map(
      (configPath) => `  - ${toRelativePath(options.rootDir, configPath)}`,
    ),
    '  reason: checker.include may only match tsconfig.json entry files; non-standard tsconfig.*.json files become Limina-managed only when referenced from a managed tsconfig.json entry.',
  ].join('\n');
}

export class CheckerEntryInputError extends Error {}

export function assertValidEntryPaths(options: {
  checkerName: string;
  entryPaths: readonly string[];
  rootDir: string;
}): void {
  const invalidEntryPaths = options.entryPaths.filter(
    (configPath) => !isDefaultTsconfigPath(configPath),
  );

  if (invalidEntryPaths.length > 0) {
    throw new CheckerEntryInputError(
      formatInvalidEntryError({
        checkerName: options.checkerName,
        invalidEntryPaths,
        rootDir: options.rootDir,
      }),
    );
  }
}

export function selectCheckerEntryPaths(
  context: CheckerEntrySelectionContext,
  options: CheckerEntrySelectionOptions,
): CheckerEntrySelection {
  const includePatterns = processEntryPatterns(
    context.config.rootDir,
    options.include,
  );
  const includedEntryPaths = collectIncludedEntryPaths(
    context,
    includePatterns,
    options.matchRelativeToPackageRoot,
  );

  return {
    effectiveEntryPaths: filterExcludedEntries(
      context.config,
      includedEntryPaths,
      options.exclude,
    ),
    includedEntryPaths,
  };
}

export function createCheckerEntrySelectionOptions(
  checker: ResolvedCheckerConfig,
): CheckerEntrySelectionOptions {
  return {
    checkerName: checker.name,
    exclude: checker.exclude,
    include: checker.include,
  };
}

export async function resolveCheckerEntrySelection(
  context: CheckerEntrySelectionContext,
  options: CheckerEntrySelectionOptions,
): Promise<CheckerEntrySelection> {
  const selection = selectCheckerEntryPaths(context, options);
  assertValidEntryPaths({
    checkerName: options.checkerName,
    entryPaths: selection.includedEntryPaths,
    rootDir: context.config.rootDir,
  });
  return selection;
}

export function createAutoEntrySelectionOptions(
  config: ResolvedLiminaInputs,
): CheckerEntrySelectionOptions {
  return {
    checkerName: '__auto__',
    exclude: getAutoCheckerConfig(config.regions?.checkers).exclude ?? [],
    include: ['**/tsconfig.json'],
    matchRelativeToPackageRoot: true,
  };
}

export interface WorkspaceEntrySelectors {
  rootDir: string;
  checkers: ResolvedCheckerConfig[];
  auto: CheckerEntrySelectionOptions;
}

export function workspaceEntrySelectors(
  config: ResolvedLiminaInputs,
): WorkspaceEntrySelectors {
  const checkers = getActiveCheckers(config);
  const auto = createAutoEntrySelectionOptions(config);
  return {
    rootDir: config.rootDir,
    checkers,
    auto: { ...auto, exclude: [...auto.exclude] },
  };
}

// Visibility can still change during workspace discovery. Validate named
// selectors only against the stable candidate set used by the Checker.
export function selectWorkspaceEntries(
  context: CheckerEntrySelectionContext,
  selectors: WorkspaceEntrySelectors = workspaceEntrySelectors(context.config),
): {
  autoSelection: CheckerEntrySelection;
  namedSelections: {
    checker: ResolvedCheckerConfig;
    selection: CheckerEntrySelection;
  }[];
} {
  const namedSelections = selectors.checkers.map((checker) => ({
    checker,
    selection: selectCheckerEntryPaths(
      context,
      createCheckerEntrySelectionOptions(checker),
    ),
  }));
  const autoSelection = selectCheckerEntryPaths(context, selectors.auto);
  return { autoSelection, namedSelections };
}
