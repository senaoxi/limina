import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { retainEvidenceReservation } from './evidence-scope';
import type { StoredHashIndex } from './stored-key-index';

export class PriorRowBindings<T extends object> {
  readonly #slots = new Map<T, number>();
  readonly #values: T[] = [];
  readonly #positions: Uint32Array;
  readonly #order: Uint32Array;
  readonly #release: () => void;
  readonly #insertions = new Map<string, number>();
  readonly #replaced = new Map<number, string | null>();
  #length = 0;
  readonly index: StoredHashIndex;

  constructor(index: StoredHashIndex) {
    this.index = index;
    const credit = reserveEvidenceBytes('buffer', 8 * index.size);
    try {
      this.#positions = new Uint32Array(index.size);
      this.#order = new Uint32Array(index.size);
      this.#release = retainEvidenceReservation(credit).release;
    } catch (error) {
      credit.release();
      throw error;
    }
  }

  set(id: string, slot: T): boolean {
    const position = this.index.position(id);
    if (
      position === undefined ||
      this.#replaced.has(position) ||
      this.#insertions.has(id)
    )
      return false;
    let owner = this.#slots.get(slot);
    if (owner === undefined) {
      this.#values.push(slot);
      owner = this.#values.length;
      this.#slots.set(slot, owner);
    }
    if (this.#positions[position] === 0) this.#order[this.#length++] = position;
    this.#positions[position] = owner;
    return true;
  }

  get(id: string | symbol | number): T | undefined {
    if (typeof id === 'symbol') return undefined;
    const position = typeof id === 'number' ? id : this.index.position(id);
    return position === undefined
      ? undefined
      : this.#values[this.#positions[position]! - 1];
  }

  write(id: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(id)) return false;
    const position = this.index.position(id);
    if (position !== undefined && this.get(position) !== undefined) {
      this.#positions[position] = 0;
      this.#replaced.set(position, id);
    } else if (
      !this.#insertions.has(id) &&
      (position === undefined || this.#replaced.get(position) == null)
    )
      this.#insertions.set(id, this.#length);
    return true;
  }

  delete(id: string): void {
    if (this.#insertions.delete(id)) return;
    const position = this.index.position(id);
    if (position === undefined) return;
    if (this.get(position) === undefined && !this.#replaced.has(position))
      return;
    this.#positions[position] = 0;
    this.#replaced.set(position, null);
  }

  *order(): IterableIterator<string | number> {
    const entries = this.#insertions.entries();
    let next = entries.next();
    for (let offset = 0; offset <= this.#length; offset++) {
      while (!next.done && next.value[1] === offset) {
        yield next.value[0];
        next = entries.next();
      }
      if (offset === this.#length) break;
      const position = this.#order[offset]!;
      const key = this.#replaced.get(position);
      if (key !== null) yield key ?? position;
    }
  }

  keys(): string[] {
    return Array.from(this.order(), (key) =>
      typeof key === 'string' ? key : this.index.key(key),
    );
  }

  expand(table: Record<string, unknown>): void {
    for (const key of this.order()) {
      const id = typeof key === 'string' ? key : this.index.key(key);
      const value = typeof key === 'string' ? table[id] : this.get(key);
      if (typeof key === 'string') delete table[id];
      Object.defineProperty(table, id, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    this.#release();
  }
}
