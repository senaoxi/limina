import type { ResolvedLiminaConfig } from '#config/runner';
import { getRawReferencePaths } from '#core/tsconfig/actions';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { existsSync } from 'node:fs';
import path from 'pathe';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { TsconfigOwnershipResolution } from './source-types';

function isEmptyFilesArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

export function isReferenceOnlySolutionConfig(
  configObject: Record<string, unknown>,
): boolean {
  const conditions = [
    Object.hasOwn(configObject, 'references'),
    !Object.hasOwn(configObject, 'include'),
    !Object.hasOwn(configObject, 'files') ||
      isEmptyFilesArray(configObject.files),
  ];

  return conditions.every(Boolean);
}

function addExistingCandidate(
  candidates: string[],
  directory: string,
  workspaceLookup: WorkspaceLookupIndex,
): void {
  const candidate = normalizeAbsolutePath(
    path.join(directory, 'tsconfig.json'),
  );
  if (existsSync(candidate) && workspaceLookup.isSourceConfigPath(candidate)) {
    candidates.push(candidate);
  }
}

function getParentDirectory(
  currentDirectory: string,
  rootDirectory: string,
): string | null {
  if (currentDirectory === rootDirectory) {
    return null;
  }

  const parentDirectory = normalizeAbsolutePath(path.dirname(currentDirectory));
  return parentDirectory === currentDirectory ? null : parentDirectory;
}

function collectBareTsconfigPathCandidates(options: {
  filePath: string;
  rootDir: string;
  workspaceLookup: WorkspaceLookupIndex;
}): string[] {
  const candidates: string[] = [];
  const rootDirectory = normalizeAbsolutePath(options.rootDir);
  let currentDirectory: string | null = normalizeAbsolutePath(
    path.dirname(options.filePath),
  );

  while (
    currentDirectory &&
    isPathInsideDirectory(currentDirectory, rootDirectory)
  ) {
    addExistingCandidate(candidates, currentDirectory, options.workspaceLookup);
    currentDirectory = getParentDirectory(currentDirectory, rootDirectory);
  }

  return candidates;
}

interface ReachableConfigVisit {
  acceptedPath?: string;
  references: string[];
}

function isReachableOrdinaryConfig(
  configPath: string,
  workspaceLookup: WorkspaceLookupIndex,
): boolean {
  return (
    existsSync(configPath) && workspaceLookup.isSourceConfigPath(configPath)
  );
}

function visitReachableConfig(options: {
  config: ResolvedLiminaConfig;
  configPath: string;
  seen: Set<string>;
  workspaceLookup: WorkspaceLookupIndex;
}): ReachableConfigVisit {
  const normalizedPath = normalizeAbsolutePath(options.configPath);
  if (options.seen.has(normalizedPath)) {
    return { references: [] };
  }

  options.seen.add(normalizedPath);
  if (!isReachableOrdinaryConfig(normalizedPath, options.workspaceLookup)) {
    return { references: [] };
  }

  return {
    acceptedPath: normalizedPath,
    references:
      path.basename(normalizedPath) === 'tsconfig.json'
        ? getRawReferencePaths(options.config, normalizedPath)
        : [],
  };
}

function collectReachableOrdinaryTypecheckConfigPaths(options: {
  config: ResolvedLiminaConfig;
  rootConfigPath: string;
  workspaceLookup: WorkspaceLookupIndex;
}): string[] {
  const queue = getRawReferencePaths(options.config, options.rootConfigPath);
  const reachablePaths: string[] = [];
  const seen = new Set<string>();

  let index = 0;
  while (index < queue.length) {
    const configPath = queue[index++]!;
    const visit = visitReachableConfig({
      config: options.config,
      configPath,
      seen,
      workspaceLookup: options.workspaceLookup,
    });
    if (visit.acceptedPath) {
      reachablePaths.push(visit.acceptedPath);
    }
    queue.push(...visit.references);
  }

  return reachablePaths;
}

function createMissingOwnershipResolution(): TsconfigOwnershipResolution {
  return {
    matchedOwnerConfigPaths: [],
    searchedTsconfigPaths: [],
    status: 'missing',
    tsconfigPath: null,
  };
}

function createUnmatchedOwnershipResolution(
  searchedTsconfigPaths: string[],
): TsconfigOwnershipResolution {
  return {
    matchedOwnerConfigPaths: [],
    searchedTsconfigPaths,
    status: 'unmatched',
    tsconfigPath: searchedTsconfigPaths.at(-1) ?? null,
  };
}

export type TsconfigOwnershipResolver = (file: {
  fileName: string;
  ownerRootDir: string;
}) => TsconfigOwnershipResolution;

export function createTsconfigOwnershipResolver(options: {
  config: ResolvedLiminaConfig;
  getProjectFileSet: (configPath: string) => ReadonlySet<string>;
  workspaceLookup: WorkspaceLookupIndex;
}): TsconfigOwnershipResolver {
  const reachableByRoot = new Map<string, readonly string[]>();

  function getReachablePaths(rootConfigPath: string): readonly string[] {
    const cached = reachableByRoot.get(rootConfigPath);
    if (cached) return cached;

    const paths = collectReachableOrdinaryTypecheckConfigPaths({
      config: options.config,
      rootConfigPath,
      workspaceLookup: options.workspaceLookup,
    });
    reachableByRoot.set(rootConfigPath, paths);
    return paths;
  }

  return ({ fileName, ownerRootDir }) => {
    const candidatePaths = collectBareTsconfigPathCandidates({
      filePath: fileName,
      rootDir: ownerRootDir,
      workspaceLookup: options.workspaceLookup,
    });
    if (candidatePaths.length === 0) return createMissingOwnershipResolution();

    const searchedTsconfigPaths: string[] = [];
    for (const tsconfigPath of candidatePaths) {
      searchedTsconfigPaths.push(tsconfigPath);
      const matchedOwnerConfigPaths = options
        .getProjectFileSet(tsconfigPath)
        .has(fileName)
        ? [tsconfigPath]
        : getReachablePaths(tsconfigPath).filter((configPath) =>
            options.getProjectFileSet(configPath).has(fileName),
          );
      if (matchedOwnerConfigPaths.length === 0) continue;

      return {
        matchedOwnerConfigPaths,
        searchedTsconfigPaths,
        status: matchedOwnerConfigPaths.length === 1 ? 'matched' : 'multiple',
        tsconfigPath,
      };
    }

    return createUnmatchedOwnershipResolution(searchedTsconfigPaths);
  };
}
