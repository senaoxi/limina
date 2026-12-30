import type { BigIntStats as FileSystemStats } from 'node:fs';
import path from 'pathe';
import { normalizeAbsolutePath, normalizedJoinChild } from '../path';
import {
  assertAuthorityIdentityCurrent,
  assertMutationAuthority,
  authorityFingerprint,
} from './authority-base';
import {
  isInsideOrEqual,
  lstatIfPresent,
  projectedCanonicalPath,
  stableJson,
} from './boundary-shared';
import {
  type MutationAuthority,
  MutationBoundaryError,
} from './boundary-types';

/**
Per-snapshot-pass memo; never retained across separate capture rounds.
*/
export interface LogicalChainMemo {
  readonly pendingAuthorities?: Map<string, Promise<void>>;
  readonly pendingDirectories?: Map<string, Promise<boolean>>;
  readonly verifiedAuthorities: Set<string>;
  readonly verifiedDirectories: Map<string, boolean>;
}

export interface ObservedLeafStats {
  readonly stats: FileSystemStats | undefined;
}

const cachedAuthorityFingerprints = new WeakMap<MutationAuthority, string>();
const cachedTrustedBaseFingerprints = new WeakMap<MutationAuthority, string>();

export function getCachedAuthorityFingerprint(
  authority: MutationAuthority,
): string {
  let fingerprint = cachedAuthorityFingerprints.get(authority);
  if (fingerprint === undefined) {
    fingerprint = authorityFingerprint(authority);
    cachedAuthorityFingerprints.set(authority, fingerprint);
  }
  return fingerprint;
}

function getCachedTrustedBaseFingerprint(authority: MutationAuthority): string {
  let fingerprint = cachedTrustedBaseFingerprints.get(authority);
  if (fingerprint === undefined) {
    fingerprint = stableJson({
      trustedBaseIdentity: authority.trustedBaseIdentity,
      trustedBaseLogicalPath: authority.trustedBaseLogicalPath,
    });
    cachedTrustedBaseFingerprints.set(authority, fingerprint);
  }
  return fingerprint;
}

function assertAuthorityTargetContained(
  authority: MutationAuthority,
  targetPath: string,
): void {
  if (!isInsideOrEqual(authority.logicalMutationRoot, targetPath)) {
    throw new MutationBoundaryError(
      `Mutation target escapes its exact authority: ${targetPath}.`,
    );
  }
}

function assertExactFileAuthority(
  authority: MutationAuthority,
  targetPath: string,
): void {
  if (authority.scope !== 'file') {
    return;
  }

  if (targetPath !== authority.logicalMutationRoot) {
    throw new MutationBoundaryError(
      `File mutation authority only permits its exact target: ${targetPath}.`,
    );
  }
}

function getTrustedBaseRelativePath(
  authority: MutationAuthority,
  targetPath: string,
): string {
  if (!isInsideOrEqual(authority.trustedBaseLogicalPath, targetPath)) {
    throw new MutationBoundaryError(
      `Mutation target escapes its trusted base: ${targetPath}.`,
    );
  }

  return path.relative(authority.trustedBaseLogicalPath, targetPath);
}

function assertOrdinaryDirectory(
  targetPath: string,
  stats: FileSystemStats,
): void {
  if (stats.isSymbolicLink()) {
    throw new MutationBoundaryError(
      `Mutation boundary crosses a symbolic link or junction: ${targetPath}.`,
    );
  }

  if (!stats.isDirectory()) {
    throw new MutationBoundaryError(
      `Mutation boundary component is not a directory: ${targetPath}.`,
    );
  }
}

function assertRegularFile(targetPath: string, stats: FileSystemStats): void {
  if (stats.isSymbolicLink()) {
    throw new MutationBoundaryError(
      `Mutation target is a symbolic link or junction: ${targetPath}.`,
    );
  }

  if (!stats.isFile()) {
    throw new MutationBoundaryError(
      `Mutation file target is not a regular file: ${targetPath}.`,
    );
  }
}

function shouldRequireDirectory(options: {
  final: boolean;
  targetKind: 'directory' | 'file';
}): boolean {
  return !options.final || options.targetKind === 'directory';
}

function assertExistingSegment(options: {
  final: boolean;
  path: string;
  stats: FileSystemStats;
  targetKind: 'directory' | 'file';
}): void {
  if (shouldRequireDirectory(options)) {
    assertOrdinaryDirectory(options.path, options.stats);
    return;
  }

  assertRegularFile(options.path, options.stats);
}

async function inspectLogicalSegment(options: {
  cursor: string;
  final: boolean;
  targetKind: 'directory' | 'file';
}): Promise<{ missing: boolean; stats: FileSystemStats | undefined }> {
  const stats = await lstatIfPresent(options.cursor);

  if (stats === undefined) {
    return { missing: true, stats: undefined };
  }

  assertExistingSegment({
    final: options.final,
    path: options.cursor,
    stats,
    targetKind: options.targetKind,
  });
  return { missing: false, stats };
}

function getRelativePathSegments(relativePath: string): string[] {
  return relativePath === '' ? [] : relativePath.split(path.sep);
}

