import {
  type EvidenceReservation,
  reserveEvidenceBytes,
  residentSnapshotRoom,
} from '#utils/evidence-budget';
import { copyOwnedBuffer } from '#utils/values';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import { withNativeFingerprintRecords } from '../typescript-semantic/native-file-identity';
import { readAnalysisRecord } from './analysis-record-origin';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  expandEvidenceBytes,
} from './compressed-evidence-page';
import type {
  AnalysisInput,
  AnalysisSnapshot,
  CaptureStoredStartup,
} from './contracts';
import {
  currentEvidenceSpool,
  retainEvidenceReservation,
} from './evidence-scope';
import {
  bindInvalidationPages,
  indexInvalidationPage,
  InvalidationPage,
} from './invalidation';
import {
  type CoverageIndexInternScope,
  createCoverageIndexInternScope,
  withCoverageIndexInterning,
} from './native-proof-schema';
import { PagedAnalysisRecords } from './paged-analysis-records';
import { profileSnapshot } from './profile-decisions';
import { hasValidLocalRecords, readVerifiedRecords } from './resident-block';
import {
  freezeStoredAnalysisRecords,
  markStoredSnapshot,
  parseAnalysisSnapshotRoot,
} from './snapshot-schema';
import {
  analysisBlockKey,
  analysisBlockReader,
  type AnalysisBlockReadFilter,
  type AnalysisBlockReference,
  createSharedCoverageIndexReader,
  emptyRecords,
  snapshotGroups,
  type SnapshotRecordGroups,
} from './snapshot-shards';
import { SnapshotStartupRecords } from './snapshot-startup';
import { hasValidSnapshotRecords } from './snapshot-validation';
import {
  registerStoredSourceScopeSummaries,
  type StoredSourceScopeSummary,
  summarizeStoredSourceScope,
} from './stored-scope-summary';

type Group = keyof SnapshotRecordGroups;
type PageKey = string | null;
type Row = SnapshotRecordGroups[Group][string];

const MAX_STORED_LOADED_SCOPES = 256;
const MAX_STORED_DECODED_BYTES = 384 * 1024 * 1024;
const STORED_DECODED_BYTE_MULTIPLIER = 8;

