import { BrandTarget } from '#utils/brand-target';
import { isPlainRecord } from '#utils/values';

import type { DataNode } from './data-codec';

// Arrays contain references directly. Objects start with a tag followed by
// alternating property names and references; literal numbers are table entries.
export type RecordReference = number | boolean | null;
type RecordFields = (string | RecordReference)[];
export type RecordEntry = string | number | RecordFields;
export interface RecordTable {
  version: 4;
  entries: RecordEntry[];
  root: RecordReference;
}

class OwnedRecord extends BrandTarget {
  static has(value: object): boolean {
    return #kind in value;
  }

  static isTable(value: object): boolean {
    return #kind in value && (value as OwnedRecord).#kind === 'table';
  }

  static mark(value: object, kind: 'table' | 'decoded'): void {
    if (#kind in value) {
      (value as OwnedRecord).#kind = kind;
    } else {
      // eslint-disable-next-line no-new -- BrandTarget initializes the private slot directly on value.
      new OwnedRecord(value, kind);
    }
  }

  #kind: 'table' | 'decoded';

  constructor(value: object, kind: 'table' | 'decoded') {
    super(value);
    this.#kind = kind;
  }
}

/**
Private, immutable decoder data; caller-owned frozen values never qualify.
*/
export function isDecodedRecord(value: unknown): value is object {
  return value !== null && typeof value === 'object' && OwnedRecord.has(value);
}
export function ownDecodedRecord<T extends object>(value: T): T {
  OwnedRecord.mark(value, 'decoded');
  Object.freeze(value);
  return value;
}

export function ownTableRecord<T extends object>(value: T): T {
  OwnedRecord.mark(value, 'table');
  Object.freeze(value);
  return value;
}

// A table entry and every child came from our finite JSON scalar and reference
// grammar. Other private decoded data can also contain Maps and Sets.
export function isRecordTableData(value: unknown): value is object {
  return (
    value !== null && typeof value === 'object' && OwnedRecord.isTable(value)
  );
}

class RecordTableWriter {
  readonly #ids = new Map<string | number, number | Map<string, number>>();
  readonly #decoded = new WeakMap<object, number>();
  readonly #active = new Set<object>();
  readonly #scalars = new Map<string | number, number>();
  #nextId = 0;
  readonly #store: (entry: RecordEntry) => void;
  readonly #packedEntries: readonly RecordEntry[] | undefined;

  constructor(
    store: (entry: RecordEntry) => void,
    packedEntries?: readonly RecordEntry[],
  ) {
    this.#store = store;
    this.#packedEntries = packedEntries;
  }

  #object(value: object): number {
    const prior = this.#decoded.get(value);
    if (prior !== undefined) return prior;
    if (this.#active.has(value)) throw new Error('Cyclic cache record.');
    this.#active.add(value);
    const entry = this.#entry(value);
    this.#active.delete(value);
    const id = this.#intern(entry);
    if (isDecodedRecord(value)) this.#decoded.set(value, id);
    // Snapshot copies contain independent mutable objects. Content interning
    // already owns deduplication; retaining every input object's identity here
    // adds an unbounded second index over the much larger expanded snapshot.
    return id;
  }
  #append(entry: RecordEntry): number {
    const id = this.#nextId++;
    this.#store(entry);
    return id;
  }
  #intern(entry: RecordFields): number {
    const packed = this.#packedEntries;
    const key =
      packed === undefined ? JSON.stringify(entry) : recordHash(entry);
    const prior = this.#ids.get(key);
    if (prior === undefined) {
      const id = this.#append(entry);
      this.#ids.set(key, id);
      return id;
    }
    if (typeof prior === 'number') {
      if (packed === undefined || hasSameRecordFields(packed[prior], entry))
        return prior;
      const id = this.#append(entry);
      this.#ids.set(
        key,
        new Map([
          [JSON.stringify(packed[prior]), prior],
          [JSON.stringify(entry), id],
        ]),
      );
      return id;
    }
    const text = JSON.stringify(entry);
    const matched = prior.get(text);
    if (matched !== undefined) return matched;
    const id = this.#append(entry);
    prior.set(text, id);
    return id;
  }
  #scalar(value: string | number): number {
    const previous = this.#scalars.get(value);
    if (previous !== undefined) return previous;
    const id = this.#append(value);
    this.#scalars.set(value, id);
    return id;
  }
  #entry(value: object): RecordFields {
    if (Array.isArray(value)) return value.map((item) => this.value(item));
    if (!isPlainRecord(value)) throw new Error('Non-JSON cache record.');
    // Keep property order: condition maps and raw references are ordered inputs.
    const properties = Object.entries(value);
    const fields: RecordFields = Array.from({
      length: 1 + 2 * properties.length,
    });
    fields[0] = 'object';
    let length = 1;
    for (const [key, item] of properties) {
      if (item === undefined) continue;
      fields[length++] = key;
      fields[length++] = this.value(item);
    }
    fields.length = length;
    return fields;
  }
  value(value: unknown): RecordReference {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') return this.#scalar(value);
    if (typeof value === 'number' && Number.isFinite(value))
      return this.#scalar(value);
    if (typeof value !== 'object') throw new Error('Non-JSON cache record.');
    return this.#object(value);
  }
}

