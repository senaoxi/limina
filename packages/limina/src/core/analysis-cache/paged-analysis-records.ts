import { availableEvidenceMemoryBytes } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import {
  bindAnalysisLedger,
  markRestoredAnalysisRow,
  registerAnalysisRecordReader,
} from './analysis-record-origin';
import type { AnalysisSnapshot } from './contracts';
import { registerAnalysisRecordScan } from './record-iteration';
import {
  emptyRecords,
  snapshotGroups,
  type SnapshotRecordGroups,
} from './snapshot-shards';
import { StoredHashIndex } from './stored-key-index';

type Group = keyof SnapshotRecordGroups;
type Scope = string | null;
type StoredRow = SnapshotRecordGroups[Group][string];
type SnapshotRoot = Pick<AnalysisSnapshot, 'header' | 'configModules'>;
export type AnalysisPageKeys = Partial<Record<Group, readonly string[]>>;
export interface PagedAnalysisRecordsOptions {
  readonly maxLoadedScopes?: number;
  readonly maxLoadedBytes?: number;
  readonly scopeBytes?: (scope: string) => number;
}

interface LoadedScopeEntry {
  readonly rows: SnapshotRecordGroups;
  readonly bytes: number;
}

const DEFAULT_LOADED_SCOPE_LIMIT = 2;
const HIGH_MEMORY_THRESHOLD_BYTES = 384 * 1024 * 1024;

const materialize = new WeakMap<AnalysisSnapshot, () => void>();

