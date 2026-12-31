import { AsyncLocalStorage } from 'node:async_hooks';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from './evidence-budget';

// Only detached, immutable data belongs here. The caller must always supply
// the version obtained by observing the current input, even after a quiet watch.
type Retention = 'ordinary' | 'history' | 'index' | 'projection';
// Each pass can share keys with others. A producer-only prewarm must not
// retire the consumer's inputs or a different governance subscription.
type Domain = 'graph' | 'source' | 'proof';
type Owner =
  | 'prepare'
  | 'consumer'
  | 'export'
  | 'publication'
  | 'prewarm'
  | 'source:delta'
  | Domain
  | `${Domain}:prepare`
  | `verdict:${Domain}`;
interface WorkingSet {
  owner: Owner;
  keys: Map<string, symbol>;
}

interface RetainedWorkingSet {
  keys: Map<string, symbol>;
  generation: number;
  commitSeq: number;
}

interface Schedule {
  readonly projects: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pending: Set<string>;
}
interface Entry {
  schedule?: Schedule;
  readonly id: symbol;
  value: unknown;
  bytes: number;
  paths: Set<string>;
  borrowers: number;
  retention: Retention;
  invalidated: boolean;
  invalidatedAtCommit?: number;
}
interface Request {
  cache: ResidentAnalysis;
  revision: number;
  borrowed: Map<Entry, string>;
  closed: boolean;
  work?: WorkingSet;
  schedules?: Map<string, () => void>;
  staged?: Map<string, Entry>;
  publish?: () => void;
  discarded?: boolean;
}
const MAX_RESIDENT_BYTES = 256 * 1024 * 1024;
const MAX_DORMANT_COMMIT_LAG = 2;
const scopes = new AsyncLocalStorage<Request>();
export function residentAnalysis(): ResidentAnalysis | undefined {
  return scopes.getStore()?.cache;
}

async function withBorrowedRows<T>(
  result: Promise<T>,
  release: (hasSucceeded: boolean) => void,
): Promise<T> {
  let hasSucceeded = false;
  try {
    const value = await result;
    hasSucceeded = true;
    return value;
  } finally {
    release(hasSucceeded);
  }
}

// Diagnostics include the key and reverse input index as well as the rows.
export function residentEntryBytes(
  key: string,
  estimate: number,
  pathCount: number,
): number {
  return estimate + pathCount * 160 + key.length * 2 + 128;
}

