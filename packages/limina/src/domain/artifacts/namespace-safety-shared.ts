import { isNormalizedPosixAbsolutePath } from '#utils/path';
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'pathe';
import {
  ArtifactNamespaceContainmentError,
  assertArtifactPathLexicallyContained,
  assertLiminaArtifactNamespace,
  isArtifactPathInsideOrEqual,
  type LiminaArtifactNamespace,
  normalizeArtifactAbsolutePath,
} from './namespace-core';

const isWindows = process.platform === 'win32';

export type ArtifactPathSafetyRole =
  | 'parent-directory'
  | 'target-directory'
  | 'target-file';
export type ArtifactTargetKind = 'directory' | 'file';

type SafetyStats = Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile'>;

interface StatsSafetyValidator {
  applies(roles: ReadonlySet<ArtifactPathSafetyRole>): boolean;
  message(targetPath: string): string;
  valid(stats: SafetyStats): boolean;
}

const statsSafetyValidators: readonly StatsSafetyValidator[] = [
  {
    applies: () => true,
    message: (targetPath) =>
      `Generated-artifact mutation crosses a symbolic link: ${targetPath}.`,
    valid: (stats) => !stats.isSymbolicLink(),
  },
  {
    applies: (roles) => roles.has('parent-directory'),
    message: (targetPath) =>
      `Generated-artifact parent is not a directory: ${targetPath}.`,
    valid: (stats) => stats.isDirectory(),
  },
  {
    applies: (roles) => roles.has('target-file'),
    message: (targetPath) =>
      `Generated-artifact target is not a regular file: ${targetPath}.`,
    valid: (stats) => stats.isFile(),
  },
  {
    applies: (roles) => roles.has('target-directory'),
    message: (targetPath) =>
      `Generated-artifact target is not a directory: ${targetPath}.`,
    valid: (stats) => stats.isDirectory(),
  },
];

function getErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function lstatIfPresent(
  targetPath: string,
): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return undefined;
    }

    throw error;
  }
}

function isValidatorFails(options: {
  roles: ReadonlySet<ArtifactPathSafetyRole>;
  stats: SafetyStats;
  validator: StatsSafetyValidator;
}): boolean {
  return (
    options.validator.applies(options.roles) &&
    !options.validator.valid(options.stats)
  );
}

export function assertArtifactPathStatsSafe(
  targetPath: string,
  stats: SafetyStats,
  roles: ReadonlySet<ArtifactPathSafetyRole>,
): void {
  const invalid = statsSafetyValidators.find((validator) =>
    isValidatorFails({ roles, stats, validator }),
  );

  if (invalid !== undefined) {
    throw new ArtifactNamespaceContainmentError(invalid.message(targetPath));
  }
}

export function assertProjectedCanonicalContainment(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
): string {
  assertLiminaArtifactNamespace(namespace);
  const normalizedTarget = normalizeArtifactAbsolutePath(targetPath);
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(normalizedTarget) &&
    isNormalizedPosixAbsolutePath(namespace.rootDir) &&
    isNormalizedPosixAbsolutePath(namespace.canonicalRootDir)
  ) {
    if (!isArtifactPathInsideOrEqual(namespace.rootDir, normalizedTarget)) {
      throw new ArtifactNamespaceContainmentError(
        `Generated-artifact path escapes the trusted namespace: ${targetPath}.`,
      );
    }
    const relative =
      normalizedTarget === namespace.rootDir
        ? ''
        : namespace.rootDir === '/'
          ? normalizedTarget.slice(1)
          : normalizedTarget.slice(namespace.rootDir.length + 1);
    const canonicalTarget =
      relative.length === 0
        ? namespace.canonicalRootDir
        : namespace.canonicalRootDir === '/'
          ? `/${relative}`
          : `${namespace.canonicalRootDir}/${relative}`;
    if (
      !isArtifactPathInsideOrEqual(namespace.canonicalRootDir, canonicalTarget)
    ) {
      throw new ArtifactNamespaceContainmentError(
        `Generated-artifact path escapes the canonical namespace: ${targetPath}.`,
      );
    }
    return normalizedTarget;
  }
  assertArtifactPathLexicallyContained(namespace, normalizedTarget);
  const projectedCanonicalTarget = path.join(
    namespace.canonicalRootDir,
    path.relative(namespace.rootDir, normalizedTarget),
  );
  const canonicalTarget = normalizeArtifactAbsolutePath(
    projectedCanonicalTarget,
  );

  if (
    !isArtifactPathInsideOrEqual(namespace.canonicalRootDir, canonicalTarget)
  ) {
    throw new ArtifactNamespaceContainmentError(
      `Generated-artifact path escapes the canonical namespace: ${targetPath}.`,
    );
  }

  return normalizedTarget;
}

export function getRelativeSegments(
  namespace: LiminaArtifactNamespace,
  targetPath: string,
): string[] {
  if (
    !isWindows &&
    isNormalizedPosixAbsolutePath(namespace.rootDir) &&
    isNormalizedPosixAbsolutePath(targetPath)
  ) {
    if (targetPath === namespace.rootDir) return [];
    if (namespace.rootDir === '/') return targetPath.slice(1).split('/');
    if (
      targetPath.length > namespace.rootDir.length &&
      targetPath.codePointAt(namespace.rootDir.length) === 47 &&
      targetPath.startsWith(namespace.rootDir)
    ) {
      return targetPath.slice(namespace.rootDir.length + 1).split('/');
    }
  }
  const relative = path.relative(namespace.rootDir, targetPath);
  return relative === '' ? [] : relative.split(path.sep);
}
