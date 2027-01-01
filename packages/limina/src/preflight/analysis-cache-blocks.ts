import {
  formatConfigFileStamp,
  liveConfigFileStamp,
} from '#utils/config-file-stamp';
import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
  unlinkSync,
} from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'pathe';
import { currentProfile } from '../application/analysis/observability';
import { hasCode, readExactly } from '../core/analysis-cache/evidence-spool-io';
import { analysisHash } from '../core/analysis-cache/identity';
import type { ResidentPublication } from '../core/analysis-cache/resident-block';
import type { SnapshotPublication } from '../core/analysis-cache/snapshot-records';
import {
  ANALYSIS_STORAGE,
  analysisBlockDigest,
  type AnalysisBlockReference,
  type AnalysisSnapshotIndex,
  captureProjectBlocks,
  type EncodedBlock,
} from '../core/analysis-cache/snapshot-shards';
import {
  ArtifactNamespaceContainmentError,
  assertArtifactPathLexicallyContained,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  type ArtifactPathSafetyRole,
  assertArtifactPathStatsSafe,
  assertProjectedCanonicalContainment,
  getRelativeSegments,
  lstatIfPresent,
} from '../domain/artifacts/namespace-safety-shared';
import {
  recordSnapshotIo,
  type SnapshotReadOperation,
  snapshotWriteObserver,
} from './profile-metrics';

const blockRetryDelaysMs = [10, 25, 50] as const;
const blockWaitSlot = new Int32Array(new SharedArrayBuffer(4));
const maxConcurrentBlockIo = 16;
const parentDirectoryRoles: ReadonlySet<ArtifactPathSafetyRole> = new Set([
  'parent-directory',
]);
const targetFileRoles: ReadonlySet<ArtifactPathSafetyRole> = new Set([
  'target-file',
]);

function retryBlockIo<T>(operation: () => T, beforeAttempt?: () => void): T {
  for (let attempt = 0; ; attempt++) {
    beforeAttempt?.();
    try {
      return operation();
    } catch (error) {
      const delayMs = blockRetryDelaysMs[attempt];
      if (delayMs === undefined || !hasCode(error, 'EACCES', 'EBUSY', 'EPERM'))
        throw error;
      Atomics.wait(blockWaitSlot, 0, 0, delayMs);
    }
  }
}

async function retryBlockIoAsync<T>(
  operation: () => Promise<T>,
  beforeAttempt?: () => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await beforeAttempt?.();
    try {
      return await operation();
    } catch (error) {
      const delayMs = blockRetryDelaysMs[attempt];
      if (delayMs === undefined || !hasCode(error, 'EACCES', 'EBUSY', 'EPERM'))
        throw error;
      await delay(delayMs);
    }
  }
}

async function runBlocksWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  let hasFailed = false;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    while (!hasFailed) {
      const current = index++;
      if (current >= items.length) return;
      try {
        await worker(items[current]!);
      } catch (error) {
        if (!hasFailed) {
          hasFailed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, runWorker),
  );
  if (hasFailed) throw firstError;
}

function inspectFile(
  namespace: LiminaArtifactNamespace,
  file: string,
  shouldRequireFile: boolean,
): Stats | undefined {
  const target = assertProjectedCanonicalContainment(namespace, file);
  let cursor = namespace.rootDir;
  let stats;
  for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
    cursor = path.join(cursor, segment);
    const roles = cursor === target ? targetFileRoles : parentDirectoryRoles;
    stats = lstatSync(cursor, { throwIfNoEntry: shouldRequireFile });
    if (stats === undefined) return undefined;
    assertArtifactPathStatsSafe(cursor, stats, roles);
  }
  return stats;
}

function hasSafePrefixSync(
  namespace: LiminaArtifactNamespace,
  directory: string,
): boolean {
  const target = assertProjectedCanonicalContainment(namespace, directory);
  let cursor = namespace.rootDir;
  for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
    cursor = path.join(cursor, segment);
    const stats = lstatSync(cursor, { throwIfNoEntry: false });
    if (stats === undefined) return false;
    assertArtifactPathStatsSafe(cursor, stats, parentDirectoryRoles);
  }
  return true;
}

async function hasSafePrefixAsync(
  namespace: LiminaArtifactNamespace,
  directory: string,
): Promise<boolean> {
  const target = assertProjectedCanonicalContainment(namespace, directory);
  let cursor = namespace.rootDir;
  for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
    cursor = path.join(cursor, segment);
    const stats = await lstatIfPresent(cursor);
    if (stats === undefined) return false;
    assertArtifactPathStatsSafe(cursor, stats, parentDirectoryRoles);
  }
  return true;
}

