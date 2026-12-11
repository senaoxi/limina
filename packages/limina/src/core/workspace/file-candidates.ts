import { observeAnalysisRead } from '#utils/analysis-input';
import { normalizeAbsolutePath } from '#utils/path';
import rawPicomatch from 'picomatch';
import { escapePath, glob } from 'tinyglobby';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './validated-context';

export interface WorkspaceRegionFilePathIndex {
  isInsideActivatedRegion(filePath: string): boolean;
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

async function collectPackageCandidates(
  normalizedRoots: readonly string[],
  packageDirectory: string,
): Promise<string[]> {
  const ignore = [
    '**/.git/**',
    '**/.limina/**',
    '**/node_modules/**',
    ...collectStructuralIgnores(normalizedRoots, packageDirectory),
  ];
  const read = () =>
    glob('**/*', {
      absolute: true,
      cwd: packageDirectory,
      dot: true,
      followSymbolicLinks: false,
      ignore,
      onlyFiles: true,
    });
  const value = await read();
  observeAnalysisRead({
    path: packageDirectory,
    descriptor: {
      kind: 'glob',
      patterns: ['**/*'],
      options: {
        absolute: true,
        cwd: packageDirectory,
        dot: true,
        followSymbolicLinks: false,
        onlyFiles: true,
        ignore,
      },
    },
    key: `candidates:${packageDirectory}`,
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
): Promise<string[]> {
  const normalizedRoots = normalizeStructuralRoots(context);
  const candidates = (
    await Promise.all(
      context.packages.map((workspacePackage) =>
        collectPackageCandidates(normalizedRoots, workspacePackage.directory),
      ),
    )
  ).flat();

  return [...new Set(candidates.map(normalizeAbsolutePath))]
    .filter((filePath) => pathIndex.isInsideActivatedRegion(filePath))
    .sort((left, right) => left.localeCompare(right));
}