async function verifyAuthorityMemoized(
  authority: MutationAuthority,
  memo: LogicalChainMemo,
): Promise<void> {
  assertMutationAuthority(authority);
  const fingerprint = getCachedTrustedBaseFingerprint(authority);
  if (memo.verifiedAuthorities.has(fingerprint)) return;

  const pending = memo.pendingAuthorities?.get(fingerprint);
  if (pending !== undefined) {
    await pending;
    return;
  }

  const verification = (async () => {
    await assertAuthorityIdentityCurrent(authority);
    memo.verifiedAuthorities.add(fingerprint);
  })();
  memo.pendingAuthorities?.set(fingerprint, verification);
  try {
    await verification;
  } finally {
    if (memo.pendingAuthorities?.get(fingerprint) === verification) {
      memo.pendingAuthorities.delete(fingerprint);
    }
  }
}

async function assertLogicalSegmentsSafe(options: {
  authority: MutationAuthority;
  memo?: LogicalChainMemo;
  relativePath: string;
  targetKind: 'directory' | 'file';
}): Promise<ObservedLeafStats | undefined> {
  const segments = getRelativePathSegments(options.relativePath);
  if (segments.length === 0) return undefined;

  let cursor = options.authority.trustedBaseLogicalPath;
  let isMissingAncestor = false;
  let leafStats: ObservedLeafStats | undefined;

  for (const [index, segment] of segments.entries()) {
    cursor = normalizedJoinChild(cursor, segment);

    if (isMissingAncestor) continue;
    const isFinal = index === segments.length - 1;
    const isDirectorySegment = shouldRequireDirectory({
      final: isFinal,
      targetKind: options.targetKind,
    });
    if (isDirectorySegment && options.memo !== undefined) {
      const cached = options.memo.verifiedDirectories.get(cursor);
      if (cached !== undefined) {
        isMissingAncestor = !cached;
        if (isFinal && isMissingAncestor) {
          leafStats = { stats: undefined };
        }
        continue;
      }
      const pending = options.memo.pendingDirectories?.get(cursor);
      if (pending !== undefined) {
        isMissingAncestor = await pending;
        if (isFinal && isMissingAncestor) {
          leafStats = { stats: undefined };
        }
        continue;
      }

      const directoryPath = cursor;
      const memo = options.memo;
      let inspectedStats: FileSystemStats | undefined;
      const verification = (async () => {
        const inspected = await inspectLogicalSegment({
          cursor: directoryPath,
          final: isFinal,
          targetKind: options.targetKind,
        });
        inspectedStats = inspected.stats;
        memo.verifiedDirectories.set(directoryPath, !inspected.missing);
        return inspected.missing;
      })();
      memo.pendingDirectories?.set(directoryPath, verification);
      try {
        isMissingAncestor = await verification;
      } finally {
        if (memo.pendingDirectories?.get(directoryPath) === verification) {
          memo.pendingDirectories.delete(directoryPath);
        }
      }
      if (isFinal) {
        leafStats = { stats: inspectedStats };
      }
      continue;
    }

    const inspected = await inspectLogicalSegment({
      cursor,
      final: isFinal,
      targetKind: options.targetKind,
    });
    isMissingAncestor = inspected.missing;
    if (isFinal) {
      leafStats = { stats: inspected.stats };
    }
  }

  return isMissingAncestor && leafStats === undefined
    ? { stats: undefined }
    : leafStats;
}

function assertProjectedPathContained(
  authority: MutationAuthority,
  targetPath: string,
  projected: string,
): void {
  if (!isInsideOrEqual(authority.canonicalMutationRoot, projected)) {
    throw new MutationBoundaryError(
      `Mutation target escapes its canonical authority: ${targetPath}.`,
    );
  }
}

function assertProjectedFilePathExact(
  authority: MutationAuthority,
  targetPath: string,
  projected: string,
): void {
  if (authority.scope !== 'file') {
    return;
  }

  if (projected !== authority.canonicalMutationRoot) {
    throw new MutationBoundaryError(
      `Mutation target does not match its canonical file authority: ${targetPath}.`,
    );
  }
}

function assertCanonicalTargetContained(
  authority: MutationAuthority,
  targetPath: string,
): void {
  const projected = projectedCanonicalPath(authority, targetPath);
  assertProjectedPathContained(authority, targetPath, projected);
  assertProjectedFilePathExact(authority, targetPath, projected);
}

export function assertLogicalTargetContained(
  authority: MutationAuthority,
  targetPath: string,
): void {
  const normalized = normalizeAbsolutePath(targetPath);
  assertAuthorityTargetContained(authority, normalized);
  assertExactFileAuthority(authority, normalized);
  assertCanonicalTargetContained(authority, normalized);
}

export async function assertLogicalChainSafe(options: {
  authority: MutationAuthority;
  memo?: LogicalChainMemo;
  targetPath: string;
  targetKind: 'directory' | 'file';
}): Promise<ObservedLeafStats | undefined> {
  if (options.memo === undefined) {
    await assertAuthorityIdentityCurrent(options.authority);
  } else {
    await verifyAuthorityMemoized(options.authority, options.memo);
  }
  const targetPath = normalizeAbsolutePath(options.targetPath);
  assertAuthorityTargetContained(options.authority, targetPath);
  assertExactFileAuthority(options.authority, targetPath);
  const relativePath = getTrustedBaseRelativePath(
    options.authority,
    targetPath,
  );
  const leafStats = await assertLogicalSegmentsSafe({
    authority: options.authority,
    memo: options.memo,
    relativePath,
    targetKind: options.targetKind,
  });
  assertCanonicalTargetContained(options.authority, targetPath);
  return leafStats;
}
