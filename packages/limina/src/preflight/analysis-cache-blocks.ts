import {
  formatConfigFileStamp,
  liveConfigFileStamp,
} from '#utils/config-file-stamp';
import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rmdir, unlink } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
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
  assertArtifactPathLexicallyContained,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  assertArtifactPathStatsSafe,
  assertProjectedCanonicalContainment,
  getRelativeSegments,
} from '../domain/artifacts/namespace-safety-shared';
import {
  recordSnapshotIo,
  type SnapshotReadOperation,
  snapshotWriteObserver,
} from './profile-metrics';

const blockRetryDelaysMs = [10, 25, 50] as const;
const blockWaitSlot = new Int32Array(new SharedArrayBuffer(4));

function retryBlockIo<T>(operation: () => T, beforeAttempt?: () => void): T {
  for (let attempt = 0; ; attempt++) {
    beforeAttempt?.();
    try {
      return operation();
    } catch (error) {
      const delay = blockRetryDelaysMs[attempt];
      if (delay === undefined || !hasCode(error, 'EACCES', 'EBUSY', 'EPERM'))
        throw error;
      Atomics.wait(blockWaitSlot, 0, 0, delay);
    }
  }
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
    const role = cursor === target ? 'target-file' : 'parent-directory';
    stats = lstatSync(cursor, { throwIfNoEntry: shouldRequireFile });
    if (stats === undefined) return undefined;
    assertArtifactPathStatsSafe(cursor, stats, new Set([role]));
  }
  return stats;
}

function writeImmutableBlock(
  namespace: LiminaArtifactNamespace,
  file: string,
  bytes: Buffer,
): void {
  inspectFile(namespace, file, false);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  inspectFile(namespace, temporary, false);
  const descriptor = openSync(temporary, 'wx');
  let identity: Stats | undefined;
  const isOwnedTemporary = (): boolean => {
    const current = inspectFile(namespace, temporary, false);
    return (
      current !== undefined &&
      current.dev === identity?.dev &&
      current.ino === identity.ino
    );
  };
  try {
    try {
      identity = fstatSync(descriptor);
      const observe = snapshotWriteObserver('write-block');
      const start = performance.now();
      writeFileSync(descriptor, bytes);
      observe?.({
        bytes: bytes.length,
        durationMs: performance.now() - start,
      });
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    retryBlockIo(
      () => renameSync(temporary, file),
      () => {
        inspectFile(namespace, file, false);
        if (!isOwnedTemporary())
          throw new Error('Analysis block temporary changed.');
      },
    );
  } catch (error) {
    if (isOwnedTemporary()) unlinkSync(temporary);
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

export function readAnalysisCacheFile(
  namespace: LiminaArtifactNamespace,
  file: string,
  operation: SnapshotReadOperation,
  expectedBytes?: number,
  onStamp?: (stamp: string) => void,
): Buffer {
  const stats = inspectFile(namespace, file, true)!;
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
  constructor(namespace: LiminaArtifactNamespace, directory: string) {
    this.#namespace = namespace;
    this.#directory = directory;
  }

  #path(block: AnalysisBlockReference): string {
    const owner = block.scope === null ? 'shared' : analysisHash(block.scope);
    const suffix =
      block.kind === 'ledger' ? '.liminainfo' : `.${block.kind}.liminainfo`;
    return path.join(
      this.#directory,
      'scopes',
      owner,
      `${block.digest}${suffix}`,
    );
  }
  #hasContent(
    block: AnalysisBlockReference,
    verified?: WeakMap<AnalysisBlockReference, string>,
  ): boolean {
    try {
      let stamp: string | undefined;
      const bytes = this.read(
        block,
        'check-block',
        verified
          ? (value) => {
              stamp = value;
            }
          : undefined,
      );
      if (
        bytes.length !== block.bytes ||
        analysisBlockDigest(bytes) !== block.digest
      )
        return false;
      if (stamp) verified?.set(block, stamp);
      return true;
    } catch {
      return false;
    }
  }
  matchesStamp(block: AnalysisBlockReference, expected: string): boolean {
    const file = this.#path(block);
    inspectFile(this.#namespace, file, true);
    return (
      formatConfigFileStamp(lstatSync(file, { bigint: true })) === expected
    );
  }
  read(
    block: AnalysisBlockReference,
    operation: 'read-block' | 'check-block',
    onStamp?: (stamp: string) => void,
  ): Buffer {
    return readAnalysisCacheFile(
      this.#namespace,
      this.#path(block),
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
  ): {
    index: AnalysisSnapshotIndex;
    blocks: Map<string, Buffer>;
  } {
    const header = structuredClone(snapshot.header);
    const configModules = structuredClone(snapshot.configModules);
    const pendingBlocks = new Map<string, Buffer>();
    const blocks = captureProjectBlocks(
      snapshot,
      (block, rows) => {
        const { reference, bytes } = block;
        if (rows) staged?.capture(block, rows);
        if (!this.#hasContent(reference, verified)) {
          pendingBlocks.set(reference.digest, Buffer.from(bytes));
        }
        return reference;
      },
      remembered,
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
    try {
      for (const reference of index.storage.blocks) {
        if (this.#hasContent(reference)) continue;
        const raw =
          pendingBlocks.get(reference.digest) ??
          (await readBlock?.(reference.digest, reference.bytes));
        if (raw === undefined) {
          throw new Error(
            `Missing prepared analysis block ${reference.digest}.`,
          );
        }
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (
          readBlock &&
          (bytes.length !== reference.bytes ||
            analysisBlockDigest(bytes) !== reference.digest)
        )
          throw new Error(
            `Invalid prepared analysis block ${reference.digest}.`,
          );
        const targetPath = this.#path(reference);
        const reservation =
          workflowMode() === 'active'
            ? reserveEvidenceBytes('buffer', 2 * reference.bytes)
            : undefined;
        try {
          try {
            writeImmutableBlock(this.#namespace, targetPath, bytes);
          } catch (error) {
            if (isErrnoError(error)) throw new CacheStorageWriteError(error);
            throw error;
          }
          writtenPaths.push(targetPath);
          writtenBytes += reference.bytes;
        } finally {
          reservation?.release();
        }
      }
      return { writtenBytes, writtenPaths };
    } catch (error) {
      this.rollbackWrittenBlocks(writtenPaths);
      throw error;
    }
  }
  async write(
    snapshot: SnapshotPublication,
    staged?: ResidentPublication,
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
      const blocks = captureProjectBlocks(snapshot, (block, rows) => {
        const { reference, bytes } = block;
        if (rows) staged?.capture(block, rows);
        if (proposal !== undefined) {
          proposal.storage.blocks.push({
            scope: reference.scope,
            kind: reference.kind,
            digest: analysisBlockDigest(bytes),
            bytes: bytes.length,
          });
        }
        if (!this.#hasContent(reference)) {
          const targetPath = this.#path(reference);
          const reservation =
            workflowMode() === 'active'
              ? reserveEvidenceBytes('buffer', 2 * reference.bytes)
              : undefined;
          try {
            try {
              writeImmutableBlock(this.#namespace, targetPath, bytes);
            } catch (error) {
              if (isErrnoError(error)) throw new CacheStorageWriteError(error);
              throw error;
            }
            writtenPaths.push(targetPath);
            writtenBytes += reference.bytes;
          } finally {
            reservation?.release();
          }
        }
        return reference;
      });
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