async function ensurePrefixAsync(
  namespace: LiminaArtifactNamespace,
  directory: string,
): Promise<void> {
  if (await hasSafePrefixAsync(namespace, directory)) return;
  await mkdir(directory, { recursive: true });
  const target = assertProjectedCanonicalContainment(namespace, directory);
  let cursor = namespace.rootDir;
  for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
    cursor = path.join(cursor, segment);
    const stats = await lstat(cursor);
    assertArtifactPathStatsSafe(cursor, stats, parentDirectoryRoles);
  }
}

function inspectFileBigInt(
  namespace: LiminaArtifactNamespace,
  file: string,
): BigIntStats {
  const target = assertProjectedCanonicalContainment(namespace, file);
  let cursor = namespace.rootDir;
  let stats: BigIntStats | undefined;
  for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
    cursor = path.join(cursor, segment);
    const roles = cursor === target ? targetFileRoles : parentDirectoryRoles;
    stats = lstatSync(cursor, { bigint: true });
    assertArtifactPathStatsSafe(cursor, stats, roles);
  }
  return stats!;
}

export function analysisBlockStampKey(block: AnalysisBlockReference): string {
  return `${block.scope ?? ''}\0${block.kind}\0${block.digest}\0${block.bytes}`;
}

async function inspectScopedFileBigIntAsync(
  namespace: LiminaArtifactNamespace,
  scopesDirectory: string,
  file: string,
  ensuredOwnerDirectories?: Set<string>,
): Promise<BigIntStats | undefined> {
  const target = assertProjectedCanonicalContainment(namespace, file);
  const ownerDirectory = path.dirname(target);
  if (path.dirname(ownerDirectory) !== scopesDirectory) {
    let cursor = namespace.rootDir;
    let stats: BigIntStats | undefined;
    for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
      cursor = path.join(cursor, segment);
      const roles = cursor === target ? targetFileRoles : parentDirectoryRoles;
      try {
        stats = await lstat(cursor, { bigint: true });
      } catch (error) {
        if (hasCode(error, 'ENOENT', 'ENOTDIR')) return undefined;
        throw error;
      }
      assertArtifactPathStatsSafe(cursor, stats, roles);
    }
    return stats;
  }
  if (!ensuredOwnerDirectories?.has(ownerDirectory)) {
    const ownerStats = await lstatIfPresent(ownerDirectory);
    if (ownerStats === undefined) return undefined;
    assertArtifactPathStatsSafe(
      ownerDirectory,
      ownerStats,
      parentDirectoryRoles,
    );
    ensuredOwnerDirectories?.add(ownerDirectory);
  }
  let fileStats: BigIntStats;
  try {
    fileStats = await lstat(target, { bigint: true });
  } catch (error) {
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return undefined;
    throw error;
  }
  assertArtifactPathStatsSafe(target, fileStats, targetFileRoles);
  return fileStats;
}

function inspectScopedFileBigIntSync(
  namespace: LiminaArtifactNamespace,
  scopesDirectory: string,
  file: string,
): BigIntStats {
  const target = assertProjectedCanonicalContainment(namespace, file);
  const ownerDirectory = path.dirname(target);
  if (path.dirname(ownerDirectory) !== scopesDirectory) {
    return inspectFileBigInt(namespace, file);
  }
  const ownerStats = lstatSync(ownerDirectory);
  assertArtifactPathStatsSafe(ownerDirectory, ownerStats, parentDirectoryRoles);
  const fileStats = lstatSync(target, { bigint: true });
  assertArtifactPathStatsSafe(target, fileStats, targetFileRoles);
  return fileStats;
}

function inspectScopedFileSync(
  namespace: LiminaArtifactNamespace,
  scopesDirectory: string,
  file: string,
  shouldRequireFile: boolean,
): Stats | undefined {
  const target = assertProjectedCanonicalContainment(namespace, file);
  const ownerDirectory = path.dirname(target);
  if (path.dirname(ownerDirectory) !== scopesDirectory) {
    return inspectFile(namespace, file, shouldRequireFile);
  }
  const ownerStats = lstatSync(ownerDirectory, {
    throwIfNoEntry: shouldRequireFile,
  });
  if (ownerStats === undefined) return undefined;
  assertArtifactPathStatsSafe(ownerDirectory, ownerStats, parentDirectoryRoles);
  const fileStats = lstatSync(target, { throwIfNoEntry: shouldRequireFile });
  if (fileStats === undefined) return undefined;
  assertArtifactPathStatsSafe(target, fileStats, targetFileRoles);
  return fileStats;
}