export class ResidentAnalysis {
  readonly #entries = new Map<string, Entry>();
  readonly #byPath = new Map<string, Set<string>>();
  readonly #workingSets = new Map<Owner, RetainedWorkingSet>();
  readonly #active = new Map<Owner, WorkingSet>();
  readonly #observe?: (file: string) => void;
  readonly #maxBytes: number;
  #generation = 0;
  #commitSeq = 0;
  #bytes = 0;
  #indexBytes = 0;
  #projectionBytes = 0;
  #temporaryBytes = 0;
  #stagedBytes = 0;
  #peakStagedBytes = 0;
  #evictions = 0;
  #hits = 0;
  #misses = 0;
  #invalidations = 0;
  constructor(
    observe?: (file: string) => void,
    options?: { maxBytes?: number },
  ) {
    this.#observe = observe;
    this.#maxBytes = options?.maxBytes ?? MAX_RESIDENT_BYTES;
  }
  #byteBudget(): number {
    const halfAvailable = Math.floor(availableEvidenceMemoryBytes() / 2);
    return Math.max(0, Math.min(this.#maxBytes, halfAvailable));
  }
  #touch(key: string, entry: Entry): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
  }
  #isPinnedByActive(key: string, id: symbol): boolean {
    for (const active of this.#active.values()) {
      if (active.keys.get(key) === id) return true;
    }
    return false;
  }
  #isPinnedByWorkingSet(key: string, id: symbol): boolean {
    for (const set of this.#workingSets.values()) {
      if (set.keys.get(key) === id) return true;
    }
    return false;
  }
  #isProtectedFromEviction(key: string, entry: Entry): boolean {
    return entry.borrowers > 0 || this.#isPinnedByActive(key, entry.id);
  }
  #remove(key: string, shouldKeepPaths = false): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    if (entry.retention === 'index') this.#indexBytes -= entry.bytes;
    else if (entry.retention === 'projection')
      this.#projectionBytes -= entry.bytes;
    if (!entry.borrowers) this.#bytes -= entry.bytes;
    if (shouldKeepPaths) return;
    for (const file of entry.paths) {
      const records = this.#byPath.get(file)!;
      records.delete(key);
      if (records.size === 0) this.#byPath.delete(file);
    }
  }
  #evictKey(key: string, id: symbol): void {
    const entry = this.#entries.get(key);
    if (!entry || entry.id !== id) return;
    for (const set of this.#workingSets.values()) {
      if (set.keys.get(key) === id) set.keys.delete(key);
    }
    this.#remove(key);
    this.#evictions++;
  }
  #expireDormantWorkingSets(currentOwner: Owner): void {
    const expired: Map<string, symbol>[] = [];
    for (const [owner, set] of this.#workingSets) {
      if (
        owner === currentOwner ||
        // A Source delta still depends on the last full batch for untouched projects.
        (currentOwner === 'source:delta' && owner === 'prewarm') ||
        this.#active.has(owner) ||
        set.generation >= this.#generation ||
        this.#commitSeq - set.commitSeq < MAX_DORMANT_COMMIT_LAG
      )
        continue;
      this.#workingSets.delete(owner);
      expired.push(set.keys);
    }
    for (const keys of expired) {
      for (const [key, id] of keys) {
        const entry = this.#entries.get(key);
        if (
          !entry ||
          entry.id !== id ||
          this.#isPinnedByWorkingSet(key, id) ||
          this.#isPinnedByActive(key, id)
        )
          continue;
        this.#remove(key);
        this.#evictions++;
      }
    }
    // Reclaim stale invalidated history entries no longer pinned by any working
    // set (e.g. from owner-less runs) once enough commits have elapsed.
    for (const [key, entry] of this.#entries) {
      if (
        !entry.invalidated ||
        entry.invalidatedAtCommit === undefined ||
        this.#commitSeq - entry.invalidatedAtCommit < MAX_DORMANT_COMMIT_LAG ||
        this.#isProtectedFromEviction(key, entry) ||
        this.#isPinnedByWorkingSet(key, entry.id)
      )
        continue;
      this.#remove(key);
      this.#evictions++;
    }
  }
  #isPinnedByCurrentGeneration(key: string, id: symbol): boolean {
    for (const set of this.#workingSets.values()) {
      if (set.generation === this.#generation && set.keys.get(key) === id)
        return true;
    }
    return false;
  }
  #evictToBudget(protectedKey?: string): void {
    const budget = this.#byteBudget();
    if (this.#bytes <= budget) return;
    // Pass 1: evict non-borrowed invalidated entries (oldest LRU first).
    for (const [key, entry] of this.#entries) {
      if (this.#bytes <= budget) return;
      if (
        key === protectedKey ||
        !entry.invalidated ||
        this.#isProtectedFromEviction(key, entry)
      )
        continue;
      this.#evictKey(key, entry.id);
    }
    if (this.#bytes <= budget) return;
    // Pass 2: evict non-borrowed entries held only by lagging-generation working sets.
    for (const [key, entry] of this.#entries) {
      if (this.#bytes <= budget) return;
      if (
        key === protectedKey ||
        this.#isProtectedFromEviction(key, entry) ||
        this.#isPinnedByCurrentGeneration(key, entry.id)
      )
        continue;
      this.#evictKey(key, entry.id);
    }
    if (this.#bytes <= budget) return;
    // Pass 3: evict remaining non-borrowed non-active entries in LRU order.
    for (const [key, entry] of this.#entries) {
      if (this.#bytes <= budget) return;
      if (key === protectedKey || this.#isProtectedFromEviction(key, entry))
        continue;
      this.#evictKey(key, entry.id);
    }
  }
  #current(request: Request | undefined): request is Request {
    return (
      request?.cache === this &&
      !request.closed &&
      request.revision === this.#generation &&
      (!request.work || this.#active.get(request.work.owner) === request.work)
    );
  }
  #finish(work: WorkingSet, hasSucceeded: boolean): void {
    const { owner, keys } = work;
    if (this.#active.get(owner) === work) this.#active.delete(owner);
    // Track identities, not the rows. An unsuccessful pass can release its
    // own insertions without deleting a newer value under the same key.
    const candidates = hasSucceeded ? this.#workingSets.get(owner)?.keys : keys;
    if (hasSucceeded) {
      this.#commitSeq++;
      this.#workingSets.set(owner, {
        keys,
        generation: this.#generation,
        commitSeq: this.#commitSeq,
      });
      this.#expireDormantWorkingSets(owner);
    }
    if (candidates) {
      for (const [key, id] of candidates) {
        if (
          (hasSucceeded && keys.get(key) === id) ||
          this.#entries.get(key)?.id !== id ||
          this.#isPinnedByWorkingSet(key, id) ||
          this.#isPinnedByActive(key, id)
        )
          continue;
        this.#remove(key);
        this.#evictions++;
      }
    }
    this.#evictToBudget();
  }
  #entry(key: string): Entry | undefined {
    const request = scopes.getStore();
    return (
      (request?.cache === this ? request.staged?.get(key) : undefined) ??
      this.#entries.get(key)
    );
  }
  #install(key: string, entry: Entry, isObserved = false): void {
    const { paths, bytes, retention } = entry;
    const isUnchanged = this.#entries.get(key)?.paths === paths;
    this.#remove(key, isUnchanged);
    if (retention === 'projection') this.#projectionBytes += bytes;
    else if (retention === 'index') this.#indexBytes += bytes;
    this.#entries.set(key, entry);
    this.#bytes += bytes;
    if (!isUnchanged) {
      for (const file of paths) {
        const records = this.#byPath.get(file) ?? new Set();
        records.add(key);
        this.#byPath.set(file, records);
        if (!isObserved) this.#observe?.(file);
      }
    }
    this.#evictToBudget(key);
  }
  // A preparation and its dependent projections share one working set.
  // The last await is in prepare. Publish the graph and all its replacement
  // rows on the same turn, or leave the previous subscriptions intact.
  async runBatch(
    prepare: () => Promise<(() => void) | undefined>,
    owner: 'prewarm' | 'source:delta' = 'prewarm',
  ): Promise<boolean> {
    let isCommitted = false;
    await this.run(async () => {
      const request = scopes.getStore()!;
      request.staged = new Map();
      const publish = await prepare();
      if (!publish) {
        request.discarded = true;
        return;
      }
      request.publish = () => {
        publish();
        isCommitted = true;
      };
    }, owner);
    return isCommitted;
  }
  run<T>(operation: () => T, owner?: Owner): T {
    const enclosing = scopes.getStore();
    if (enclosing?.cache === this && enclosing.staged && !enclosing.closed)
      return operation();
    const work = owner && { owner, keys: new Map<string, symbol>() };
    if (work) this.#active.set(work.owner, work);
    const borrowed = new Map<Entry, string>();
    const request: Request = {
      cache: this,
      revision: this.#generation,
      borrowed,
      work,
      closed: false,
    };
    const release = (hasSucceeded: boolean) => {
      if (request.closed) return;
      let isCommitted = false;
      const { schedules } = request;
      try {
        if (hasSucceeded && !request.discarded && this.#current(request)) {
          if (schedules) {
            scopes.run(request, () => {
              for (const publish of schedules.values()) publish();
            });
          }
          if (this.#current(request)) {
            request.publish?.();
            if (request.staged)
              for (const [key, entry] of request.staged)
                this.#install(key, entry, true);
            isCommitted = true;
          }
        }
      } finally {
        schedules?.clear();
        request.publish = undefined;
        request.staged?.clear();
        if (work) {
          if (!isCommitted && request.staged) work.keys.clear();
          this.#finish(work, isCommitted);
        }
        request.closed = true;
        let hasReleasedBorrows = false;
        for (const [entry, key] of borrowed) {
          entry.borrowers--;
          if (entry.borrowers) continue;
          hasReleasedBorrows = true;
          if (this.#entries.get(key) !== entry) this.#bytes -= entry.bytes;
        }
        borrowed.clear();
        if (hasReleasedBorrows) this.#evictToBudget();
      }
    };
    try {
      const result = scopes.run(request, operation);
      if (result instanceof Promise)
        return withBorrowedRows(result, release) as T;
      release(true);
      return result;
    } catch (error) {
      release(false);
      throw error;
    }
  }
  // Request-local spools spill to disk independently of resident data.
  // An outstanding borrower still owns its bytes after a generation change.
  reserveTemporaryBytes(bytes: number): (() => void) | undefined {
    const available = Math.min(
      4 * 1024 * 1024 - this.#temporaryBytes,
      availableEvidenceMemoryBytes(),
    );
    if (bytes > available) return undefined;
    const reservation = reserveEvidenceBytes('buffer', bytes);
    this.#temporaryBytes += bytes;
    return () => {
      this.#temporaryBytes -= bytes;
      reservation.release();
    };
  }
  reserveStaging(bytes: number): (() => void) | undefined {
    if (!this.#current(scopes.getStore())) return undefined;
    this.#stagedBytes += bytes;
    this.#peakStagedBytes = Math.max(this.#peakStagedBytes, this.#stagedBytes);
    let isReleased = false;
    return () => {
      if (isReleased) return;
      isReleased = true;
      this.#stagedBytes -= bytes;
    };
  }

  reuse(key: string): boolean {
    const entry = this.#entry(key);
    if (!entry) return false;
    if (this.#entries.get(key) === entry) this.#touch(key, entry);
    const request = scopes.getStore();
    if (this.#current(request)) request.work?.keys.set(key, entry.id);
    return true;
  }
  get<T>(key: string): T | undefined {
    const entry = this.#entry(key);
    if (!entry) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    entry.invalidated = false;
    entry.invalidatedAtCommit = undefined;
    if (this.#entries.get(key) === entry) this.#touch(key, entry);
    const request = scopes.getStore();
    if (this.#current(request)) request.work?.keys.set(key, entry.id);
    return entry.value as T;
  }
  // Shared immutable rows stay charged even when a concurrent invalidation
  // unlinks the entry before the consuming request has disposed its pager.
  borrow<T>(key: string, isEligible?: (value: T) => boolean): T | undefined {
    const request = scopes.getStore();
    if (request?.cache !== this || request.closed) return undefined;
    const value = this.get<T>(key);
    if (value === undefined || (isEligible && !isEligible(value)))
      return undefined;
    if (request.staged?.has(key)) return value;
    const entry = this.#entries.get(key);
    if (entry && !request.borrowed.has(entry)) {
      request.borrowed.set(entry, key);
      entry.borrowers++;
    }
    return value;
  }

  // A change can arrive during a pass. Only a successful current generation
  // can replace this index. Never drain the shared set while reading it.
  pendingProjects(key: string): ReadonlySet<string> {
    return new Set(this.#entries.get(key)?.schedule?.pending);
  }

  retainSchedule(
    key: string,
    value: unknown,
    estimate: number,
    projects: ReadonlyMap<string, ReadonlySet<string>>,
  ): void {
    const request = scopes.getStore();
    if (!this.#current(request)) return;
    // Keep the previous index subscribed until the whole pass succeeds.
    // A later validation can still fail after project collection completes.
    (request.schedules ??= new Map()).set(key, () => {
      const previous = this.#entries.get(key);
      const files =
        previous?.schedule?.projects === projects
          ? previous.paths
          : projects.keys();
      this.retain(key, value, estimate, files, 'index');
      const entry = this.#entry(key);
      if (entry && entry !== previous)
        entry.schedule = { projects, pending: new Set() };
    });
  }

  retain(
    key: string,
    value: unknown,
    estimate: number,
    files: Iterable<string>,
    retention: Retention = 'ordinary',
  ): void {
    const request = scopes.getStore();
    if (!this.#current(request)) return;
    const existing = this.#entries.get(key)?.paths;
    const paths = existing === files ? existing : new Set(files);
    const bytes = residentEntryBytes(key, estimate, paths.size);
    const entry: Entry = {
      id: Symbol(),
      value,
      bytes,
      paths,
      borrowers: 0,
      retention,
      invalidated: false,
    };
    request.work?.keys.set(key, entry.id);
    if (request.staged) {
      request.staged.set(key, entry);
      if (paths !== existing && this.#observe)
        for (const file of paths) this.#observe(file);
      return;
    }
    this.#install(key, entry);
  }
  tracks(file: string): boolean {
    return this.#byPath.has(file);
  }
  invalidate(file: string, isObserved = false): void {
    const keys = this.#byPath.get(file);
    // A governed input may outlive its resident row or have no row yet.
    if (keys || isObserved) this.#generation++;
    if (!keys) return;
    this.#invalidations += keys.size;
    // Keep immutable historical data for comparison. Its reader must still
    // verify the current physical digest and validate the observed inputs.
    for (const key of keys) {
      const entry = this.#entries.get(key);
      if (entry?.schedule) {
        const projects = entry.schedule.projects.get(file) ?? [];
        for (const project of projects) entry.schedule.pending.add(project);
      } else if (entry?.retention === 'history') {
        entry.invalidated = true;
        entry.invalidatedAtCommit ??= this.#commitSeq;
      } else this.#remove(key);
    }
  }
  get generation(): number {
    return this.#generation;
  }
  get retainedBytes(): number {
    return this.#bytes;
  }
  drop(key: string): void {
    this.#remove(key);
  }
  clear(): void {
    this.#workingSets.clear();
    this.#active.clear();
    for (const key of this.#entries.keys()) this.#remove(key);
    this.#generation++;
  }
  status(): Record<string, number> {
    let historyBytes = 0;
    let invalidatedBytes = 0;
    for (const entry of this.#entries.values()) {
      if (entry.retention === 'history') historyBytes += entry.bytes;
      if (entry.invalidated) invalidatedBytes += entry.bytes;
    }
    return {
      bytes: this.#bytes,
      indexBytes: this.#indexBytes,
      projectionBytes: this.#projectionBytes,
      historyBytes,
      invalidatedBytes,
      temporaryBytes: this.#temporaryBytes,
      stagedBytes: this.#stagedBytes,
      peakStagedBytes: this.#peakStagedBytes,
      evictions: this.#evictions,
      entries: this.#entries.size,
      hits: this.#hits,
      misses: this.#misses,
      invalidations: this.#invalidations,
      generation: this.#generation,
    };
  }
}
