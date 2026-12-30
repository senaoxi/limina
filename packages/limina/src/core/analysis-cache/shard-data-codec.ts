import { isPlainRecord } from '#utils/values';
import type { DataNode } from './data-codec';
import { ownTableRecord } from './record-table';

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/u;

function isSafeObjectKey(key: string): boolean {
  return (
    key !== '__proto__' &&
    key !== 'constructor' &&
    key !== 'prototype' &&
    !ARRAY_INDEX_RE.test(key)
  );
}

export interface ShardPathInterner {
  shouldInternPath(value: string): boolean;
  internPath(value: string): number;
}

export interface ShardPathResolver {
  resolvePath(id: unknown): string;
}

function isDataNodeTag(value: unknown): value is DataNode {
  return Array.isArray(value) && typeof value[0] === 'string';
}

function canUsePlainObject(entries: readonly [string, DataNode][]): boolean {
  const length = entries.length;
  if (length <= 8) {
    for (let index = 0; index < length; index += 1) {
      const key = entries[index]![0];
      if (!isSafeObjectKey(key)) return false;
      for (let prior = 0; prior < index; prior += 1) {
        if (entries[prior]![0] === key) return false;
      }
    }
    return true;
  }
  const seen = new Set<string>();
  for (const [key] of entries) {
    if (!isSafeObjectKey(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/**
 * Deduplicates and compacts `DataNode` DAGs (Vue query and module-resolution
 * payloads) into a shard-local table `dn[]` with backward integer references.
 *
 * Wire grammar (collision-free because every `DataNode` array uses a tag):
 * - `null | boolean | number | string` -> scalar `DataNode`
 * - `["u"]` -> `['undefined']`
 * - `["p", pathId]` -> `['string', resolvedPath]`
 * - `["r", nodeId]` -> shared compound `DataNode` from `dn[nodeId]`
 * - `["a", ...items]` -> `['array', items]`
 * - `["s", ...items]` -> `['set', items]`
 * - `["m", ...entries]` -> `['map', entries]`
 * - `["o", ...entries]` -> `['object', entries]` (for array-index / unsafe keys)
 * - `{ k: v, ... }` -> `['object', Object.entries(...)]`
 */
export class DataNodeTableWriter {
  readonly #paths: ShardPathInterner;
  readonly #byKey = new Map<string, number>();
  readonly #byRef = new WeakMap<object, number>();
  readonly entries: unknown[] = [];

  constructor(paths: ShardPathInterner) {
    this.#paths = paths;
  }

  #encodeCompound(node: DataNode): unknown {
    const cached = this.#byRef.get(node);
    if (cached !== undefined) return ['r', cached];
    const encoded = this.#buildCompound(node);
    if (Array.isArray(encoded) && encoded[0] === 'raw') return encoded;
    const key = JSON.stringify(encoded);
    let id = this.#byKey.get(key);
    if (id === undefined) {
      id = this.entries.length;
      this.entries.push(encoded);
      this.#byKey.set(key, id);
    }
    this.#byRef.set(node, id);
    return ['r', id];
  }

  #buildCompound(node: DataNode): unknown {
    const tag = node[0];
    if (node.length !== 2 || !Array.isArray(node[1])) return ['raw', node];
    if (tag === 'array' || tag === 'set') {
      const items = node[1];
      const result: unknown[] = [tag === 'array' ? 'a' : 's'];
      for (const item of items) {
        result.push(this.encode(item));
      }
      return result;
    }
    if (tag === 'map') {
      const mapEntries = node[1] as [unknown, unknown][];
      const result: unknown[] = ['m'];
      for (const entry of mapEntries) {
        result.push([entry[0], this.encode(entry[1])]);
      }
      return result;
    }
    const entries = node[1] as [string, DataNode][];
    let hasValidEntries = true;
    for (const entry of entries) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string'
      ) {
        hasValidEntries = false;
        break;
      }
    }
    if (hasValidEntries && canUsePlainObject(entries)) {
      const record: Record<string, unknown> = {};
      for (const [key, item] of entries) record[key] = this.encode(item);
      return record;
    }
    const result: unknown[] = ['o'];
    for (const entry of entries) {
      result.push(
        Array.isArray(entry) && entry.length === 2
          ? [entry[0], this.encode(entry[1])]
          : entry,
      );
    }
    return result;
  }

  encode(value: unknown): unknown {
    if (!isDataNodeTag(value)) return value;
    const tag = value[0];
    switch (tag) {
      case 'undefined': {
        return value.length === 1 ? ['u'] : ['raw', value];
      }
      case 'null': {
        return value.length === 1 ? null : ['raw', value];
      }
      case 'boolean':
      case 'number': {
        return value.length === 2 && typeof value[1] === tag
          ? value[1]
          : ['raw', value];
      }
      case 'string': {
        if (value.length !== 2 || typeof value[1] !== 'string')
          return ['raw', value];
        const text = value[1];
        return this.#paths.shouldInternPath(text)
          ? ['p', this.#paths.internPath(text)]
          : text;
      }
      case 'array':
      case 'set':
      case 'map':
      case 'object': {
        return this.#encodeCompound(value);
      }
      default: {
        return ['raw', value];
      }
    }
  }
}

const UNDEFINED_NODE = ownTableRecord(['undefined'] as const);
const NULL_NODE = ownTableRecord(['null'] as const);
const TRUE_NODE = ownTableRecord(['boolean', true] as const);
const FALSE_NODE = ownTableRecord(['boolean', false] as const);

const MAX_ENTRY_KEYS = 128;
const MAX_ENTRIES_PER_KEY = 128;
type ObjectEntry = readonly [string, unknown];

export class DataNodeTableReader {
  readonly #paths: ShardPathResolver;
  readonly #stringNodes = new Map<string, DataNode>();
  readonly #numberNodes = new Map<number, DataNode>();
  readonly #nodes: unknown[] = [];
  readonly #entries = new Map<string, Map<object, ObjectEntry>>();

  constructor(entries: unknown, paths: ShardPathResolver) {
    this.#paths = paths;
    if (entries === undefined) return;
    if (!Array.isArray(entries))
      throw new Error('Invalid compact data node table.');
    // Backward references guarantee acyclic DAG reconstruction in one pass.
    for (const entry of entries) this.#nodes.push(this.decode(entry));
  }

  #stringNode(text: string): DataNode {
    let node = this.#stringNodes.get(text);
    if (node === undefined) {
      node = ownTableRecord(['string', text] as DataNode);
      this.#stringNodes.set(text, node);
    }
    return node;
  }

  #numberNode(value: number): DataNode {
    let node = this.#numberNodes.get(value);
    if (node === undefined) {
      node = ownTableRecord(['number', value] as DataNode);
      this.#numberNodes.set(value, node);
    }
    return node;
  }

  #objectEntry(key: string, node: unknown): ObjectEntry {
    if (!Array.isArray(node)) return ownTableRecord([key, node] as const);
    const entries = this.#entries.get(key);
    const prior = entries?.get(node);
    if (prior !== undefined) return prior;

    const entry = ownTableRecord([key, node] as const);
    if (entries !== undefined) {
      if (entries.size < MAX_ENTRIES_PER_KEY) entries.set(node, entry);
    } else if (this.#entries.size < MAX_ENTRY_KEYS) {
      this.#entries.set(key, new Map([[node, entry]]));
    }
    return entry;
  }

  #decodeArray(value: unknown[]): unknown {
    const tag = value[0];
    switch (tag) {
      case 'u': {
        if (value.length !== 1) throw new Error('Invalid undefined data tag.');
        return UNDEFINED_NODE;
      }
      case 'p': {
        if (value.length !== 2) throw new Error('Invalid path data tag.');
        return this.#stringNode(this.#paths.resolvePath(value[1]));
      }
      case 'r': {
        if (value.length !== 2) throw new Error('Invalid node data reference.');
        const id = value[1];
        if (
          typeof id !== 'number' ||
          !Number.isSafeInteger(id) ||
          id < 0 ||
          id >= this.#nodes.length
        )
          throw new Error('Missing compact data node reference.');
        return this.#nodes[id];
      }
      case 'a':
      case 's': {
        const items: unknown[] = Array.from({ length: value.length - 1 });
        for (let index = 1; index < value.length; index += 1)
          items[index - 1] = this.decode(value[index]);
        return ownTableRecord([
          tag === 'a' ? 'array' : 'set',
          ownTableRecord(items),
        ]);
      }
      case 'm':
      case 'o': {
        const entries: unknown[] = Array.from({ length: value.length - 1 });
        for (let index = 1; index < value.length; index += 1) {
          const entry = value[index];
          if (!Array.isArray(entry) || entry.length !== 2)
            throw new Error('Invalid compact data entry.');
          entries[index - 1] = ownTableRecord([
            entry[0],
            this.decode(entry[1]),
          ]);
        }
        return ownTableRecord([
          tag === 'm' ? 'map' : 'object',
          ownTableRecord(entries),
        ]);
      }
      case 'raw': {
        if (value.length !== 2) throw new Error('Invalid raw data tag.');
        return freezeRawTree(value[1]);
      }
      default: {
        throw new Error('Invalid compact data tag.');
      }
    }
  }

  decode(value: unknown): unknown {
    if (value === null) return NULL_NODE;
    if (typeof value === 'boolean') return value ? TRUE_NODE : FALSE_NODE;
    if (typeof value === 'number') return this.#numberNode(value);
    if (typeof value === 'string') return this.#stringNode(value);
    if (Array.isArray(value)) return this.#decodeArray(value);
    if (isPlainRecord(value)) {
      const entries: unknown[] = [];
      for (const key in value) {
        if (Object.hasOwn(value, key)) {
          entries.push(this.#objectEntry(key, this.decode(value[key])));
        }
      }
      return ownTableRecord(['object', ownTableRecord(entries)]);
    }
    throw new Error('Invalid compact data node.');
  }
}

function freezeRawTree(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value))
    return ownTableRecord(value.map((item) => freezeRawTree(item)));
  if (isPlainRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      Object.defineProperty(copy, key, {
        value: freezeRawTree(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    return ownTableRecord(copy);
  }
  return value;
}
