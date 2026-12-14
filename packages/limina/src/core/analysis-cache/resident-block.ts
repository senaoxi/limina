import { compareCodeUnits } from '#utils/collections';
import { requestSignal } from '#utils/request-signal';
import {
  type ResidentAnalysis,
  residentAnalysis,
} from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { profileSnapshot } from './profile-decisions';
import { inspectShardContainerHeader } from './shard-container';
import { parseStoredSnapshotRecords } from './snapshot-schema';
import {
  type AnalysisBlockReference,
  decodeCheckedBlock,
  type EncodedBlock,
  type SnapshotRecordGroups,
} from './snapshot-shards';

function blockKey(block: AnalysisBlockReference): string {
  return JSON.stringify([
    'records',
    block.kind,
    block.scope,
    block.digest,
    block.bytes,
  ]);
}

function omitUndefinedFields(row: object): void {
  for (const [key, value] of Object.entries(row))
    if (value === undefined) Reflect.deleteProperty(row, key);
}

function blockSize(bytes: Buffer): number {
  return inspectShardContainerHeader(bytes).rawByteLength * 8;
}

export function stageResidentPublication(): ResidentPublication | undefined {
  const resident = residentAnalysis();
  return resident && new ResidentPublication(resident);
}

// The encoder has finished partitioning and enriching these rows. Copy only
// the detached data before the producer can release the current scope.
export class ResidentPublication {
  readonly #resident: ResidentAnalysis;
  readonly #staged: {
    key: string;
    rows: SnapshotRecordGroups;
    size: number;
    release: () => void;
  }[] = [];

  constructor(resident: ResidentAnalysis) {
    this.#resident = resident;
  }

  capture(block: EncodedBlock, rows: SnapshotRecordGroups): void {
    const size = blockSize(block.bytes);
    const release = this.#resident.reserveStaging(size);
    if (!release) return;
    try {
      const copy = profileSnapshot('snapshot.stage', () =>
        structuredClone(rows),
      );
      for (const group of Object.keys(copy) as (keyof SnapshotRecordGroups)[]) {
        const table = copy[group];
        copy[group] = Object.fromEntries(
          Object.keys(table)
            .sort(compareCodeUnits)
            .map((key) => [key, table[key]]),
        ) as never;
      }
      // File and importer DTOs use JSON object fields in the shard codec.
      // Opaque tagged payloads elsewhere keep their own undefined semantics.
      for (const file of Object.values(copy.files)) {
        omitUndefinedFields(file);
        for (const request of file.requests) omitUndefinedFields(request);
      }
      for (const importer of Object.values(copy.importers)) {
        for (const fact of Object.values(importer.facts))
          omitUndefinedFields(fact);
        for (const occurrence of importer.occurrences)
          omitUndefinedFields(occurrence);
      }
      this.#staged.push({
        key: blockKey(block.reference),
        rows: copy,
        size,
        release,
      });
    } catch {
      release();
    }
  }

  commit(): void {
    if (requestSignal()?.aborted) return;
    for (const { key, rows, size, release } of this.#staged) {
      release();
      this.#resident.retain(
        key,
        rows,
        size,
        Object.values(rows.inputs).map((input) => input.path),
      );
    }
    this.#staged.length = 0;
  }

  close(): void {
    for (const item of this.#staged) item.release();
    this.#staged.length = 0;
  }
}

function decodeRecords(block: AnalysisBlockReference, bytes: Buffer) {
  const value = profileSnapshot('snapshot.decode', () =>
    decodeCheckedBlock(block, bytes),
  );
  return profileSnapshot('snapshot.schema', () =>
    parseStoredSnapshotRecords(value),
  );
}

// Verify the physical digest before looking up a decoded block. Never expose a
// resident copy to the pager: it can acquire invocation-owned spool references
// through side tables even when the records themselves have been frozen.
export function readVerifiedRecords(
  block: AnalysisBlockReference,
  bytes: Buffer,
): SnapshotRecordGroups {
  const resident = residentAnalysis();
  if (!resident) return decodeRecords(block, bytes);
  const key = blockKey(block);
  const previous = resident.get<SnapshotRecordGroups>(key);
  if (previous) {
    const profile = currentProfile();
    const began = profile && performance.now();
    profile?.metric('daemon.restored-blocks', ['invocation'], 'calls', 1);
    profile?.metric(
      'snapshot.clone-raw-bytes',
      ['invocation'],
      'bytes',
      inspectShardContainerHeader(bytes).rawByteLength,
    );
    const copy = profileSnapshot('snapshot.clone', () =>
      structuredClone(previous),
    );
    const restored = profileSnapshot('snapshot.schema', () =>
      parseStoredSnapshotRecords(copy),
    );
    if (began !== undefined)
      profile?.metric(
        'daemon.memory-restore',
        ['invocation'],
        'us',
        Math.round((performance.now() - began) * 1000),
      );
    return restored;
  }
  const rows = decodeRecords(block, bytes);
  const size = blockSize(bytes);
  if (size <= 128 * 1024 * 1024) {
    try {
      const copy = structuredClone(rows);
      resident.retain(
        key,
        copy,
        size,
        Object.values(copy.inputs).map((input) => input.path),
      );
    } catch {
      // Non-transferable or paged representations remain invocation-local.
    }
  }
  currentProfile()?.metric('daemon.decoded-blocks', ['invocation'], 'calls', 1);
  return rows;
}
