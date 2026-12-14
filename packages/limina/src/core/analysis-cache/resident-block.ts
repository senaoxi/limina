import { compareCodeUnits } from '#utils/collections';
import { requestSignal } from '#utils/request-signal';
import {
  type ResidentAnalysis,
  residentAnalysis,
} from '#utils/resident-analysis';
import { currentProfile } from '../../application/analysis/observability';
import { freezeOwnedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { profileSnapshot } from './profile-decisions';
import { inspectShardContainerHeader } from './shard-container';
import {
  parseStoredSnapshotRecords,
  sealResidentRecords,
} from './snapshot-schema';
import {
  type AnalysisBlockReference,
  decodeCheckedBlock,
  type EncodedBlock,
  type SnapshotRecordGroups,
} from './snapshot-shards';
import { hasValidSnapshotRecords } from './snapshot-validation';

// Only a self-contained proof belongs to a block. Joins through a ledger
// or another scope are rechecked against that request's selected pages.
const templates = new WeakMap<SnapshotRecordGroups, SnapshotRecordGroups>();
const selfContained = new WeakSet<SnapshotRecordGroups>();

export function hasValidLocalRecords(
  rows: SnapshotRecordGroups,
  isValid: () => boolean,
): boolean {
  const template = templates.get(rows);
  if (!template) return isValid();
  if (selfContained.has(template)) {
    currentProfile()?.metric(
      'snapshot.reused-structure',
      ['invocation'],
      'calls',
      1,
    );
    return true;
  }
  if (!isValid()) return false;
  selfContained.add(template);
  return true;
}

// Only the root of a Native snapshot can receive an execution receipt or
// evidence spool binding. Give the request its own root and share frozen data.
function requestRecords(template: SnapshotRecordGroups): SnapshotRecordGroups {
  const contexts = Object.fromEntries(
    Object.entries(template.contexts).map(([id, record]) => {
      const native = record.native;
      if (!native) return [id, record];
      const snapshot = freezeOwnedNativeData({ ...native.snapshot });
      return [
        id,
        Object.freeze({
          ...record,
          native: Object.freeze({ ...native, snapshot }),
        }),
      ];
    }),
  );
  const view = { ...template, contexts: Object.freeze(contexts) };
  templates.set(view, template);
  return view;
}

function prepareTemplate(copy: SnapshotRecordGroups): SnapshotRecordGroups {
  const template = profileSnapshot('snapshot.stage-schema', () =>
    sealResidentRecords(parseStoredSnapshotRecords(copy)),
  );
  if (
    profileSnapshot('snapshot.stage-structure', () =>
      hasValidSnapshotRecords(template, template),
    )
  )
    selfContained.add(template);
  return template;
}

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
        rows: prepareTemplate(copy),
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
        true,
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

// Called only after verifying the requested physical block and its digest.
export function readVerifiedRecords(
  block: AnalysisBlockReference,
  bytes: Buffer,
): SnapshotRecordGroups {
  const resident = residentAnalysis();
  if (!resident) return decodeRecords(block, bytes);
  const key = blockKey(block);
  const previous = resident.borrow<SnapshotRecordGroups>(key);
  if (previous) {
    currentProfile()?.metric(
      'daemon.restored-blocks',
      ['invocation'],
      'calls',
      1,
    );
    return profileSnapshot('daemon.memory-restore', () =>
      requestRecords(previous),
    );
  }
  const rows = decodeRecords(block, bytes);
  currentProfile()?.metric('daemon.decoded-blocks', ['invocation'], 'calls', 1);
  const size = blockSize(bytes);
  const release = resident.reserveStaging(size);
  if (!release) return rows;
  release();
  const sealed = sealResidentRecords(rows);
  resident.retain(
    key,
    sealed,
    size,
    Object.values(rows.inputs).map((input) => input.path),
    true,
  );
  const template = resident.borrow<SnapshotRecordGroups>(key);
  return template ? requestRecords(template) : rows;
}