async function inspectScopedFileAsync(
  namespace: LiminaArtifactNamespace,
  scopesDirectory: string,
  file: string,
  ensuredOwnerDirectories?: Set<string>,
): Promise<Stats | undefined> {
  const target = assertProjectedCanonicalContainment(namespace, file);
  const ownerDirectory = path.dirname(target);
  if (path.dirname(ownerDirectory) !== scopesDirectory) {
    let cursor = namespace.rootDir;
    let stats: Stats | undefined;
    for (const segment of ['', ...getRelativeSegments(namespace, target)]) {
      cursor = path.join(cursor, segment);
      const roles = cursor === target ? targetFileRoles : parentDirectoryRoles;
      stats = await lstatIfPresent(cursor);
      if (stats === undefined) return undefined;
      assertArtifactPathStatsSafe(cursor, stats, roles);
    }
    return stats;
  }
  if (!ensuredOwnerDirectories?.has(ownerDirectory)) {
    const ownerStats = await lstatIfPresent(ownerDirectory);
    if (ownerStats === undefined) return undefined;
    assertArtifactPathStatsSafe(
      ownerDirectory,
      ownerStats,
      parentDirectoryRoles,
    );
    ensuredOwnerDirectories?.add(ownerDirectory);
  }
  const fileStats = await lstatIfPresent(target);
  if (fileStats === undefined) return undefined;
  assertArtifactPathStatsSafe(target, fileStats, targetFileRoles);
  return fileStats;
}

async function readExactlyAsync(
  handle: FileHandle,
  bytes: Buffer,
): Promise<void> {
  for (let offset = 0; offset < bytes.length; ) {
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.length - offset,
      null,
    );
    if (bytesRead === 0) throw new Error('Analysis file was truncated.');
    offset += bytesRead;
  }
}

async function readBoundedFileAsync(
  file: string,
  expected: Stats,
): Promise<Buffer> {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await retryBlockIoAsync(() => open(file, flags));
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.ino !== expected.ino ||
      opened.dev !== expected.dev ||
      opened.size !== expected.size
    )
      throw new Error('Analysis file changed before reading.');
    const bytes = Buffer.allocUnsafe(expected.size);
    await readExactlyAsync(handle, bytes);
    if ((await handle.stat()).size !== bytes.length)
      throw new Error('Analysis file changed while reading.');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function ensureOwnerDirectoryAsync(
  ownerDirectory: string,
  didScopesExistInitially: boolean,
  ensuredOwnerDirectories: Set<string>,
  inFlightOwnerDirectories: Map<string, Promise<void>>,
): Promise<void> {
  if (ensuredOwnerDirectories.has(ownerDirectory)) return;
  const existing = inFlightOwnerDirectories.get(ownerDirectory);
  if (existing !== undefined) {
    await existing;
    return;
  }
  const create = (async () => {
    if (didScopesExistInitially) {
      const stats = await lstatIfPresent(ownerDirectory);
      if (stats !== undefined) {
        assertArtifactPathStatsSafe(
          ownerDirectory,
          stats,
          parentDirectoryRoles,
        );
        ensuredOwnerDirectories.add(ownerDirectory);
        return;
      }
    }
    await mkdir(ownerDirectory, { recursive: true });
    const created = await lstat(ownerDirectory);
    assertArtifactPathStatsSafe(ownerDirectory, created, parentDirectoryRoles);
    ensuredOwnerDirectories.add(ownerDirectory);
  })();
  inFlightOwnerDirectories.set(ownerDirectory, create);
  try {
    await create;
  } finally {
    inFlightOwnerDirectories.delete(ownerDirectory);
  }
}

async function writeImmutableBlockAsync(options: {
  namespace: LiminaArtifactNamespace;
  scopesDirectory: string;
  file: string;
  bytes: Buffer;
  didScopesExistInitially: boolean;
  ensuredOwnerDirectories: Set<string>;
  inFlightOwnerDirectories: Map<string, Promise<void>>;
}): Promise<void> {
  const {
    namespace,
    scopesDirectory,
    file,
    bytes,
    didScopesExistInitially,
    ensuredOwnerDirectories,
    inFlightOwnerDirectories,
  } = options;
  const target = assertProjectedCanonicalContainment(namespace, file);
  const ownerDirectory = path.dirname(target);
  await ensureOwnerDirectoryAsync(
    ownerDirectory,
    didScopesExistInitially,
    ensuredOwnerDirectories,
    inFlightOwnerDirectories,
  );
  const temporary = path.join(ownerDirectory, `.${randomUUID()}.tmp`);
  assertProjectedCanonicalContainment(namespace, temporary);
  const handle = await open(temporary, 'wx');
  let identity: Stats | undefined;
  const isOwnedTemporary = async (): Promise<boolean> => {
    const current = await inspectScopedFileAsync(
      namespace,
      scopesDirectory,
      temporary,
    );
    return (
      current !== undefined &&
      current.dev === identity?.dev &&
      current.ino === identity.ino
    );
  };
  try {
    try {
      identity = await handle.stat();
      const observe = snapshotWriteObserver('write-block');
      const start = performance.now();
      await handle.writeFile(bytes);
      observe?.({
        bytes: bytes.length,
        durationMs: performance.now() - start,
      });
    } finally {
      await handle.close();
    }
    await retryBlockIoAsync(
      () => rename(temporary, target),
      async () => {
        const ownerStats = await lstat(ownerDirectory);
        assertArtifactPathStatsSafe(
          ownerDirectory,
          ownerStats,
          parentDirectoryRoles,
        );
        const targetStats = await lstatIfPresent(target);
        if (targetStats !== undefined) {
          assertArtifactPathStatsSafe(target, targetStats, targetFileRoles);
        }
        const temporaryStats = await lstatIfPresent(temporary);
        if (temporaryStats !== undefined) {
          assertArtifactPathStatsSafe(
            temporary,
            temporaryStats,
            targetFileRoles,
          );
        }
        if (
          temporaryStats === undefined ||
          temporaryStats.dev !== identity?.dev ||
          temporaryStats.ino !== identity.ino
        ) {
          throw new Error('Analysis block temporary changed.');
        }
      },
    );
  } catch (error) {
    try {
      if (await isOwnedTemporary()) {
        await unlink(temporary);
      }
    } catch {
      // Preserve the primary failure and never unlink through an unsafe path.
    }
    throw error;
  }
}

