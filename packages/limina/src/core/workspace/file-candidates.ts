import { observeAnalysisRead } from '#utils/analysis-input';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { canonicalProjectedPathSync } from '#utils/physical-file-identity';
import path from 'pathe';
import rawPicomatch from 'picomatch';
import { escapePath, glob } from 'tinyglobby';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './validated-context';

export interface WorkspaceRegionFilePathIndex {
  isInsideActivatedRegion(filePath: string): boolean;
}

export interface ActivatedPackageCandidateSelection {
  readonly ignoreForPackage?: (packageDirectory: string) => readonly string[];
  readonly key: string;
  readonly matches: (filePath: string) => boolean;
}

const picomatch = rawPicomatch as unknown as (
  pattern: string,
  options?: { dot?: boolean; posixSlashes?: boolean },
) => (value: string) => boolean;

export function createCandidateGlobMatcher(
  patterns: readonly string[],
): (relativePath: string) => boolean {
  const positives = patterns
    .filter((pattern) => !pattern.startsWith('!'))
    .map((pattern) => picomatch(pattern, { dot: true, posixSlashes: true }));
  const negatives = patterns
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) =>
      picomatch(pattern.slice(1), { dot: true, posixSlashes: true }),
    );

  return (relativePath) =>
    positives.some((matches) => matches(relativePath)) &&
    negatives.every((matches) => !matches(relativePath));
}

function normalizeStructuralRoots(
  context: ValidatedWorkspaceContext,
): readonly string[] {
  const unique = new Set<string>();
  for (const workspacePackage of context.packages)
    unique.add(normalizeAbsolutePath(workspacePackage.directory));
  for (const boundary of context.boundaries)
    unique.add(normalizeAbsolutePath(boundary.rootDir));
  return [...unique];
}

function collectStructuralIgnores(
  normalizedRoots: readonly string[],
  packageDirectory: string,
): string[] {
  const normalizedPackage = normalizeAbsolutePath(packageDirectory);
  const prefix = normalizedPackage.endsWith('/')
    ? normalizedPackage
    : `${normalizedPackage}/`;
  const patterns: string[] = [];
  for (const candidateRoot of normalizedRoots) {
    if (
      candidateRoot.length > prefix.length &&
      candidateRoot.startsWith(prefix)
    ) {
      patterns.push(`${escapePath(candidateRoot.slice(prefix.length))}/**`);
    }
  }
  return patterns;
}

function canonicalPackageAlias(normalizedPackage: string): string | undefined {
  try {
    const canonical = normalizeAbsolutePath(
      canonicalProjectedPathSync(normalizedPackage),
    );
    return canonical === normalizedPackage ? undefined : canonical;
  } catch {
    return undefined;
  }
}

function remapCanonicalPackagePath(
  filePath: string,
  canonicalAlias: string,
  normalizedPackage: string,
): string {
  return normalizeAbsolutePath(
    path.join(normalizedPackage, path.relative(canonicalAlias, filePath)),
  );
}

async function collectPackageCandidates(
  normalizedRoots: readonly string[],
  packageDirectory: string,
  pathIndex: WorkspaceRegionFilePathIndex,
  selection?: ActivatedPackageCandidateSelection,
): Promise<string[]> {
  const normalizedPackage = normalizeAbsolutePath(packageDirectory);
  const extraIgnores = selection?.ignoreForPackage?.(normalizedPackage) ?? [];
  const ignore = [
    '**/.git/**',
    '**/.limina/**',
    '**/node_modules/**',
    ...collectStructuralIgnores(normalizedRoots, normalizedPackage),
    ...extraIgnores,
  ];
  const globOptions = {
    absolute: true as const,
    cwd: normalizedPackage,
    dot: true,
    followSymbolicLinks: false,
    ignore,
    onlyFiles: true,
  };
  if (selection === undefined) {
    const read = () => glob('**/*', globOptions);
    const value = await read();
    observeAnalysisRead({
      path: normalizedPackage,
      descriptor: {
        kind: 'glob',
        patterns: ['**/*'],
        options: globOptions,
      },
      key: `candidates:${normalizedPackage}`,
      value,
      read,
    });
    return value;
  }
  const isSelectedCandidate = (filePath: string): boolean =>
    pathIndex.isInsideActivatedRegion(filePath) && selection.matches(filePath);
  const read = async (): Promise<string[]> =>
    uniqueCodeUnitSortedStrings(
      (await glob('**/*', globOptions))
        .map(normalizeAbsolutePath)
        .filter(isSelectedCandidate),
    );
  const value = await read();
  const canonicalAlias = canonicalPackageAlias(normalizedPackage);
  observeAnalysisRead({
    path: normalizedPackage,
    key: JSON.stringify(['candidates', normalizedPackage, selection.key]),
    membership: {
      mayChangeWith(file: string): boolean {
        const normalized = normalizeAbsolutePath(file);
        return isPathInsideDirectory(normalized, normalizedPackage)
          ? isSelectedCandidate(normalized)
          : canonicalAlias !== undefined &&
              isPathInsideDirectory(normalized, canonicalAlias) &&
              isSelectedCandidate(
                remapCanonicalPackagePath(
                  normalized,
                  canonicalAlias,
                  normalizedPackage,
                ),
              );
      },
    },
    value,
    read,
  });
  return value;
}

export async function collectActivatedPackageFileCandidates(
  context: ValidatedWorkspaceContext,
  pathIndex: WorkspaceRegionFilePathIndex = new WorkspaceRegionPathIndex(
    context,
  ),
  selection?: ActivatedPackageCandidateSelection,
): Promise<string[]> {
  const normalizedRoots = normalizeStructuralRoots(context);
  const candidates = (
    await Promise.all(
      context.packages.map((workspacePackage) =>
        collectPackageCandidates(
          normalizedRoots,
          workspacePackage.directory,
          pathIndex,
          selection,
        ),
      ),
    )
  ).flat();

  return [...new Set(candidates.map(normalizeAbsolutePath))]
    .filter(
      (filePath) =>
        selection !== undefined || pathIndex.isInsideActivatedRegion(filePath),
    )
    .sort((left, right) => left.localeCompare(right));
}
