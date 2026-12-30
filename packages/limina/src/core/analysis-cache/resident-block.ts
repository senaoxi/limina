import { compareCodeUnits } from '#utils/collections';
import { requestSignal } from '#utils/request-signal';
import {
  type ResidentAnalysis,
  residentAnalysis,
  residentEntryBytes,
} from '#utils/resident-analysis';
import { isDeepStrictEqual } from 'node:util';
import { currentProfile } from '../../application/analysis/observability';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { freezeOwnedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { profileSnapshot } from './profile-decisions';
import { detachResidentData } from './resident-data';
import { storedProjectReferences } from './shard-codec';
import { inspectShardContainerHeader } from './shard-container';
import type { SharedCoverageIndexReader } from './shard-native-codec';
import {
  parseStoredSnapshotRecords,
  sealResidentRecords,
} from './snapshot-schema';
import {
  type AnalysisBlockReference,
  createSharedCoverageIndexReader,
  decodeCheckedBlock,
  type EncodedBlock,
  type SnapshotRecordGroups,
  validateSharedCoverageIndexes,
} from './snapshot-shards';
import { hasValidSnapshotRecords } from './snapshot-validation';

// Only a self-contained proof belongs to a block. Joins through a ledger
// or another scope are rechecked against that request's selected pages.
const templates = new WeakMap<SnapshotRecordGroups, SnapshotRecordGroups>();
const selfContained = new WeakSet<SnapshotRecordGroups>();
const ledgerCoverageByTemplate = new WeakMap<
  SnapshotRecordGroups,
  ReadonlyMap<string, SourceConfigCoverageIndex>
>();

export function hasValidLocalRecords(
  rows: SnapshotRecordGroups,
  block: AnalysisBlockReference,
): boolean {
  const template = templates.get(rows);
  // If a detached copy was unavailable, the pager has
  // verified its bytes and parsed its schema again. Only the deterministic
  // joins within those exact bytes can survive without the decoded rows.
  const cache = template ? undefined : residentAnalysis();
  const key = cache && `local:${blockKey(block)}`;
  if (template ? selfContained.has(template) : key && cache?.get(key)) {
    currentProfile()?.metric(
      'snapshot.reused-structure',
      ['invocation'],
      'calls',
      1,
    );
    return true;
  }
  if (!hasValidSnapshotRecords(rows, rows)) return false;
  if (template) selfContained.add(template);
  else if (key) cache?.retain(key, true, 8, [], 'index');
  return true;
}

function mapSnapshots(
  rows: SnapshotRecordGroups,
  map: (snapshot: NativeEvidenceSnapshot) => NativeEvidenceSnapshot,
): SnapshotRecordGroups {
  let contexts: SnapshotRecordGroups['contexts'] | undefined;
  for (const [id, record] of Object.entries(rows.contexts)) {
    const native = record.native;
    if (!native) continue;
    const snapshot = map(native.snapshot);
    if (snapshot === native.snapshot) continue;
    contexts ??= { ...rows.contexts };
    contexts[id] = Object.freeze({
      ...record,
      native: Object.freeze({ ...native, snapshot }),
    });
  }
  return {
    ...rows,
    contexts: contexts ? Object.freeze(contexts) : rows.contexts,
  };
}

// Adjacent pages often repeat the entire workspace membership list. Keep a
// single weak hint per session, never an identity proof or an eviction root.
const coverage = new WeakMap<
  ResidentAnalysis,
  WeakRef<NativeEvidenceSnapshot['coverageIndexes']>
>();

function sealTemplate(rows: SnapshotRecordGroups, resident: ResidentAnalysis) {
  return sealResidentRecords(
    mapSnapshots(rows, (snapshot) => {
      const indexes = snapshot.coverageIndexes;
      if (indexes.length === 0) return snapshot;
      const previous = coverage.get(resident)?.deref();
      if (previous === indexes) return snapshot;
      if (!previous || !isDeepStrictEqual(previous, indexes)) {
        coverage.set(resident, new WeakRef(indexes));
        return snapshot;
      }
      return freezeOwnedNativeData({ ...snapshot, coverageIndexes: previous });
    }),
  );
}

// Only the root of a Native snapshot can receive an execution receipt or
// evidence spool binding. Give the request its own root and share frozen data.
function requestRecords(template: SnapshotRecordGroups): SnapshotRecordGroups {
  const view = mapSnapshots(template, (snapshot) =>
    freezeOwnedNativeData({ ...snapshot }),
  );
  templates.set(view, template);
  return view;
}

function prepareTemplate(
  copy: SnapshotRecordGroups,
  resident: ResidentAnalysis,
): SnapshotRecordGroups {
  const template = profileSnapshot('snapshot.stage-schema', () =>
    sealTemplate(parseStoredSnapshotRecords(copy), resident),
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

function collectPublishedCoverage(
  rows: Record<string, unknown>,
): SourceConfigCoverageIndex[] | undefined {
  const contexts = rows.contexts;
  if (contexts === null || typeof contexts !== 'object') return undefined;
  let result: SourceConfigCoverageIndex[] | undefined;
  for (const context of Object.values(contexts as Record<string, unknown>)) {
    const indexes = (
      context as {
        native?: {
          snapshot?: { coverageIndexes?: readonly SourceConfigCoverageIndex[] };
        };
      }
    )?.native?.snapshot?.coverageIndexes;
    if (!Array.isArray(indexes) || indexes.length === 0) continue;
    result ??= [];
    for (const index of indexes) result.push(index);
  }
  return result;
}

// Leave small pages on the cheap copy path. For larger pages account for
// shared nodes and interned text instead of estimating from wire size alone.
function planBlock<T extends object>(
  bytes: Buffer,
  rows: T,
  coverage?: Iterable<SourceConfigCoverageIndex>,
  isOwnedPlainData = false,
) {
  const raw = inspectShardContainerHeader(bytes).rawByteLength;
  if (raw < 32 * 1024) return { size: raw * 8 };
  const owned = detachResidentData(
    rows,
    false,
    coverage,
    isOwnedPlainData ? { ownedPlainData: true } : undefined,
  );
  return owned
    ? { size: Math.max(raw, owned.bytes), copy: owned.data }
    : undefined;
}

function planPublication(
  block: EncodedBlock,
  rows: SnapshotRecordGroups,
  sharedCoverage?: ReadonlyMap<string, SourceConfigCoverageIndex>,
) {
  const raw = inspectShardContainerHeader(block.bytes).rawByteLength;
  // The encoder interns equal Vue queries that were distinct objects in the
  // producer. For large tables use precisely the sharing a disk reader sees.
  const coverageReader =
    sharedCoverage === undefined
      ? undefined
      : createSharedCoverageIndexReader(() => sharedCoverage);
  const compact =
    raw >= 512 * 1024 && Object.keys(rows.vueContexts).length > 0
      ? (decodeCheckedBlock(block.reference, block.bytes, {
          coverageReader,
        }) as SnapshotRecordGroups)
      : rows;
  return planBlock(
    block.bytes,
    compact,
    collectPublishedCoverage(compact as Record<string, unknown>),
  );
}

export function stageResidentPublication(): ResidentPublication | undefined {
  const resident = residentAnalysis();
  return resident && new ResidentPublication(resident);
}

// The encoder has finished partitioning and enriching these rows. Copy only
// the detached data before the producer can release the current scope.
export class ResidentPublication {
  readonly #resident: ResidentAnalysis;
  readonly #reused = new Set<string>();
  readonly #staged: {
    key: string;
    rows: SnapshotRecordGroups;
    size: number;
    release: () => void;
  }[] = [];

  constructor(resident: ResidentAnalysis) {
    this.#resident = resident;
  }

  capture(
    block: EncodedBlock,
    rows: SnapshotRecordGroups,
    sharedCoverage?: ReadonlyMap<string, SourceConfigCoverageIndex>,
  ): void {
    const key = blockKey(block.reference);
    // The encoder has already established the content digest. An identical
    // template needs neither a second staging reservation nor a fresh copy.
    if (this.#resident.reuse(key)) {
      this.#reused.add(key);
      return;
    }
    let plan: ReturnType<typeof planPublication>;
    try {
      plan = profileSnapshot('snapshot.stage-data', () =>
        planPublication(block, rows, sharedCoverage),
      );
    } catch {
      return;
    }
    if (!plan) return;
    const { size, copy: detached } = plan;
    const release = this.#resident.reserveStaging(
      residentEntryBytes(key, size, Object.keys(rows.inputs).length),
    );
    if (!release) return;
    try {
      const copy =
        detached ??
        profileSnapshot('snapshot.stage', () => structuredClone(rows));
      for (const group of Object.keys(copy) as (keyof SnapshotRecordGroups)[]) {
        const table = copy[group];
        copy[group] = Object.fromEntries(
          Object.keys(table)
            .sort(compareCodeUnits)
            .map((key) => [key, table[key]]),
        ) as never;
      }
      // Project, file and importer DTOs use JSON object fields in the shard codec.
      // Opaque tagged payloads elsewhere keep their own undefined semantics.
      for (const project of Object.values(copy.projects))
        project.references = storedProjectReferences(project.references);
      for (const { project } of Object.values(copy.contexts)) {
        omitUndefinedFields(project);
        if (project.projectReferences)
          project.projectReferences = project.projectReferences.map((item) => {
            const reference = { ...item };
            omitUndefinedFields(reference);
            return reference;
          });
      }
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
      const prepared = prepareTemplate(copy, this.#resident);
      if (
        sharedCoverage !== undefined &&
        sharedCoverage.size > 0 &&
        block.reference.kind === 'ledger'
      ) {
        ledgerCoverageByTemplate.set(
          prepared,
          validateSharedCoverageIndexes(sharedCoverage),
        );
      }
      this.#staged.push({
        key,
        rows: prepared,
        size,
        release,
      });
    } catch {
      release();
    }
  }

  commit(): void {
    if (requestSignal()?.aborted) return;
    // Staging and commit run in different request scopes. Keep identical
    // pages in the newly committed set without staging another copy.
    for (const key of this.#reused) this.#resident.reuse(key);
    this.#reused.clear();
    for (const { key, rows, size, release } of this.#staged) {
      release();
      this.#resident.retain(
        key,
        rows,
        size,
        Object.values(rows.inputs).map((input) => input.path),
        'history',
      );
    }
    this.#staged.length = 0;
  }

  close(): void {
    this.#reused.clear();
    for (const item of this.#staged) item.release();
    this.#staged.length = 0;
  }
}

export interface ReadVerifiedRecordsOptions {
  readonly coverageReader?: SharedCoverageIndexReader;
  readonly onSharedCoverageIndexes?: (
    indexes: ReadonlyMap<string, SourceConfigCoverageIndex>,
  ) => void;
}

function decodeRecords(
  block: AnalysisBlockReference,
  bytes: Buffer,
  shouldRetain = false,
  options?: ReadVerifiedRecordsOptions,
) {
  const sharedHolder: {
    validated?: ReadonlyMap<string, SourceConfigCoverageIndex>;
  } = {};
  const value = profileSnapshot('snapshot.decode', () =>
    decodeCheckedBlock(block, bytes, {
      coverageReader: options?.coverageReader,
      onSharedCoverageIndexes: (raw) => {
        const validated = validateSharedCoverageIndexes(raw);
        sharedHolder.validated = validated;
        options?.onSharedCoverageIndexes?.(validated);
      },
    }),
  );
  const plan = shouldRetain
    ? planBlock(bytes, value, collectPublishedCoverage(value), true)
    : undefined;
  const rows = profileSnapshot('snapshot.schema', () =>
    parseStoredSnapshotRecords(plan?.copy ?? value),
  );
  return { rows, size: plan?.size, sharedCoverage: sharedHolder.validated };
}

// Called only after verifying the requested physical block and its digest.
export function readVerifiedRecords(
  block: AnalysisBlockReference,
  bytes: Buffer,
  options?: ReadVerifiedRecordsOptions,
): SnapshotRecordGroups {
  const resident = residentAnalysis();
  if (!resident) return decodeRecords(block, bytes, false, options).rows;
  const key = blockKey(block);
  const previous = resident.borrow<SnapshotRecordGroups>(key);
  if (previous) {
    currentProfile()?.metric(
      'daemon.restored-blocks',
      ['invocation'],
      'calls',
      1,
    );
    const shared = ledgerCoverageByTemplate.get(previous);
    if (shared !== undefined) options?.onSharedCoverageIndexes?.(shared);
    return profileSnapshot('daemon.memory-restore', () =>
      requestRecords(previous),
    );
  }
  const { rows, size, sharedCoverage } = decodeRecords(
    block,
    bytes,
    true,
    options,
  );
  currentProfile()?.metric('daemon.decoded-blocks', ['invocation'], 'calls', 1);
  if (size === undefined) return rows;
  const sealed = sealTemplate(rows, resident);
  if (sharedCoverage !== undefined)
    ledgerCoverageByTemplate.set(sealed, sharedCoverage);
  resident.retain(
    key,
    sealed,
    size,
    Object.values(rows.inputs).map((input) => input.path),
    'history',
  );
  const template = resident.borrow<SnapshotRecordGroups>(key);
  return template ? requestRecords(template) : rows;
}