function readBoundedFile(
  file: string,
  expected: Stats,
  operation: SnapshotReadOperation,
  onStamp?: (stamp: string) => void,
): Buffer {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const descriptor =
    operation === 'read-block' || operation === 'check-block'
      ? retryBlockIo(() => openSync(file, flags))
      : openSync(file, flags);
  try {
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.ino !== expected.ino ||
      opened.dev !== expected.dev ||
      opened.size !== expected.size
    )
      throw new Error('Analysis file changed before reading.');
    const before = onStamp && liveConfigFileStamp(descriptor);
    const bytes = Buffer.allocUnsafe(expected.size);
    readExactly(descriptor, bytes);
    if (fstatSync(descriptor).size !== bytes.length)
      throw new Error('Analysis file changed while reading.');
    if (before !== undefined && before === liveConfigFileStamp(descriptor))
      onStamp?.(before);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function readCheckedAnalysisFile(
  file: string,
  stats: Stats,
  operation: SnapshotReadOperation,
  expectedBytes?: number,
  onStamp?: (stamp: string) => void,
): Buffer {
  const { size } = stats;
  if (
    expectedBytes !== undefined &&
    expectedBytes !== size &&
    workflowMode() === 'active'
  )
    throw new Error('Analysis block length changed.');
  const profile = currentProfile();
  const start = profile && performance.now();
  const reservation =
    workflowMode() === 'active'
      ? reserveEvidenceBytes('buffer', size)
      : undefined;
  let bytes: Buffer | undefined;
  try {
    bytes =
      reservation === undefined
        ? readFileSync(file)
        : readBoundedFile(file, stats, operation, onStamp);
    return bytes;
  } finally {
    reservation?.release();
    if (profile && start !== undefined)
      recordSnapshotIo(
        profile,
        operation,
        performance.now() - start,
        bytes?.length,
      );
  }
}

export function readAnalysisCacheFile(
  namespace: LiminaArtifactNamespace,
  file: string,
  operation: SnapshotReadOperation,
  expectedBytes?: number,
  onStamp?: (stamp: string) => void,
): Buffer {
  const stats = inspectFile(namespace, file, true)!;
  return readCheckedAnalysisFile(
    file,
    stats,
    operation,
    expectedBytes,
    onStamp,
  );
}

export interface AnalysisCacheGcReport {
  readonly activeReferencedBytes: number;
  readonly retainedBytes: number;
  readonly reclaimedBytes: number;
  readonly reclaimedBlocks: number;
}

export class CacheStorageWriteError extends Error {
  override readonly name = 'CacheStorageWriteError';
  readonly code: string;

  constructor(cause: Error & { code: string }) {
    super(cause.message, { cause });
    this.code = cause.code;
  }
}

function isErrnoError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error && 'code' in error && typeof error.code === 'string'
  );
}

export const DEFAULT_ANALYSIS_CACHE_GC_GRACE_MS: number = 10 * 60 * 1000;

export class AnalysisCacheBlocks {
  readonly #namespace: LiminaArtifactNamespace;
  readonly #directory: string;
  #verifiedScopesDirectory: string | undefined;
  #readSessionDepth = 0;
  constructor(namespace: LiminaArtifactNamespace, directory: string) {
    this.#namespace = namespace;
    this.#directory = directory;
  }

