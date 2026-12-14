import { AsyncLocalStorage } from 'node:async_hooks';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from './evidence-budget';

// Only detached, immutable data belongs here. The caller must always supply
// the version obtained by observing the current input, even after a quiet watch.
interface Entry {
  value: unknown;
  bytes: number;
  paths: Set<string>;
  borrowers: number;
  isContentAddressed: boolean;
}
const scopes = new AsyncLocalStorage<{
  cache: ResidentAnalysis;
  revision: number;
  borrowed: Map<Entry, string>;
  closed: boolean;
}>();
export function residentAnalysis(): ResidentAnalysis | undefined {
  return scopes.getStore()?.cache;
}

async function withBorrowedRows<T>(
  result: Promise<T>,
  release: () => void,
): Promise<T> {
  try {
    return await result;
  } finally {
    release();
  }
}

export class ResidentAnalysis {
  readonly #entries = new Map<string, Entry>();
  readonly #byPath = new Map<string, Set<string>>();
  readonly #budget = 128 * 1024 * 1024;
  readonly #observe: (file: string) => void;
  #generation = 0;
  #bytes = 0;
  #temporaryBytes = 0;
  #stagedBytes = 0;
  #peakStagedBytes = 0;
  #evictions = 0;
  #hits = 0;
  #misses = 0;
  #invalidations = 0;
  constructor(observe: (file: string) => void) {
    this.#observe = observe;
  }
  #remove(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    if (!entry.borrowers) this.#bytes -= entry.bytes;
    for (const file of entry.paths) {
      const records = this.#byPath.get(file)!;
      records.delete(key);
      if (records.size === 0) this.#byPath.delete(file);
    }
  }
  // A new publication needs room before it can be retained. Plan the
  // entire eviction first: unlinking borrowed rows cannot refund their bytes.
  #makeRoom(bytes: number): boolean {
    const capacity = this.#budget - this.#temporaryBytes - this.#stagedBytes;
    if (bytes > capacity) return false;
    let needed = this.#bytes + bytes - capacity;
    if (needed <= 0) return true;
    const victims: string[] = [];
    for (const [key, entry] of this.#entries) {
      if (entry.borrowers) continue;
      victims.push(key);
      needed -= entry.bytes;
      if (needed <= 0) break;
    }
    if (needed > 0) return false;
    for (const key of victims) this.#remove(key);
    this.#evictions += victims.length;
    return true;
  }
  run<T>(operation: () => T): T {
    const borrowed = new Map<Entry, string>();
    const request = {
      cache: this,
      revision: this.#generation,
      borrowed,
      closed: false,
    };
    const release = () => {
      request.closed = true;
      for (const [entry, key] of borrowed) {
        entry.borrowers--;
        if (!entry.borrowers && this.#entries.get(key) !== entry)
          this.#bytes -= entry.bytes;
      }
      borrowed.clear();
    };
    try {
      const result = scopes.run(request, operation);
      if (result instanceof Promise)
        return withBorrowedRows(result, release) as T;
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }
  // Lend unused capacity to the active spool without retaining its contents.
  // An outstanding borrower still owns its bytes after a generation change.
  reserveTemporaryBytes(bytes: number): (() => void) | undefined {
    const available = Math.min(
      4 * 1024 * 1024 - this.#temporaryBytes,
      this.#budget - this.#bytes - this.#temporaryBytes - this.#stagedBytes,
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
    const request = scopes.getStore();
    if (
      request?.cache !== this ||
      request.closed ||
      request.revision !== this.#generation ||
      !this.#makeRoom(bytes)
    )
      return undefined;
    this.#stagedBytes += bytes;
    this.#peakStagedBytes = Math.max(this.#peakStagedBytes, this.#stagedBytes);
    let isReleased = false;
    return () => {
      if (isReleased) return;
      isReleased = true;
      this.#stagedBytes -= bytes;
    };
  }

  get<T>(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value as T;
  }
  // Shared immutable rows stay charged even when a concurrent invalidation
  // unlinks the entry before the consuming request has disposed its pager.
  borrow<T>(key: string): T | undefined {
    const request = scopes.getStore();
    if (request?.cache !== this || request.closed) return undefined;
    const value = this.get<T>(key);
    const entry = this.#entries.get(key);
    if (entry && !request.borrowed.has(entry)) {
      request.borrowed.set(entry, key);
      entry.borrowers++;
    }
    return value;
  }

  retain(
    key: string,
    value: unknown,
    estimate: number,
    files: Iterable<string>,
    isContentAddressed = false,
  ): void {
    const request = scopes.getStore();
    if (
      request?.cache !== this ||
      request.closed ||
      request.revision !== this.#generation ||
      estimate > this.#budget
    )
      return;
    this.#remove(key);
    const paths = new Set(files);
    const bytes = estimate + paths.size * 160 + key.length * 2 + 128;
    if (!this.#makeRoom(bytes)) return;
    this.#entries.set(key, {
      value,
      bytes,
      paths,
      borrowers: 0,
      isContentAddressed,
    });
    this.#bytes += bytes;
    for (const file of paths) {
      const records = this.#byPath.get(file) ?? new Set();
      records.add(key);
      this.#byPath.set(file, records);
      this.#observe(file);
    }
  }
  invalidate(file: string): void {
    const keys = this.#byPath.get(file);
    if (!keys) return;
    this.#generation++;
    this.#invalidations += keys.size;
    // Keep immutable historical data for comparison. Its reader must still
    // verify the current physical digest and validate the observed inputs.
    for (const key of keys)
      if (!this.#entries.get(key)?.isContentAddressed) this.#remove(key);
  }
  clear(): void {
    for (const key of this.#entries.keys()) this.#remove(key);
    this.#generation++;
  }
  status(): Record<string, number> {
    return {
      bytes: this.#bytes,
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
