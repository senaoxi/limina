import { observeAnalysisRead } from '#utils/analysis-input';
import { uniqueCodeUnitSortedStrings } from '#utils/collections';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import { canonicalProjectedPathSync } from '#utils/physical-file-identity';
import path from 'pathe';
import { escapePath, glob } from 'tinyglobby';
import { currentProfile } from '../../application/analysis/observability';
import {
  fixedDirectoryPattern,
  skippedDiscoveryDirectories,
} from '../discovery-patterns';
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

function projectInventoryFile(
  filePath: string,
  normalizedPackage: string,
  canonicalPackage: string,
): string | undefined {
  if (normalizedPackage.endsWith('/')) {
    if (!filePath.startsWith(normalizedPackage)) return undefined;
    if (canonicalPackage === normalizedPackage) return filePath;
    const suffix = filePath.slice(normalizedPackage.length);
    return canonicalPackage.endsWith('/')
      ? `${canonicalPackage}${suffix}`
      : `${canonicalPackage}/${suffix}`;
  }
  if (
    filePath.length <= normalizedPackage.length ||
    filePath.codePointAt(normalizedPackage.length) !== 47 ||
    !filePath.startsWith(normalizedPackage)
  ) {
    return undefined;
  }
  if (canonicalPackage === normalizedPackage) return filePath;
  const suffix = filePath.slice(normalizedPackage.length);
  return canonicalPackage.endsWith('/')
    ? `${canonicalPackage}${suffix.slice(1)}`
    : `${canonicalPackage}${suffix}`;
}

async function collectPackageCandidates(
  normalizedRoots: readonly string[],
  packageDirectory: string,
  canonicalPackage: string | undefined,
  pathIndex: WorkspaceRegionPathIndex,
  selection: ActivatedPackageCandidateSelection,
  stamps: ValidatedWorkspaceContext['descriptorStamps'],
): Promise<string[]> {
  const normalizedPackage = normalizeAbsolutePath(packageDirectory);
  const isSelectedCandidate = (
    filePath: string,
    inventoryRoot?: string,
  ): boolean => {
    if (!selection.matches(filePath, normalizedPackage)) return false;
    const canonicalFile =
      inventoryRoot === undefined
        ? undefined
        : projectInventoryFile(filePath, normalizedPackage, inventoryRoot);
    return pathIndex.isInsideActivatedRegion(
      filePath,
      canonicalFile === undefined
        ? undefined
        : pathIndex.classifyPhysicalPath(canonicalFile, filePath),
    );
  };
  const select = (files: readonly string[], inventoryRoot?: string) => {
    const selected: string[] = [];
    for (const rawFile of files) {
      const filePath = normalizeAbsolutePath(rawFile);
      if (isSelectedCandidate(filePath, inventoryRoot)) selected.push(filePath);
    }
    return uniqueCodeUnitSortedStrings(selected);
  };
  const inventory = findSourceInventory(stamps, normalizedPackage);
  // The validated inventory already applied structural cuts. Only a fresh
  // walk needs the potentially large list of nested workspace ignores.
  const scan = async () => {
    const extraIgnores = selection.ignoreForPackage?.(normalizedPackage) ?? [];
    const ignore = [
      ...skippedDiscoveryDirectories.map(
        (name) => `**/${fixedDirectoryPattern(name)}/**`,
      ),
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
  const value = current
    ? select(current.sourceCandidates, canonicalPackage)
    : await scan();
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
  const canonicalAlias =
    canonicalPackage === undefined
      ? canonicalPackageAlias(normalizedPackage)
      : canonicalPackage === normalizedPackage
        ? undefined
        : canonicalPackage;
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
  const canonicalByPackage = new Map<string, string>();
  for (const identity of context.packageIdentities) {
    canonicalByPackage.set(
      normalizeAbsolutePath(identity.package.directory),
      identity.canonicalDirectory,
    );
  }
  const candidates = (
    await Promise.all(
      context.packages.map((workspacePackage) =>
        collectPackageCandidates(
          normalizedRoots,
          workspacePackage.directory,
          canonicalByPackage.get(
            normalizeAbsolutePath(workspacePackage.directory),
          ),
          pathIndex,
          selection,
          context.descriptorStamps,
        ),
      ),
    )
  ).flat();

  return uniqueCodeUnitSortedStrings(candidates);
}