export class PagedAnalysisRecords {
  readonly #load: (scope: Scope) => SnapshotRecordGroups;
  readonly #publish?: (scope: Scope, rows: SnapshotRecordGroups) => void;
  readonly #maxLoadedScopes: number;
  readonly #maxLoadedBytes: number | undefined;
  readonly #scopeBytes: ((scope: string) => number) | undefined;
  readonly #scopes = new Set<Scope>();
  readonly #addresses = Object.fromEntries(
    snapshotGroups.map((group) => [group, new Map<string, Scope>()]),
  ) as Record<Group, Map<string, Scope> | StoredHashIndex>;
  readonly #exposed = new Map<Group, Map<string, StoredRow>>();
  readonly #retainedSourceConfigs = new Map<string, StoredRow>();
  readonly #loaded = new Map<string, LoadedScopeEntry>();
  #loadedBytes = 0;
  #closed = false;
  #ledger: SnapshotRecordGroups | undefined;
  #leadingLedger?: SnapshotRecordGroups;
  #sharedInputs?: Record<string, StoredRow>;
  readonly rows: SnapshotRecordGroups;

  constructor(
    load: (scope: Scope) => SnapshotRecordGroups,
    publish?: (scope: Scope, rows: SnapshotRecordGroups) => void,
    options?: PagedAnalysisRecordsOptions,
  ) {
    this.#publish = publish;
    this.#load = load;
    this.#maxLoadedScopes = Math.max(
      DEFAULT_LOADED_SCOPE_LIMIT,
      options?.maxLoadedScopes ?? DEFAULT_LOADED_SCOPE_LIMIT,
    );
    this.#maxLoadedBytes = options?.maxLoadedBytes;
    this.#scopeBytes = options?.scopeBytes;
    this.rows = Object.fromEntries(
      snapshotGroups.map((group) => [group, this.#table(group)]),
    ) as SnapshotRecordGroups;
  }

  #table(group: Group): Record<string, unknown> {
    const exposed = new Map<string, StoredRow>();
    this.#exposed.set(group, exposed);
    const read = (id: string, shouldPublish?: true): StoredRow | undefined => {
      if (group === 'inputs' && this.#sharedInputs !== undefined) {
        return Object.hasOwn(this.#sharedInputs, id)
          ? this.#sharedInputs[id]
          : undefined;
      }
      const owned = exposed.get(id);
      if (owned !== undefined) return owned;
      if (group === 'sourceConfigs') {
        const retained = this.#retainedSourceConfigs.get(id);
        if (retained !== undefined) {
          if (shouldPublish) exposed.set(id, retained);
          return retained;
        }
      }
      const scope = this.#addresses[group].get(id);
      if (scope === undefined) {
        const ledger = this.#leadingLedger?.[group];
        return ledger && Object.hasOwn(ledger, id) ? ledger[id] : undefined;
      }
      if (
        group === 'files' &&
        (!shouldPublish || this.#publish === undefined)
      ) {
        for (const entry of this.#loaded.values()) {
          if (Object.hasOwn(entry.rows.files, id)) {
            const value = entry.rows.files[id]!;
            markRestoredAnalysisRow(table, id, value);
            if (shouldPublish) exposed.set(id, value);
            return value;
          }
        }
      }
      const rows = this.readScope(scope);
      if (shouldPublish) this.#publish?.(scope, rows);
      const value = rows[group][id]!;
      markRestoredAnalysisRow(table, id, value);
      if (shouldPublish && value !== undefined) exposed.set(id, value);
      return value;
    };
    const table: Record<string, unknown> = new Proxy(
      {},
      {
        get: (target, id) =>
          typeof id === 'string' ? read(id, true) : Reflect.get(target, id),
        has: (_target, id) =>
          typeof id === 'string' && this.#hasRecord(group, id),
        ownKeys: () => {
          if (group === 'inputs' && this.#sharedInputs !== undefined)
            return Object.keys(this.#sharedInputs);
          const ids = this.#ledgerKeys(group);
          const addresses = this.#addresses[group];
          for (const id of addresses.keys()) ids.push(id);
          return ids;
        },
        getOwnPropertyDescriptor: (_target, id) =>
          typeof id === 'string' && this.#hasRecord(group, id)
            ? { enumerable: true, configurable: true }
            : undefined,
        set: () => false,
        defineProperty: () => false,
        deleteProperty: () => false,
        preventExtensions: () => false,
        setPrototypeOf: () => false,
      },
    );
    registerAnalysisRecordReader(table, read);
    registerAnalysisRecordScan(table, () => this.#scan(group));
    return table;
  }

  #hasRecord(group: Group, id: string): boolean {
    return group === 'inputs' && this.#sharedInputs !== undefined
      ? Object.hasOwn(this.#sharedInputs, id)
      : this.#addresses[group].has(id) ||
          (this.#leadingLedger !== undefined &&
            Object.hasOwn(this.#leadingLedger[group], id));
  }

  #ledgerKeys(group: Group): string[] {
    return this.#leadingLedger ? Object.keys(this.#leadingLedger[group]) : [];
  }

  *#scan(group: Group): IterableIterator<readonly [string, unknown]> {
    if (group === 'inputs' && this.#sharedInputs !== undefined) {
      for (const [id, value] of Object.entries(this.#sharedInputs))
        yield [id, value];
      return;
    }
    const exposed = this.#exposed.get(group)!;
    let scope: Scope | undefined;
    let rows: SnapshotRecordGroups | undefined;
    const addresses = this.#addresses[group];
    for (const id of this.#ledgerKeys(group))
      yield [id, this.#leadingLedger![group][id]];
    for (const [id, location] of addresses) {
      const value = exposed.get(id);
      if (value !== undefined) {
        yield [id, value];
        continue;
      }
      if (location !== scope) {
        rows = this.readScope(location);
        scope = location;
      }
      yield [id, rows![group][id]];
    }
  }

  #materializedRecords(): SnapshotRecordGroups {
    const records = emptyRecords();
    if (this.#sharedInputs !== undefined) {
      for (const [id, value] of Object.entries(this.#sharedInputs))
        Object.defineProperty(records.inputs, id, {
          enumerable: true,
          configurable: true,
          writable: true,
          value,
        });
    }
    for (const scope of this.#scopes) {
      const page = this.readScope(scope);
      this.#publish?.(scope, page);
      for (const group of snapshotGroups) {
        if (group === 'inputs' && this.#sharedInputs !== undefined) continue;
        const exposed = this.#exposed.get(group)!;
        const entries = Object.entries(page[group]);
        for (const [id, value] of entries) {
          if (group === 'files' && Object.hasOwn(records.files, id)) continue;
          Object.defineProperty(records[group], id, {
            enumerable: true,
            configurable: true,
            writable: true,
            value: exposed.get(id) ?? value,
          });
        }
      }
    }
    return records;
  }

  #sealStoredAddresses(): void {
    if (this.#leadingLedger === undefined) return;
    for (const group of ['queries', 'importers'] as const) {
      const addresses = this.#addresses[group];
      if (!(addresses instanceof Map)) continue;
      const index = StoredHashIndex.capture(this.rows[group], addresses);
      if (index === undefined) continue;
      this.#addresses[group] = index;
    }
  }

  #loadedScopeLimit(): number {
    if (this.#maxLoadedScopes <= DEFAULT_LOADED_SCOPE_LIMIT)
      return DEFAULT_LOADED_SCOPE_LIMIT;
    return availableEvidenceMemoryBytes() >= HIGH_MEMORY_THRESHOLD_BYTES
      ? this.#maxLoadedScopes
      : DEFAULT_LOADED_SCOPE_LIMIT;
  }

  #loadedBytesLimit(): number | undefined {
    if (this.#maxLoadedBytes === undefined) return undefined;
    const available = availableEvidenceMemoryBytes();
    return available < HIGH_MEMORY_THRESHOLD_BYTES
      ? 0
      : Math.min(this.#maxLoadedBytes, Math.floor(available / 8));
  }

  #scopeWeight(scope: string): number {
    return Math.max(0, this.#scopeBytes?.(scope) ?? 0);
  }

  #evictOldest(): void {
    const oldest = this.#loaded.keys().next().value;
    if (oldest === undefined) return;
    const entry = this.#loaded.get(oldest)!;
    this.#loaded.delete(oldest);
    this.#loadedBytes = Math.max(0, this.#loadedBytes - entry.bytes);
  }

  #trimLoaded(incomingBytes = 0, shouldReserveSlot = false): void {
    const limit = this.#loadedScopeLimit();
    const maxCount = shouldReserveSlot ? Math.max(0, limit - 1) : limit;
    const byteLimit = this.#loadedBytesLimit();
    const minRetainedForBytes = shouldReserveSlot
      ? DEFAULT_LOADED_SCOPE_LIMIT - 1
      : DEFAULT_LOADED_SCOPE_LIMIT;
    while (this.#loaded.size > 0) {
      const isOverCount = this.#loaded.size > maxCount;
      const isOverBytes =
        byteLimit !== undefined &&
        this.#loaded.size > minRetainedForBytes &&
        this.#loadedBytes + incomingBytes > byteLimit;
      if (!isOverCount && !isOverBytes) break;
      this.#evictOldest();
    }
  }

  bindSharedInputs(inputs: Record<string, StoredRow>): void {
    this.#sharedInputs = inputs;
    bindAnalysisLedger(this.rows.inputs, inputs);
  }

  retainExposedGroup(
    group: 'sourceConfigs',
    entries: Iterable<readonly [string, StoredRow]>,
  ): void {
    const table = this.rows[group];
    for (const [id, value] of entries) {
      this.#retainedSourceConfigs.set(id, value);
      markRestoredAnalysisRow(table, id, value);
    }
  }

  registerStored(
    scope: Scope,
    rows: SnapshotRecordGroups,
    options?: { skipInputs?: boolean; sharedFiles?: ReadonlySet<string> },
  ): void {
    if (
      scope === null &&
      this.#scopes.size === 0 &&
      rows === this.#ledger &&
      !this.#publish &&
      !options?.skipInputs &&
      workflowMode() === 'active'
    ) {
      this.#scopes.add(null);
      this.#leadingLedger = rows;
      for (const group of snapshotGroups)
        bindAnalysisLedger(this.rows[group], rows[group]);
      return;
    }
    this.register(
      scope,
      Object.fromEntries(
        snapshotGroups.map((group) => {
          if (group === 'inputs' && options?.skipInputs) return [group, []];
          const keys = Object.keys(rows[group]);
          if (group === 'files' && options?.sharedFiles !== undefined)
            return [
              group,
              keys.filter((key) => !options.sharedFiles!.has(key)),
            ];
          return [group, keys];
        }),
      ),
    );
  }

  register(scope: Scope, keys: AnalysisPageKeys): void {
    if (this.#scopes.has(scope)) throw new Error('Duplicate analysis scope.');
    this.#scopes.add(scope);
    for (const group of snapshotGroups) {
      let addresses = this.#addresses[group];
      if (addresses instanceof StoredHashIndex) {
        addresses = new Map(addresses);
        this.#addresses[group] = addresses;
      }
      const ids = keys[group] ?? [];
      for (const id of ids) {
        if (this.#hasRecord(group, id))
          throw new Error('Duplicate analysis record.');
        addresses.set(id, scope);
      }
    }
  }

  close(): void {
    this.#closed = true;
    this.#retainedSourceConfigs.clear();
    this.#loaded.clear();
    this.#loadedBytes = 0;
  }

  readScope(scope: Scope): SnapshotRecordGroups {
    if (this.#closed) throw new Error('Stored analysis pages are closed.');
    if (scope === null) return (this.#ledger ??= this.#load(scope));
    const prior = this.#loaded.get(scope);
    if (prior !== undefined) {
      this.#loaded.delete(scope);
      this.#loaded.set(scope, prior);
      return prior.rows;
    }
    const bytes = this.#scopeWeight(scope);
    this.#trimLoaded(bytes, true);
    const rows = this.#load(scope);
    this.#loaded.set(scope, { rows, bytes });
    this.#loadedBytes += bytes;
    this.#trimLoaded();
    return rows;
  }

  snapshot(
    root: SnapshotRoot,
    finalize?: (records: SnapshotRecordGroups) => void,
  ): AnalysisSnapshot {
    this.#trimLoaded();
    this.#sealStoredAddresses();
    const backing = { records: this.rows };
    const snapshot = { ...root } as AnalysisSnapshot;
    for (const group of snapshotGroups)
      Object.defineProperty(snapshot, group, {
        enumerable: true,
        get: () => backing.records[group],
      });
    materialize.set(snapshot, () => {
      const all = this.#materializedRecords();
      finalize?.(all);
      backing.records = all;
      materialize.delete(snapshot);
    });
    return snapshot;
  }
}

export function materializePagedAnalysisSnapshot(
  snapshot: AnalysisSnapshot,
): AnalysisSnapshot {
  materialize.get(snapshot)?.();
  return snapshot;
}
