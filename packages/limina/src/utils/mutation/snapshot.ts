import { createHash } from 'node:crypto';
import { compareCodeUnits } from '../collections';
import { normalizeAbsolutePath, normalizedParentDirectory } from '../path';
import { assertMutationAuthority } from './authority-base';
import {
  assertLogicalChainSafe,
  assertLogicalTargetContained,
  getCachedAuthorityFingerprint,
  type LogicalChainMemo,
} from './authority-chain';
import { stableJson } from './boundary-shared';
import {
  MutationBoundaryError,
  type MutationBoundarySnapshot,
  type MutationBoundaryTarget,
  type MutationNodeIdentity,
} from './boundary-types';
import { captureNodeIdentity, walkDirectorySubtree } from './identity';

interface SnapshotState {
  authorityFingerprints: Set<string>;
  chainMemo: LogicalChainMemo;
  entries: Map<string, MutationNodeIdentity>;
  walkedDirectories: Map<string, string>;
}

function hasWalkedAncestor(
  targetPath: string,
  fingerprint: string,
  walkedDirectories: ReadonlyMap<string, string>,
): boolean {
  let cursor = normalizedParentDirectory(targetPath);
  while (true) {
    if (walkedDirectories.get(cursor) === fingerprint) return true;
    const parent = normalizedParentDirectory(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function normalizeTargets(
  targets: readonly MutationBoundaryTarget[],
): MutationBoundaryTarget[] {
  return targets
    .map((target) => ({
      ...target,
      path: normalizeAbsolutePath(target.path),
    }))
    .sort(
      (left, right) =>
        compareCodeUnits(left.path, right.path) ||
        compareCodeUnits(left.kind, right.kind),
    );
}

function isDirectoryTargetFile(
  target: MutationBoundaryTarget,
  identity: MutationNodeIdentity,
): boolean {
  return target.kind === 'directory' && identity.kind === 'file';
}

function isFileTargetDirectory(
  target: MutationBoundaryTarget,
  identity: MutationNodeIdentity,
): boolean {
  return target.kind === 'file' && identity.kind === 'directory';
}

function assertTargetIdentityKind(
  target: MutationBoundaryTarget,
  identity: MutationNodeIdentity,
): void {
  if (isDirectoryTargetFile(target, identity)) {
    throw new MutationBoundaryError(
      `Writable directory target is an existing regular file: ${target.path}.`,
    );
  }

  if (isFileTargetDirectory(target, identity)) {
    throw new MutationBoundaryError(
      `Writable file target is an existing directory: ${target.path}.`,
    );
  }
}

function shouldWalkTarget(
  target: MutationBoundaryTarget,
  identity: MutationNodeIdentity,
): boolean {
  return (
    target.kind === 'directory' &&
    target.recursive === true &&
    identity.kind === 'directory'
  );
}

async function captureTarget(
  target: MutationBoundaryTarget,
  state: SnapshotState,
): Promise<void> {
  assertMutationAuthority(target.authority);
  const fingerprint = getCachedAuthorityFingerprint(target.authority);
  state.authorityFingerprints.add(fingerprint);
  if (
    target.kind === 'file' &&
    hasWalkedAncestor(target.path, fingerprint, state.walkedDirectories)
  ) {
    const existing = state.entries.get(target.path);
    if (existing !== undefined) {
      assertLogicalTargetContained(target.authority, target.path);
      assertTargetIdentityKind(target, existing);
      return;
    }
  }
  const observedStats = await assertLogicalChainSafe({
    authority: target.authority,
    memo: state.chainMemo,
    targetKind: target.kind,
    targetPath: target.path,
  });
  const identity = await captureNodeIdentity({
    authority: target.authority,
    observedStats,
    path: target.path,
  });
  assertTargetIdentityKind(target, identity);
  state.entries.set(target.path, identity);

  if (!shouldWalkTarget(target, identity)) return;
  await walkDirectorySubtree({
    authority: target.authority,
    entries: state.entries,
    rootPath: target.path,
    verifiedDirectories: state.chainMemo.verifiedDirectories,
  });
  state.walkedDirectories.set(target.path, fingerprint);
}

function createOrderedEntries(
  entries: ReadonlyMap<string, MutationNodeIdentity>,
): MutationBoundarySnapshot['entries'] {
  return [...entries]
    .sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([entryPath, identity]) => ({ identity, path: entryPath }));
}

function createStableIdentity(
  identity: MutationNodeIdentity,
): MutationNodeIdentity | Omit<MutationNodeIdentity, 'diagnosticNlink'> {
  if (identity.kind !== 'directory') {
    return identity;
  }

  return {
    canonicalPath: identity.canonicalPath,
    dev: identity.dev,
    ino: identity.ino,
    kind: identity.kind,
  };
}

function createStableEntries(
  entries: MutationBoundarySnapshot['entries'],
): unknown[] {
  return entries.map((entry) => ({
    identity: createStableIdentity(entry.identity),
    path: entry.path,
  }));
}

function createSnapshotFingerprint(options: {
  authorities: readonly string[];
  entries: MutationBoundarySnapshot['entries'];
}): string {
  return createHash('sha256')
    .update(
      stableJson({
        authorities: options.authorities,
        stableEntries: createStableEntries(options.entries),
      }),
    )
    .digest('hex');
}

const snapshotTargetConcurrency = 16;

async function captureTargetsBounded(
  targets: readonly MutationBoundaryTarget[],
  state: SnapshotState,
): Promise<void> {
  if (targets.length === 0) return;
  if (targets.length === 1) {
    await captureTarget(targets[0]!, state);
    return;
  }

  const completed = Promise.withResolvers<void>();
  let nextIndex = 0;
  let active = 0;
  let failure: { error: unknown } | undefined;

  async function runOne(target: MutationBoundaryTarget): Promise<void> {
    try {
      await captureTarget(target, state);
    } catch (error) {
      failure ??= { error };
    } finally {
      active -= 1;
      schedule();
    }
  }

  function schedule(): void {
    if (failure === undefined) {
      while (active < snapshotTargetConcurrency) {
        const target = targets[nextIndex];
        if (target === undefined) break;
        nextIndex += 1;
        active += 1;
        runOne(target);
      }
    }
    if (active > 0) return;
    if (failure === undefined) completed.resolve();
    else completed.reject(failure.error);
  }

  schedule();
  await completed.promise;
}

async function captureBoundarySnapshot(
  targets: readonly MutationBoundaryTarget[],
): Promise<MutationBoundarySnapshot> {
  const normalizedTargets = normalizeTargets(targets);
  const state: SnapshotState = {
    authorityFingerprints: new Set(),
    chainMemo: {
      pendingAuthorities: new Map(),
      pendingDirectories: new Map(),
      verifiedAuthorities: new Set(),
      verifiedDirectories: new Map(),
    },
    entries: new Map(),
    walkedDirectories: new Map(),
  };

  const recursiveTargets: MutationBoundaryTarget[] = [];
  const directTargets: MutationBoundaryTarget[] = [];
  for (const target of normalizedTargets) {
    if (target.kind === 'directory' && target.recursive === true) {
      recursiveTargets.push(target);
    } else {
      directTargets.push(target);
    }
  }

  for (const target of recursiveTargets) {
    await captureTarget(target, state);
  }
  await captureTargetsBounded(directTargets, state);

  const entries = createOrderedEntries(state.entries);
  const authorityFingerprints = [...state.authorityFingerprints].sort(
    compareCodeUnits,
  );
  return {
    authorityFingerprints,
    entries,
    fingerprint: createSnapshotFingerprint({
      authorities: authorityFingerprints,
      entries,
    }),
    targets: normalizedTargets,
  };
}

export async function preflightMutationBoundary(
  targets: readonly MutationBoundaryTarget[],
  previousFingerprint?: string,
): Promise<MutationBoundarySnapshot> {
  const prepared = await captureBoundarySnapshot(targets);
  if (prepared.fingerprint === previousFingerprint) return prepared;
  const rechecked = await captureBoundarySnapshot(targets);

  if (prepared.fingerprint !== rechecked.fingerprint) {
    throw new MutationBoundaryError(
      'Filesystem mutation boundary drifted during batch preflight.',
    );
  }

  return rechecked;
}

export async function recheckMutationBoundary(
  snapshot: MutationBoundarySnapshot,
): Promise<void> {
  const current = await captureBoundarySnapshot(snapshot.targets);

  if (current.fingerprint !== snapshot.fingerprint) {
    throw new MutationBoundaryError(
      'Filesystem mutation boundary drifted after preflight.',
    );
  }
}
