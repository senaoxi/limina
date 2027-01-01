import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'pathe';
import { isPathInsideDirectory, normalizeAbsolutePath } from '../path';
import type { MutationAuthority } from './boundary-types';

export function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

export function getErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String(error.code)
    : undefined;
}

export function isMissingError(error: unknown): boolean {
  return getErrorCode(error) === 'ENOENT';
}

export function isInsideOrEqual(
  parentPath: string,
  childPath: string,
): boolean {
  return isPathInsideDirectory(childPath, parentPath);
}

export function statsIdentity(stats: BigIntStats): {
  dev: string;
  ino: string;
} {
  return { dev: String(stats.dev), ino: String(stats.ino) };
}

export async function lstatIfPresent(
  targetPath: string,
): Promise<BigIntStats | undefined> {
  try {
    return await lstat(targetPath, { bigint: true });
  } catch (error) {
    if (isMissingError(error)) {
      return undefined;
    }

    throw error;
  }
}

export function projectedCanonicalPath(
  authority: MutationAuthority,
  targetPath: string,
): string {
  return normalizeAbsolutePath(
    authority.trustedBaseCanonicalPath === authority.trustedBaseLogicalPath
      ? targetPath
      : path.join(
          authority.trustedBaseCanonicalPath,
          path.relative(authority.trustedBaseLogicalPath, targetPath),
        ),
  );
}
