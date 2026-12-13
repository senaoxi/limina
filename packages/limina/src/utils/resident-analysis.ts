import { AsyncLocalStorage } from 'node:async_hooks';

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
    if (bytes > this.#budget) return;
    while (this.#bytes + bytes > this.#budget)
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
      entries: this.#entries.size,
      hits: this.#hits,
      misses: this.#misses,
      invalidations: this.#invalidations,
      generation: this.#generation,
    };
  }
}
