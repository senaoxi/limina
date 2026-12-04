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
import { writeJsonAtomically } from '../check-reporting/atomic-writer';
import { readExactly } from '../core/analysis-cache/evidence-spool-io';
import { analysisHash } from '../core/analysis-cache/identity';
import type { SnapshotPublication } from '../core/analysis-cache/snapshot-records';
import {
  ANALYSIS_STORAGE,
  analysisBlockDigest,
  type AnalysisBlockReference,
  type AnalysisSnapshotIndex,
  captureProjectBlocks,
  encodeScopedAnalysisBlocks,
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
  text: string,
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
      writeFileSync(descriptor, text);
      observe?.({
        bytes: Buffer.byteLength(text),
        durationMs: performance.now() - start,
      });
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    inspectFile(namespace, file, false);
    if (!isOwnedTemporary())
      throw new Error('Analysis block temporary changed.');
    renameSync(temporary, file);
  } catch (error) {
    if (isOwnedTemporary()) unlinkSync(temporary);
    throw error;
  }
}

function readBoundedFile(file: string, expected: Stats): Buffer {
  const descriptor = openSync(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.ino !== expected.ino ||
      opened.dev !== expected.dev ||
      opened.size !== expected.size
    )
      throw new Error('Analysis file changed before reading.');
    const bytes = Buffer.allocUnsafe(expected.size);
    readExactly(descriptor, bytes);
    if (fstatSync(descriptor).size !== bytes.length)
      throw new Error('Analysis file changed while reading.');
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
        : readBoundedFile(file, stats);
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
    return path.join(
      this.#directory,
      'scopes',
      owner,
      `${block.digest}.liminainfo`,
    );
  }
  #hasContent(block: AnalysisBlockReference): boolean {
    try {
      const bytes = this.read(block, 'check-block');
      return (
        bytes.length === block.bytes &&
        analysisBlockDigest(bytes) === block.digest
      );
    } catch {
      return false;
    }
  }
  read(
    block: AnalysisBlockReference,
    operation: 'read-block' | 'check-block',
  ): Buffer {
    return readAnalysisCacheFile(
      this.#namespace,
      this.#path(block),
      operation,
      block.bytes,
    );
  }
  async write(
    snapshot: SnapshotPublication,
  ): Promise<{ index: AnalysisSnapshotIndex; writtenBytes: number }> {
    const header = structuredClone(snapshot.header);
    const configModules = structuredClone(snapshot.configModules);
    if (workflowMode() === 'active' && snapshot.projectScopes.length > 2) {
      let writtenBytes = 0;
      const blocks = captureProjectBlocks(snapshot, ({ reference, text }) => {
        if (!this.#hasContent(reference)) {
          const reservation = reserveEvidenceBytes(
            'buffer',
            3 * reference.bytes,
          );
          try {
            writeImmutableBlock(this.#namespace, this.#path(reference), text);
            writtenBytes += reference.bytes;
          } finally {
            reservation.release();
          }
        }
        return reference;
      });
      return {
        index: {
          header,
          configModules,
          storage: { version: ANALYSIS_STORAGE, blocks },
        },
        writtenBytes,
      };
    }
    const blocks: AnalysisBlockReference[] = [];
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
    const observePayloadWrite = snapshotWriteObserver('write-block');
    let writtenBytes = 0;
    for (const block of encodeScopedAnalysisBlocks(snapshot)) {
      if (proposal !== undefined) {
        const seq = blocks.length;
        proposal.storage.blocks.push({
          scope:
            seq === 0
              ? 'pool:context-facts-v1'
              : seq === 1
                ? null
                : snapshot.projectScopes[seq - 2]!,
          kind: seq === 0 ? 'pool' : 'facts',
          digest: analysisBlockDigest(block.text),
          bytes: Buffer.byteLength(block.text),
        });
      }
      if (!this.#hasContent(block.reference)) {
        await writeJsonAtomically(
          this.#namespace,
          this.#path(block.reference),
          null,
          {
            observePayloadWrite,
            serialize: () => block.text.trimEnd(),
          },
        );
        writtenBytes += block.reference.bytes;
      }
      blocks.push(block.reference);
    }
    const index: AnalysisSnapshotIndex = {
      header,
      configModules,
      storage: { version: ANALYSIS_STORAGE, blocks },
    };
    if (proposal !== undefined)
      shadowComparison(
        'generation-index',
        blocks.length === snapshot.projectScopes.length + 2 &&
          JSON.stringify(index) === JSON.stringify(proposal),
      );
    return { index, writtenBytes };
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