export function recordHash(entry: RecordFields): number {
  const prime = 16_777_619;
  let hash = entry.length;
  for (const item of entry) {
    const field = item ?? null;
    if (typeof field === 'string') {
      hash = Math.imul(hash ^ field.length, prime);
      for (let index = 0; index < field.length; index++)
        hash = Math.imul(hash ^ field.codePointAt(index)!, prime);
    } else if (typeof field === 'number') {
      hash = Math.imul(hash ^ field, prime);
    } else {
      const token = field === null ? -1 : -2 - Number(field);
      hash = Math.imul(hash ^ token, prime);
    }
  }
  return hash;
}

export function hasSameRecordFields(
  prior: RecordEntry,
  current: RecordFields,
): boolean {
  return (
    Array.isArray(prior) &&
    prior.length === current.length &&
    prior
      .keys()
      .every((index) => (prior[index] ?? null) === (current[index] ?? null))
  );
}

export function packRecordRoots(values: Iterable<unknown>): {
  roots: RecordReference[];
  entries: RecordEntry[];
} {
  const entries: RecordEntry[] = [];
  const writer = new RecordTableWriter((entry) => {
    entries.push(entry);
  }, entries);
  const roots = Array.from(values, (value) => writer.value(value));
  return { roots, entries };
}

export function packRecordTable(value: unknown): RecordTable {
  const { roots, entries } = packRecordRoots([value]);
  return { version: 4, entries, root: roots[0]! };
}

function readReference(
  value: unknown,
  entries: readonly unknown[],
  shared: readonly unknown[],
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new Error('Invalid cache record reference.');
  const index = value < 0 ? -value - 1 : value;
  const table = value < 0 ? shared : entries;
  if (index >= table.length)
    throw new Error('Missing or cyclic cache record reference.');
  return table[index];
}
function readObject(
  fields: unknown[],
  entries: readonly unknown[],
  shared: readonly unknown[],
): object {
  const record: Record<string, unknown> = {};
  for (let index = 1; index < fields.length; index += 2) {
    const key = fields[index];
    if (typeof key !== 'string')
      throw new Error('Invalid cache record property.');
    if (Object.hasOwn(record, key))
      throw new Error('Duplicate cache record property.');
    const value = readReference(fields[index + 1], entries, shared);
    if (Object.hasOwn(Object.prototype, key)) {
      const descriptor = {
        __proto__: null,
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      };
      Object.defineProperty(record, key, descriptor);
    } else {
      record[key] = value;
    }
  }
  return record;
}
function readOwnedEntry(
  value: unknown,
  entries: readonly unknown[],
  shared: readonly unknown[],
): unknown {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!Array.isArray(value))
    throw new Error('Invalid cache record table entry.');
  const record =
    value[0] === 'object'
      ? readObject(value, entries, shared)
      : value.map((item) => readReference(item, entries, shared));
  return ownTableRecord(record);
}

/** Intern validated query payloads while a context is collecting. The wire
 * value retains its ordered tags, and only private immutable arrays are shared. */
export function createQueryDataPool(): (value: DataNode) => DataNode {
  const values: unknown[] = [];
  const packed: RecordEntry[] = [];
  const writer = new RecordTableWriter((entry) => {
    packed.push(entry);
    const value = readOwnedEntry(entry, values, []);
    values.push(value);
  }, packed);
  return (value) => readReference(writer.value(value), values, []) as DataNode;
}

export function unpackRecordTable(
  value: unknown,
  shared: readonly unknown[] = [],
): unknown {
  if (shared.length > 0 && !isRecordTableData(shared))
    throw new Error('Unowned shared cache records.');
  if (
    !isPlainRecord(value) ||
    value.version !== 4 ||
    !Array.isArray(value.entries)
  )
    throw new Error('Invalid cache record table.');
  const entries: unknown[] = [];
  // Backward references make cycles, missing facts and incomplete tables errors.
  for (const entry of value.entries)
    entries.push(readOwnedEntry(entry, entries, shared));
  return readReference(value.root, entries, shared);
}