function lookup(
  read: (group: Group, id: string) => Row | undefined,
  sharedInputs?: Record<string, AnalysisInput>,
): SnapshotRecordGroups {
  const records = emptyRecords();
  for (const group of snapshotGroups) {
    if (group === 'inputs' && sharedInputs !== undefined) {
      const directInputs = Object.assign(
        Object.create(null) as Record<string, AnalysisInput>,
        sharedInputs,
      );
      Object.defineProperty(records, group, { value: directInputs });
      continue;
    }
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

function isSameAnalysisInput(
  left: AnalysisInput,
  right: AnalysisInput,
): boolean {
  if (
    left.path !== right.path ||
    left.kind !== right.kind ||
    left.version !== right.version ||
    left.contentStamp !== right.contentStamp
  )
    return false;
  const leftText = left.textVersions;
  const rightText = right.textVersions;
  return (
    leftText === rightText ||
    (leftText !== undefined &&
      rightText !== undefined &&
      leftText.utf8 === rightText.utf8 &&
      leftText.typescript === rightText.typescript)
  );
}

function canMergeSharedInputs(
  target: Record<string, AnalysisInput>,
  source: Record<string, AnalysisInput>,
): boolean {
  for (const [id, input] of Object.entries(source)) {
    if (Object.hasOwn(target, id)) {
      if (!isSameAnalysisInput(target[id]!, input)) return false;
      continue;
    }
    if (Object.hasOwn(Object.prototype, id)) {
      Object.defineProperty(target, id, {
        value: input,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      target[id] = input;
    }
  }
  return true;
}

function hasValidPages(
  blocks: ReadonlyMap<PageKey, AnalysisBlockReference>,
  pages: PagedAnalysisRecords,
  summaries: Map<string, StoredSourceScopeSummary>,
  startup?: SnapshotStartupRecords,
): boolean {
  const ledger = pages.readScope(null);
  const mergedInputs: Record<string, AnalysisInput> = {};
  const registeredFiles = new Set<string>();
  const fileSignatures = new Map<string, string>();
  const outside: PageKey[] = [];

  for (const [pageKey, block] of blocks) {
    const rows = pageKey === null ? ledger : pages.readScope(pageKey);
    if (!canMergeSharedInputs(mergedInputs, rows.inputs)) return false;

    const duplicateFiles = new Set<string>();
    for (const [file, facts] of Object.entries(rows.files)) {
      const signature = `${facts.compilerVersion}\0${facts.physicalVersion}\0${facts.sourceVersion}`;
      if (registeredFiles.has(file)) {
        if (fileSignatures.get(file) !== signature) return false;
        duplicateFiles.add(file);
      } else {
        registeredFiles.add(file);
        fileSignatures.set(file, signature);
      }
    }

    pages.registerStored(pageKey, rows, {
      skipInputs: true,
      sharedFiles: duplicateFiles.size > 0 ? duplicateFiles : undefined,
    });
    const sourceConfigEntries = Object.entries(rows.sourceConfigs);
    if (sourceConfigEntries.length > 0)
      pages.retainExposedGroup('sourceConfigs', sourceConfigEntries);
    if (block.kind === 'src' && block.scope !== null) {
      const summary = summarizeStoredSourceScope(block.scope, rows, block);
      if (summary !== undefined) summaries.set(block.scope, summary);
    }
    startup?.collect(rows, mergedInputs);

    if (hasValidLocalRecords(rows, block)) {
      continue;
    }
    // A shard describes storage placement. Validate cross-shard and ledger
    // joins once after all keys and shared inputs are registered.
    outside.push(pageKey);
  }
  pages.bindSharedInputs(mergedInputs);
  if (outside.length === 0) {
    return true;
  }
  const all = lookup(
    (group, id) =>
      readAnalysisRecord(pages.rows[group] as Record<string, Row>, id),
    mergedInputs,
  );
  return outside.every((pageKey) => {
    const rows = pages.readScope(pageKey);
    return hasValidSnapshotRecords(rows, all);
  });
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
      if (reference.kind === 'ledger') return readStorage!(reference);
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
        captured.set(reference.digest, copyOwnedBuffer(bytes));
      else {
        const room = residentSnapshotRoom(envelopeBytes);
        const page = compressEvidenceBytes(
          bytes,
          bytes.length <= room ? undefined : spool,
          { precompressed: true },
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
  const blocks = new Map(
    source.facts.map((block) => [analysisBlockKey(block), block]),
  );
  const coverageInternScope = createCoverageIndexInternScope();
  const sharedCoverageHolder: {
    indexes?: ReadonlyMap<string, SourceConfigCoverageIndex>;
  } = {};
  const coverageReader = createSharedCoverageIndexReader(
    () => sharedCoverageHolder.indexes,
  );
  const load = (key: PageKey): SnapshotRecordGroups => {
    const block = blocks.get(key)!;
    return withCoverageIndexInterning(coverageInternScope, () =>
      source.withVerifiedBlock(block, (bytes) =>
        readVerifiedRecords(block, bytes, {
          coverageReader,
          ...(block.kind === 'ledger' && {
            onSharedCoverageIndexes: (indexes) => {
              sharedCoverageHolder.indexes = indexes;
            },
          }),
        }),
      ),
    );
  };
  const pages = new PagedAnalysisRecords(load, undefined, {
    maxLoadedScopes: MAX_STORED_LOADED_SCOPES,
    maxLoadedBytes: MAX_STORED_DECODED_BYTES,
    scopeBytes: (scope) =>
      (blocks.get(scope)?.bytes ?? 0) * STORED_DECODED_BYTE_MULTIPLIER,
  });
  const readCapturedBytes = (digest: string): Buffer | undefined => {
    const prior = captured.get(digest);
    if (prior === undefined) return undefined;
    return Buffer.isBuffer(prior)
      ? prior
      : expandEvidenceBytes(prior, (raw) => raw);
  };
  const summaries = new Map<string, StoredSourceScopeSummary>();
  const startup = options?.captureStartup && new SnapshotStartupRecords();
  let isOpen = false;
  let isPagesClosed = false;
  try {
    if (
      !profileSnapshot('snapshot.validate-pages', () =>
        withNativeFingerprintRecords(() =>
          hasValidPages(blocks, pages, summaries, startup),
        ),
      )
    )
      return undefined;
    readStorage = undefined;
    const snapshot = markStoredSnapshot(
      pages.snapshot(root, freezeStoredAnalysisRecords),
    );
    // Defer building per-shard InvalidationPage reverse indexes until an edit
    // or context invalidation actually queries them (zero cost on warm hits).
    bindInvalidationPages(snapshot, () => {
      if (isPagesClosed) return [new InvalidationPage(snapshot)];
      const built: InvalidationPage[] = [];
      for (const [pageKey, block] of blocks) {
        built.push(
          indexInvalidationPage(() => pages.readScope(pageKey), block),
        );
      }
      return built;
    });
    registerStoredSourceScopeSummaries(
      snapshot,
      summaries,
      readCapturedBytes,
      sharedCoverageHolder.indexes === undefined
        ? undefined
        : new Set(sharedCoverageHolder.indexes.keys()),
    );
    if (startup !== undefined)
      options?.captureStartup?.({
        snapshot,
        ...startup,
        importerVersions: startup.orderedImporters(snapshot.importers),
      });
    if (credit !== undefined || currentEvidenceSpool() !== undefined)
      retainSnapshotPages(credit, captured, pages, coverageInternScope, () => {
        isPagesClosed = true;
      });
    isOpen = true;
    return snapshot;
  } finally {
    readStorage = undefined;
    if (!isOpen) {
      isPagesClosed = true;
      pages.close();
      captured.clear();
      coverageInternScope.clear();
      credit?.release();
    }
  }
}

function retainSnapshotPages(
  credit: EvidenceReservation | undefined,
  captured: Map<string, Buffer | CompressedEvidencePage>,
  pages: PagedAnalysisRecords,
  coverageInternScope: CoverageIndexInternScope,
  onClose: () => void,
): void {
  retainEvidenceReservation({
    resize: (bytes) => credit?.resize(bytes),
    release() {
      onClose();
      pages.close();
      captured.clear();
      coverageInternScope.clear();
      credit?.release();
    },
  });
}
