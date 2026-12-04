import {
  type EvidenceReservation,
  reserveEvidenceBytes,
  residentSnapshotRoom,
} from '#utils/evidence-budget';
import { readAnalysisRecord } from './analysis-record-origin';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  expandEvidenceBytes,
} from './compressed-evidence-page';
import type { AnalysisSnapshot, CaptureStoredStartup } from './contracts';
import {
  currentEvidenceSpool,
  retainEvidenceReservation,
} from './evidence-scope';
import { PagedAnalysisRecords } from './paged-analysis-records';
import {
  freezeStoredAnalysisRecords,
  markStoredSnapshot,
  parseAnalysisSnapshotRoot,
  parseStoredSnapshotRecords,
} from './snapshot-schema';
import {
  analysisBlockReader,
  type AnalysisBlockReadFilter,
  type AnalysisBlockReference,
  emptyRecords,
  snapshotGroups,
  type SnapshotRecordGroups,
} from './snapshot-shards';
import { SnapshotStartupRecords } from './snapshot-startup';
import { hasValidSnapshotRecords } from './snapshot-validation';

type Group = keyof SnapshotRecordGroups;
type Scope = string | null;
type Row = SnapshotRecordGroups[Group][string];

function lookup(
  read: (group: Group, id: string) => Row | undefined,
): SnapshotRecordGroups {
  const records = emptyRecords();
  for (const group of snapshotGroups) {
    Object.defineProperty(records, group, {
      value: new Proxy(
        {},
        {
          get: (_target, id) =>
            typeof id === 'string' ? read(group, id) : undefined,
        },
      ),
    });
  }
  return records;
}

function hasValidPages(
  scopes: Iterable<Scope>,
  read: (scope: Scope) => SnapshotRecordGroups,
  pages: PagedAnalysisRecords,
  startup?: SnapshotStartupRecords,
): boolean {
  const ledger = pages.readScope(null);
  const outside: Scope[] = [];
  for (const scope of scopes) {
    const rows = scope === null ? ledger : read(scope);
    pages.registerStored(scope, rows);
    startup?.collect(rows, ledger.inputs);
    let hasOutsideLookup = false;
    const available = lookup((group, id) => {
      const row = Object.hasOwn(rows[group], id)
        ? rows[group][id]
        : Object.hasOwn(ledger[group], id)
          ? ledger[group][id]
          : undefined;
      if (row === undefined) hasOutsideLookup = true;
      return row;
    });
    if (hasValidSnapshotRecords(rows, available)) continue;
    if (!hasOutsideLookup) return false;
    // A scope describes storage placement. Validate cross-scope joins after
    // all keys are known, without turning the stored model into one large table.
    outside.push(scope);
  }
  const all = lookup((group, id) =>
    readAnalysisRecord(pages.rows[group] as Record<string, Row>, id),
  );
  return outside.every((scope) =>
    hasValidSnapshotRecords(pages.readScope(scope), all),
  );
}

export function openStoredAnalysisSnapshot(
  value: unknown,
  read: (reference: AnalysisBlockReference) => Buffer,
  identity: string,
  version: string,
  options?: {
    readonly filter?: AnalysisBlockReadFilter;
    captureStartup?: CaptureStoredStartup;
  },
): AnalysisSnapshot | undefined {
  const root = parseAnalysisSnapshotRoot(value, identity);
  if (!root?.configModules.complete || root.header.configVersion !== version)
    return undefined;

  // A concurrent publisher can delete the previous generation after opening.
  // Keep owned compressed bytes for later decoding and release the disk reader.
  const captured = new Map<string, Buffer | CompressedEvidencePage>();
  let envelopeBytes = 0;
  let residentBytes = 0;
  let credit: EvidenceReservation | undefined;
  let readStorage: typeof read | undefined = read;
  const source = analysisBlockReader(
    value,
    (reference) => {
      if (reference.kind === 'pool' || reference.scope === null)
        return readStorage!(reference);
      const prior = captured.get(reference.digest);
      if (prior !== undefined)
        return Buffer.isBuffer(prior)
          ? prior
          : expandEvidenceBytes(prior, (raw) => raw);
      if (readStorage === undefined)
        throw new Error('Stored analysis pages are closed.');
      const bytes = readStorage(reference);
      if (bytes.length !== reference.bytes)
        throw new Error('Analysis block content changed.');
      const spool = currentEvidenceSpool();
      envelopeBytes += bytes.length;
      if (spool === undefined)
        captured.set(reference.digest, Buffer.from(bytes));
      else {
        const room = residentSnapshotRoom(envelopeBytes);
        const page = compressEvidenceBytes(
          bytes,
          bytes.length <= room ? undefined : spool,
        );
        if (Buffer.isBuffer(page.bytes)) {
          const capacity = page.bytes.buffer.byteLength;
          if (capacity > room) {
            captured.set(reference.digest, {
              ...page,
              bytes: spool.write(page.bytes),
            });
            return bytes;
          }
          credit ??= reserveEvidenceBytes('buffer', 0);
          residentBytes += capacity;
          credit.resize(residentBytes);
        }
        captured.set(reference.digest, page);
      }
      return bytes;
    },
    options,
  );
  const blocks = new Map(source.facts.map((block) => [block.scope, block]));
  const load = (scope: Scope): SnapshotRecordGroups =>
    parseStoredSnapshotRecords(source.read(blocks.get(scope)!));
  const pages = new PagedAnalysisRecords(load);
  const startup = options?.captureStartup && new SnapshotStartupRecords();
  let isOpen = false;
  try {
    if (!hasValidPages(blocks.keys(), load, pages, startup)) return undefined;
    readStorage = undefined;
    const snapshot = markStoredSnapshot(
      pages.snapshot(root, freezeStoredAnalysisRecords),
    );
    if (startup !== undefined)
      options?.captureStartup?.({
        snapshot,
        ...startup,
        importerVersions: startup.orderedImporters(snapshot.importers),
      });
    if (credit !== undefined) retainSnapshotPages(credit, captured);
    isOpen = true;
    return snapshot;
  } finally {
    readStorage = undefined;
    if (!isOpen) {
      captured.clear();
      credit?.release();
    }
  }
}

function retainSnapshotPages(
  credit: EvidenceReservation,
  pages: Map<string, Buffer | CompressedEvidencePage>,
): void {
  retainEvidenceReservation({
    resize: (bytes) => credit.resize(bytes),
    release() {
      pages.clear();
      credit.release();
    },
  });
}