  #scopesDirectory(): string {
    return path.join(this.#directory, 'scopes');
  }
  #path(block: AnalysisBlockReference): string {
    const owner = block.scope === null ? 'shared' : analysisHash(block.scope);
    const suffix =
      block.kind === 'ledger' ? '.liminainfo' : `.${block.kind}.liminainfo`;
    return path.join(
      this.#scopesDirectory(),
      owner,
      `${block.digest}${suffix}`,
    );
  }
  #readCheckedScopedSync(
    block: AnalysisBlockReference,
    scopesDirectory: string,
    onStamp?: (stamp: string) => void,
  ): Buffer | undefined {
    const file = this.#path(block);
    const stats = inspectScopedFileSync(
      this.#namespace,
      scopesDirectory,
      file,
      false,
    );
    if (stats === undefined) return undefined;
    const { size } = stats;
    if (block.bytes !== size && workflowMode() === 'active') return undefined;
    const profile = currentProfile();
    const start = profile && performance.now();
    const reservation =
      workflowMode() === 'active'
        ? reserveEvidenceBytes('buffer', size)
        : undefined;
    let bytes: Buffer | undefined;
    try {
      bytes =
        reservation === undefined
          ? readFileSync(file)
          : readBoundedFile(file, stats, 'check-block', onStamp);
      return bytes;
    } finally {
      reservation?.release();
      if (profile && start !== undefined)
        recordSnapshotIo(
          profile,
          'check-block',
          performance.now() - start,
          bytes?.length,
        );
    }
  }
  #hasContentScopedSync(
    block: AnalysisBlockReference,
    scopesDirectory: string,
    verified?: WeakMap<AnalysisBlockReference, string>,
  ): boolean {
    try {
      let stamp: string | undefined;
      const bytes = this.#readCheckedScopedSync(
        block,
        scopesDirectory,
        verified
          ? (value) => {
              stamp = value;
            }
          : undefined,
      );
      if (
        bytes === undefined ||
        bytes.length !== block.bytes ||
        analysisBlockDigest(bytes) !== block.digest
      )
        return false;
      if (stamp) verified?.set(block, stamp);
      return true;
    } catch (error) {
      if (error instanceof ArtifactNamespaceContainmentError) throw error;
      return false;
    }
  }
  async #hasContentAsync(
    block: AnalysisBlockReference,
    scopesDirectory: string,
    ensuredOwnerDirectories?: Set<string>,
  ): Promise<boolean> {
    const file = this.#path(block);
    const stats = await inspectScopedFileAsync(
      this.#namespace,
      scopesDirectory,
      file,
      ensuredOwnerDirectories,
    );
    if (stats === undefined) return false;
    const { size } = stats;
    if (block.bytes !== size && workflowMode() === 'active') return false;
    const profile = currentProfile();
    const start = profile && performance.now();
    const reservation =
      workflowMode() === 'active'
        ? reserveEvidenceBytes('buffer', size)
        : undefined;
    let bytes: Buffer | undefined;
    try {
      bytes =
        reservation === undefined
          ? await readFile(file)
          : await readBoundedFileAsync(file, stats);
      return (
        bytes.length === block.bytes &&
        analysisBlockDigest(bytes) === block.digest
      );
    } catch (error) {
      if (error instanceof ArtifactNamespaceContainmentError) throw error;
      return false;
    } finally {
      reservation?.release();
      if (profile && start !== undefined)
        recordSnapshotIo(
          profile,
          'check-block',
          performance.now() - start,
          bytes?.length,
        );
    }
  }
  async #writeBlockWithBudget(options: {
    reference: AnalysisBlockReference;
    bytes: Buffer;
    scopesDirectory: string;
    didScopesExistInitially: boolean;
    ensureScopesReady: () => Promise<void>;
    ensuredOwnerDirectories: Set<string>;
    inFlightOwnerDirectories: Map<string, Promise<void>>;
    writtenPaths: string[];
  }): Promise<number> {
    const {
      reference,
      bytes,
      scopesDirectory,
      didScopesExistInitially,
      ensureScopesReady,
      ensuredOwnerDirectories,
      inFlightOwnerDirectories,
      writtenPaths,
    } = options;
    const targetPath = this.#path(reference);
    const reservation =
      workflowMode() === 'active'
        ? reserveEvidenceBytes('buffer', 2 * reference.bytes)
        : undefined;
    try {
      await ensureScopesReady();
      try {
        await writeImmutableBlockAsync({
          namespace: this.#namespace,
          scopesDirectory,
          file: targetPath,
          bytes,
          didScopesExistInitially,
          ensuredOwnerDirectories,
          inFlightOwnerDirectories,
        });
      } catch (error) {
        if (isErrnoError(error)) throw new CacheStorageWriteError(error);
        throw error;
      }
      writtenPaths.push(targetPath);
      return reference.bytes;
    } finally {
      reservation?.release();
    }
  }
  #matchesScopedStampSync(
    block: AnalysisBlockReference,
    scopesDirectory: string,
    expectedStamp: string,
  ): boolean {
    try {
      const file = this.#path(block);
      const stats = inspectScopedFileBigIntSync(
        this.#namespace,
        scopesDirectory,
        file,
      );
      return formatConfigFileStamp(stats) === expectedStamp;
    } catch (error) {
      if (error instanceof ArtifactNamespaceContainmentError) throw error;
      return false;
    }
  }
  async #matchesScopedStampAsync(
    block: AnalysisBlockReference,
    scopesDirectory: string,
    expectedStamp: string,
    ensuredOwnerDirectories?: Set<string>,
  ): Promise<boolean> {
    try {
      const file = this.#path(block);
      const stats = await inspectScopedFileBigIntAsync(
        this.#namespace,
        scopesDirectory,
        file,
        ensuredOwnerDirectories,
      );
      return formatConfigFileStamp(stats) === expectedStamp;
    } catch (error) {
      if (error instanceof ArtifactNamespaceContainmentError) throw error;
      return false;
    }
  }
  withVerifiedReadSession<T>(operation: () => T): T {
    if (this.#readSessionDepth > 0) return operation();
    const scopesDirectory = this.#scopesDirectory();
    const hasVerifiedScopes = hasSafePrefixSync(
      this.#namespace,
      scopesDirectory,
    );
    this.#readSessionDepth += 1;
    this.#verifiedScopesDirectory = hasVerifiedScopes
      ? scopesDirectory
      : undefined;
    try {
      return operation();
    } finally {
      this.#readSessionDepth -= 1;
      if (this.#readSessionDepth === 0) {
        this.#verifiedScopesDirectory = undefined;
      }
    }
  }
  matchesStamp(block: AnalysisBlockReference, expected: string): boolean {
    const file = this.#path(block);
    const stats =
      this.#verifiedScopesDirectory === undefined
        ? inspectFileBigInt(this.#namespace, file)
        : inspectScopedFileBigIntSync(
            this.#namespace,
            this.#verifiedScopesDirectory,
            file,
          );
    return formatConfigFileStamp(stats) === expected;
  }
  read(
    block: AnalysisBlockReference,
    operation: 'read-block' | 'check-block',
    onStamp?: (stamp: string) => void,
  ): Buffer {
    const file = this.#path(block);
    if (this.#verifiedScopesDirectory !== undefined) {
      const stats = inspectScopedFileSync(
        this.#namespace,
        this.#verifiedScopesDirectory,
        file,
        true,
      )!;
      return readCheckedAnalysisFile(
        file,
        stats,
        operation,
        block.bytes,
        onStamp,
      );
    }
    return readAnalysisCacheFile(
      this.#namespace,
      file,
      operation,
      block.bytes,
      onStamp,
    );
  }
  stage(
    snapshot: SnapshotPublication,
    staged?: ResidentPublication,
    verified?: WeakMap<AnalysisBlockReference, string>,
    remembered?: readonly EncodedBlock[],
    verifiedParentStamps?: ReadonlyMap<string, string>,
  ): {
    index: AnalysisSnapshotIndex;
    blocks: Map<string, Buffer>;
  } {
    const header = structuredClone(snapshot.header);
    const configModules = structuredClone(snapshot.configModules);
    const pendingBlocks = new Map<string, Buffer>();
    const scopesDirectory = this.#scopesDirectory();
    const hasScopesDirectory = hasSafePrefixSync(
      this.#namespace,
      scopesDirectory,
    );
    const blocks = captureProjectBlocks(
      snapshot,
      (block, rows, sharedCoverage) => {
        const { reference, bytes } = block;
        if (rows) staged?.capture(block, rows, sharedCoverage);
        if (hasScopesDirectory) {
          const priorStamp = verifiedParentStamps?.get(
            analysisBlockStampKey(reference),
          );
          if (
            priorStamp !== undefined &&
            this.#matchesScopedStampSync(reference, scopesDirectory, priorStamp)
          ) {
            verified?.set(reference, priorStamp);
            return reference;
          }
          if (
            this.#hasContentScopedSync(reference, scopesDirectory, verified)
          ) {
            return reference;
          }
        }
        pendingBlocks.set(reference.digest, Buffer.from(bytes));
        return reference;
      },
      remembered,
      { shareCoverageIndexes: true },
    );
    if (remembered)
      currentProfile()?.metric(
        'daemon.consumer.publication.reused-blocks',
        ['invocation'],
        'items',
        blocks.filter(
          (reference, index) => reference === remembered[index]?.reference,
        ).length,
      );
    return {
      index: {
        header,
        configModules,
        storage: { version: ANALYSIS_STORAGE, blocks },
      },
      blocks: pendingBlocks,
    };
  }
  async writePreparedBlocks(
    index: AnalysisSnapshotIndex,
    pendingBlocks: ReadonlyMap<string, Uint8Array>,
    readBlock?: (digest: string, size: number) => Promise<Buffer>,
  ): Promise<{
    writtenBytes: number;
    writtenPaths: readonly string[];
  }> {
    let writtenBytes = 0;
    const writtenPaths: string[] = [];
    const scopesDirectory = this.#scopesDirectory();
    try {
      const didScopesExistInitially = await hasSafePrefixAsync(
        this.#namespace,
        scopesDirectory,
      );
      let scopesReadyPromise: Promise<void> | undefined;
      const ensureScopesReady = (): Promise<void> => {
        if (didScopesExistInitially) return Promise.resolve();
        scopesReadyPromise ??= (async () => {
          try {
            await ensurePrefixAsync(this.#namespace, scopesDirectory);
          } catch (error) {
            if (isErrnoError(error)) throw new CacheStorageWriteError(error);
            throw error;
          }
        })();
        return scopesReadyPromise;
      };
      const ensuredOwnerDirectories = new Set<string>();
      const inFlightOwnerDirectories = new Map<string, Promise<void>>();
      const uniqueReferences: AnalysisBlockReference[] = [];
      const seenPaths = new Set<string>();
      for (const reference of index.storage.blocks) {
        const targetPath = this.#path(reference);
        if (seenPaths.has(targetPath)) continue;
        seenPaths.add(targetPath);
        uniqueReferences.push(reference);
      }
      await runBlocksWithConcurrency(
        uniqueReferences,
        maxConcurrentBlockIo,
        async (reference) => {
          let raw: Uint8Array | undefined = pendingBlocks.get(reference.digest);
          if (raw === undefined) {
            if (
              didScopesExistInitially &&
              (await this.#hasContentAsync(
                reference,
                scopesDirectory,
                ensuredOwnerDirectories,
              ))
            ) {
              return;
            }
            raw = await readBlock?.(reference.digest, reference.bytes);
            if (raw === undefined) {
              throw new Error(
                `Missing prepared analysis block ${reference.digest}.`,
              );
            }
          } else if (
            didScopesExistInitially &&
            (await this.#hasContentAsync(
              reference,
              scopesDirectory,
              ensuredOwnerDirectories,
            ))
          ) {
            return;
          }
          const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          if (
            readBlock &&
            (bytes.length !== reference.bytes ||
              analysisBlockDigest(bytes) !== reference.digest)
          ) {
            throw new Error(
              `Invalid prepared analysis block ${reference.digest}.`,
            );
          }
          const written = await this.#writeBlockWithBudget({
            reference,
            bytes,
            scopesDirectory,
            didScopesExistInitially,
            ensureScopesReady,
            ensuredOwnerDirectories,
            inFlightOwnerDirectories,
            writtenPaths,
          });
          writtenBytes += written;
        },
      );
      return { writtenBytes, writtenPaths };
    } catch (error) {
      this.rollbackWrittenBlocks(writtenPaths);
      throw error;
    }
  }
  async write(
    snapshot: SnapshotPublication,
    staged?: ResidentPublication,
    verifiedParentStamps?: ReadonlyMap<string, string>,
  ): Promise<{
    index: AnalysisSnapshotIndex;
    writtenBytes: number;
    writtenPaths: readonly string[];
  }> {
    const header = structuredClone(snapshot.header);
    const configModules = structuredClone(snapshot.configModules);
    let writtenBytes = 0;
    const writtenPaths: string[] = [];
    const proposal =
      workflowMode() === 'shadow'
        ? {
            header: structuredClone(header),
            configModules: structuredClone(configModules),
            storage: {
              version: ANALYSIS_STORAGE,
              blocks: [] as AnalysisBlockReference[],
            },
          }
        : undefined;
    try {
      const captured: EncodedBlock[] = [];
      const blocks = captureProjectBlocks(
        snapshot,
        (block, rows, sharedCoverage) => {
          const { reference, bytes } = block;
          if (rows) staged?.capture(block, rows, sharedCoverage);
          if (proposal !== undefined) {
            proposal.storage.blocks.push({
              scope: reference.scope,
              kind: reference.kind,
              digest: analysisBlockDigest(bytes),
              bytes: bytes.length,
            });
          }
          captured.push({ reference, bytes });
          return reference;
        },
        undefined,
        { shareCoverageIndexes: true },
      );
      const scopesDirectory = this.#scopesDirectory();
      const didScopesExistInitially = await hasSafePrefixAsync(
        this.#namespace,
        scopesDirectory,
      );
      let scopesReadyPromise: Promise<void> | undefined;
      const ensureScopesReady = (): Promise<void> => {
        if (didScopesExistInitially) return Promise.resolve();
        scopesReadyPromise ??= (async () => {
          try {
            await ensurePrefixAsync(this.#namespace, scopesDirectory);
          } catch (error) {
            if (isErrnoError(error)) throw new CacheStorageWriteError(error);
            throw error;
          }
        })();
        return scopesReadyPromise;
      };
      const ensuredOwnerDirectories = new Set<string>();
      const inFlightOwnerDirectories = new Map<string, Promise<void>>();
      const uniqueCaptured: EncodedBlock[] = [];
      const seenPaths = new Set<string>();
      for (const item of captured) {
        const targetPath = this.#path(item.reference);
        if (seenPaths.has(targetPath)) continue;
        seenPaths.add(targetPath);
        uniqueCaptured.push(item);
      }
      await runBlocksWithConcurrency(
        uniqueCaptured,
        maxConcurrentBlockIo,
        async ({ reference, bytes }) => {
          if (didScopesExistInitially) {
            const priorStamp = verifiedParentStamps?.get(
              analysisBlockStampKey(reference),
            );
            if (
              priorStamp !== undefined &&
              (await this.#matchesScopedStampAsync(
                reference,
                scopesDirectory,
                priorStamp,
                ensuredOwnerDirectories,
              ))
            ) {
              return;
            }
            if (
              await this.#hasContentAsync(
                reference,
                scopesDirectory,
                ensuredOwnerDirectories,
              )
            ) {
              return;
            }
          }
          const written = await this.#writeBlockWithBudget({
            reference,
            bytes,
            scopesDirectory,
            didScopesExistInitially,
            ensureScopesReady,
            ensuredOwnerDirectories,
            inFlightOwnerDirectories,
            writtenPaths,
          });
          writtenBytes += written;
        },
      );
      const index: AnalysisSnapshotIndex = {
        header,
        configModules,
        storage: { version: ANALYSIS_STORAGE, blocks },
      };
      if (proposal !== undefined) {
        const ledgerReference = proposal.storage.blocks.pop();
        if (ledgerReference !== undefined)
          proposal.storage.blocks.unshift(ledgerReference);
        shadowComparison(
          'generation-index',
          JSON.stringify(index) === JSON.stringify(proposal),
        );
      }
      return { index, writtenBytes, writtenPaths };
    } catch (error) {
      this.rollbackWrittenBlocks(writtenPaths);
      throw error;
    }
  }

  rollbackWrittenBlocks(paths: readonly string[]): void {
    for (const filePath of paths) {
      try {
        assertArtifactPathLexicallyContained(this.#namespace, filePath);
        unlinkSync(filePath);
      } catch {
        // Best-effort rollback of blocks created solely by this uncommitted attempt.
      }
    }
  }

  async sweepUnreachable(
    activeBlocks: readonly AnalysisBlockReference[],
    options: { graceMs?: number; now?: number } = {},
  ): Promise<AnalysisCacheGcReport> {
    const graceMs = options.graceMs ?? DEFAULT_ANALYSIS_CACHE_GC_GRACE_MS;
    const now = options.now ?? Date.now();
    const activePaths = new Set(activeBlocks.map((block) => this.#path(block)));
    const activeReferencedBytes = activeBlocks.reduce(
      (sum, block) => sum + block.bytes,
      0,
    );
    const scopesDirectory = path.join(this.#directory, 'scopes');
    let retainedBytes = 0;
    let reclaimedBytes = 0;
    let reclaimedBlocks = 0;
    let scopeEntries: string[];
    try {
      scopeEntries = await readdir(scopesDirectory);
    } catch {
      return {
        activeReferencedBytes,
        retainedBytes: activeReferencedBytes,
        reclaimedBytes: 0,
        reclaimedBlocks: 0,
      };
    }
    for (const scopeName of scopeEntries) {
      const scopeDirectory = path.join(scopesDirectory, scopeName);
      let blockFiles: string[];
      try {
        assertArtifactPathLexicallyContained(this.#namespace, scopeDirectory);
        const scopeStats = lstatSync(scopeDirectory);
        if (!scopeStats.isDirectory() || scopeStats.isSymbolicLink()) continue;
        blockFiles = await readdir(scopeDirectory);
      } catch {
        continue;
      }
      let remaining = blockFiles.length;
      for (const fileName of blockFiles) {
        if (!fileName.endsWith('.liminainfo')) continue;
        const filePath = path.join(scopeDirectory, fileName);
        try {
          assertArtifactPathLexicallyContained(this.#namespace, filePath);
          const stats = lstatSync(filePath);
          if (!stats.isFile() || stats.isSymbolicLink()) continue;
          if (activePaths.has(filePath)) {
            retainedBytes += stats.size;
            continue;
          }
          if (now - stats.mtimeMs >= graceMs) {
            await unlink(filePath);
            reclaimedBytes += stats.size;
            reclaimedBlocks += 1;
            remaining -= 1;
          } else {
            retainedBytes += stats.size;
          }
        } catch {
          // Best-effort GC must never fail a committed publication.
        }
      }
      if (remaining === 0) {
        try {
          await rmdir(scopeDirectory);
        } catch {
          // Ignore non-empty or concurrently modified scope directories.
        }
      }
    }
    return {
      activeReferencedBytes,
      retainedBytes,
      reclaimedBytes,
      reclaimedBlocks,
    };
  }
}
