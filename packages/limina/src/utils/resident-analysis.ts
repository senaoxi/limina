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
}
const scopes = new AsyncLocalStorage<{
  cache: ResidentAnalysis;
  revision: number;
}>();
export function residentAnalysis(): ResidentAnalysis | undefined {
  return scopes.getStore()?.cache;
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
    this.#bytes -= entry.bytes;
    for (const file of entry.paths) {
      const records = this.#byPath.get(file)!;
      records.delete(key);
      if (records.size === 0) this.#byPath.delete(file);
    }
  }
  run<T>(operation: () => T): T {
    return scopes.run({ cache: this, revision: this.#generation }, operation);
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
      request.revision !== this.#generation ||
      bytes >
        this.#budget - this.#temporaryBytes - this.#stagedBytes - this.#bytes
    )
      return undefined;
    this.#stagedBytes += bytes;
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
  retain(
    key: string,
    value: unknown,
    estimate: number,
    files: Iterable<string>,
  ): void {
    const request = scopes.getStore();
    if (
      request?.cache !== this ||
      request.revision !== this.#generation ||
      estimate > this.#budget
    )
      return;
    this.#remove(key);
    const paths = new Set(files);
    const bytes = estimate + paths.size * 160 + key.length * 2 + 128;
    const capacity = this.#budget - this.#temporaryBytes - this.#stagedBytes;
    if (bytes > capacity) return;
    while (this.#bytes + bytes > capacity)
      this.#remove(this.#entries.keys().next().value!);
    this.#entries.set(key, { value, bytes, paths });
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
    for (const key of keys) this.#remove(key);
  }
  clear(): void {
    this.#entries.clear();
    this.#byPath.clear();
    this.#bytes = 0;
    this.#generation++;
  }
  status(): Record<string, number> {
    return {
      bytes: this.#bytes,
      temporaryBytes: this.#temporaryBytes,
      stagedBytes: this.#stagedBytes,
      entries: this.#entries.size,
      hits: this.#hits,
      misses: this.#misses,
      invalidations: this.#invalidations,
      generation: this.#generation,
    };
  }
}
