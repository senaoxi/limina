import { reserveEvidenceBytes } from '#utils/evidence-budget';
import {
  currentEvidenceSpool,
  retainEvidenceReservation,
} from './evidence-scope';

type Scope = string | null;
const hex = /^[0-9a-f]{64}$/;
const bytes = 32;
const maxCollisions = 256;

const indexes = new WeakMap<object, StoredHashIndex>();

export function storedHashIndex(table: object): StoredHashIndex | undefined {
  return indexes.get(table);
}

export class StoredHashIndex {
  static capture(
    table: object,
    addresses: Map<string, Scope>,
  ): StoredHashIndex | undefined {
    const size = addresses.size;
    if (
      currentEvidenceSpool() === undefined ||
      size < 256 ||
      !addresses.keys().every((id) => hex.test(id))
    )
      return undefined;
    const capacity = 2 ** Math.ceil(Math.log2(2 * size));
    const credit = reserveEvidenceBytes('buffer', bytes * size + 4 * capacity);
    try {
      const index = new StoredHashIndex(size, capacity);
      let position = 0;
      for (const [id, scope] of addresses)
        if (!index.#append(id, scope, position++)) {
          credit.release();
          return undefined;
        }
      retainEvidenceReservation(credit);
      indexes.set(table, index);
      return index;
    } catch (error) {
      credit.release();
      throw error;
    }
  }

  readonly #digests: Buffer;
  readonly #positions: Uint32Array;
  readonly #scopes: Scope[];
  readonly size: number;

  private constructor(size: number, capacity: number) {
    this.size = size;
    this.#scopes = Array.from({ length: size }, () => null);
    this.#digests = Buffer.allocUnsafeSlow(size * bytes);
    this.#positions = new Uint32Array(capacity);
  }

  #bucket(id: string): number {
    return Number.parseInt(id.slice(0, 8), 16) & (this.#positions.length - 1);
  }
  #append(id: string, scope: Scope, position: number): boolean {
    let bucket = this.#bucket(id);
    for (let tries = 0; this.#positions[bucket] !== 0; tries++) {
      if (tries === maxCollisions) return false;
      bucket = (bucket + 1) & (this.#positions.length - 1);
    }
    this.#digests.write(id, bytes * position, bytes, 'hex');
    this.#positions[bucket] = position + 1;
    this.#scopes[position] = scope;
    return true;
  }

  key(position: number): string {
    const offset = bytes * position;
    return this.#digests.toString('hex', offset, offset + bytes);
  }

  position(id: string): number | undefined {
    if (id.length !== 64) return undefined;
    let bucket = this.#bucket(id);
    for (let tries = 0; tries <= maxCollisions; tries++) {
      const position = this.#positions[bucket]! - 1;
      if (position < 0) return undefined;
      if (this.key(position) === id) return position;
      bucket = (bucket + 1) & (this.#positions.length - 1);
    }
    return undefined;
  }
  get(id: string): Scope | undefined {
    const ordinal = this.position(id);
    return ordinal === undefined ? undefined : this.#scopes[ordinal];
  }
  has(id: string): boolean {
    return this.position(id) !== undefined;
  }
  *keys(): IterableIterator<string> {
    for (let position = 0; position < this.size; position++)
      yield this.key(position);
  }
  *[Symbol.iterator](): IterableIterator<[string, Scope]> {
    for (const [position, scope] of this.#scopes.entries())
      yield [this.key(position), scope];
  }
}
