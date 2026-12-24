import { observeAnalysisRead } from '#utils/analysis-input';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { canonicalProjectedPathSync } from '#utils/physical-file-identity';
import path from 'pathe';
import { escapePath, glob } from 'tinyglobby';
import { currentProfile } from '../../application/analysis/observability';
import { skippedDiscoveryDirectories } from '../discovery-patterns';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './validated-context';
import {
  areDescriptorStampsCurrent,
  findSourceInventory,
} from './validated/source-inventory';

export interface ActivatedPackageCandidateSelection {
  readonly dot?: boolean;
  readonly ignoreForPackage?: (packageDirectory: string) => readonly string[];
  readonly key: string;
  readonly matches: (filePath: string, packageDirectory: string) => boolean;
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
  pathIndex: WorkspaceRegionPathIndex,
  selection: ActivatedPackageCandidateSelection,
  stamps: ValidatedWorkspaceContext['descriptorStamps'],
): Promise<string[]> {
  const normalizedPackage = normalizeAbsolutePath(packageDirectory);
  const isSelectedCandidate = (filePath: string): boolean => {
    if (!selection.matches(filePath, normalizedPackage)) return false;
    // The cheap lexical ignores cannot see an alias of an output directory.
    const location = pathIndex.classifyPath(filePath);
    return location.package !== null && location.output === undefined;
  };
  const select = (files: readonly string[]) =>
    uniqueCodeUnitSortedStrings(
      files.map(normalizeAbsolutePath).filter(isSelectedCandidate),
    );
  const inventory = findSourceInventory(stamps, normalizedPackage);
  // The validated inventory already applied structural cuts. Only a fresh
  // walk needs the potentially large list of nested workspace ignores.
  const scan = async () => {
    const extraIgnores = selection.ignoreForPackage?.(normalizedPackage) ?? [];
    const ignore = [
      ...Array.from(skippedDiscoveryDirectories, (name) => `**/${name}/**`),
      ...collectStructuralIgnores(normalizedRoots, normalizedPackage),
      ...extraIgnores,
    ];
    const globOptions = {
      absolute: true as const,
      cwd: normalizedPackage,
      dot: selection.dot ?? true,
      followSymbolicLinks: false,
      ignore,
      onlyFiles: true,
    };
    return select(await glob('**/*', globOptions));
  };
  // The descriptor walk visits this package once, before Checker inference.
  // Reuse its unfiltered inventory only while all directory stamps agree.
  const current =
    inventory && areDescriptorStampsCurrent(inventory.descriptorStamps)
      ? inventory
      : undefined;
  const value = current ? select(current.sourceCandidates) : await scan();
  currentProfile()?.metric(
    'governance.proof.candidates',
    ['invocation'],
    'items',
    value.length,
  );
  currentProfile()?.metric(
    'governance.proof.inventory.reused',
    ['invocation'],
    'items',
    Number(current !== undefined),
  );
  const read = async () =>
    current && areDescriptorStampsCurrent(current.descriptorStamps)
      ? value
      : scan();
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
  selection: ActivatedPackageCandidateSelection,
  pathIndex: WorkspaceRegionPathIndex = new WorkspaceRegionPathIndex(context),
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
          context.descriptorStamps,
        ),
      ),
    )
  ).flat();

  return uniqueCodeUnitSortedStrings(candidates);
}
