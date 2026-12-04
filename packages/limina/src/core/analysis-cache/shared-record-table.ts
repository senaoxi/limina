import {
  packRecordRoots,
  type RecordEntry,
  type RecordReference,
  type RecordTable,
} from './record-table';

function visitScope(
  root: RecordReference,
  scope: number,
  entries: RecordEntry[],
  owners: Int32Array,
): void {
  const pending = [root];
  while (pending.length > 0) {
    const id = pending.pop();
    if (typeof id !== 'number') continue;
    const owner = owners[id];
    if (owner === scope || owner === -1) continue;
    owners[id] = owner === -2 ? scope : -1;
    const entry = entries[id];
    if (Array.isArray(entry)) {
      for (const child of entry) {
        if (typeof child === 'number') pending.push(child);
      }
    }
  }
}

function recordOwners(
  entries: RecordEntry[],
  roots: RecordReference[],
): Int32Array {
  const owners = new Int32Array(entries.length).fill(-2);
  for (const [scope, root] of roots.entries())
    visitScope(root, scope, entries, owners);
  return owners;
}

interface Partition {
  owners: Int32Array;
  ids: Int32Array;
  common: RecordEntry[];
  locals: RecordEntry[][];
}
function partition(
  entries: RecordEntry[],
  roots: RecordReference[],
): Partition {
  const owners = recordOwners(entries, roots);
  const ids = new Int32Array(entries.length).fill(-1);
  const common: RecordEntry[] = [];
  const locals: RecordEntry[][] = roots.map(() => []);
  for (const [id, entry] of entries.entries()) {
    if (owners[id] === -2) continue;
    const target = owners[id] === -1 ? common : locals[owners[id]!]!;
    ids[id] = target.length;
    target.push(entry);
  }
  return { owners, ids, common, locals };
}
function remap(
  reference: RecordReference,
  scope: number,
  index: Partition,
): RecordReference {
  if (typeof reference !== 'number') return reference;
  const id = index.ids[reference]!;
  return scope !== -1 && index.owners[reference] === -1 ? -id - 1 : id;
}
function mapEntries(
  entries: RecordEntry[],
  scope: number,
  index: Partition,
): RecordEntry[] {
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    for (let position = 0; position < entry.length; position++) {
      const reference = entry[position];
      if (typeof reference === 'number')
        entry[position] = remap(reference, scope, index);
    }
  }
  return entries;
}

/**
Cross-scope facts share one immutable pool. A shared node's entire closure is
shared; local blocks can only refer backward or into this qualified pool.
Projection blocks use a separate table and never enlarge the fact read closure.
*/
export function packSharedRecordTables(values: Iterable<unknown>): {
  shared: RecordTable;
  tables: RecordTable[];
} {
  const { entries, roots } = packRecordRoots(values);
  const index = partition(entries, roots);
  const common = mapEntries(index.common, -1, index);
  const all: RecordReference[] = common.map((_entry, id) => id);
  return {
    shared: {
      version: 4,
      entries: [...common, all],
      root: common.length,
    },
    tables: index.locals.map((entries, scope) => ({
      version: 4,
      entries: mapEntries(entries, scope, index),
      root: remap(roots[scope]!, scope, index),
    })),
  };
}

/** Local block IDs are assigned independently. Published shared IDs only grow,
 * so captured blocks remain valid as later scopes discover new common nodes. */
export class PublicationRecordPool {
  readonly #ids = new Map<string, number>();
  readonly #entries: RecordEntry[] = [];
  #bytes = 0;

  #pooled(value: RecordEntry, shared: Int32Array, budget: number): number {
    let entry = value;
    if (Array.isArray(entry)) {
      if (entry.some((item) => typeof item === 'number' && shared[item] === 0))
        return 0;
      entry = entry.map((item) =>
        typeof item === 'number' ? -shared[item]! - 1 : item,
      );
    }
    const key = JSON.stringify(entry);
    const prior = this.#ids.get(key);
    if (prior !== undefined) return prior;
    if (this.#bytes >= budget) return 0;
    const bytes = Buffer.byteLength(key);
    if (this.#bytes + bytes > budget) return 0;
    this.#entries.push(entry);
    const id = -this.#entries.length;
    this.#ids.set(key, id);
    this.#bytes += bytes;
    return id;
  }

  pack(values: Iterable<unknown>, budget: number): RecordTable[] {
    const { entries, roots } = packRecordRoots(values);
    const owners = recordOwners(entries, roots);
    const shared = new Int32Array(entries.length);
    for (const [id, entry] of entries.entries()) {
      shared[id] = this.#pooled(entry, shared, owners[id] === -1 ? budget : 0);
    }
    return roots.map((root, scope) => {
      const local: RecordEntry[] = [];
      const references = new Int32Array(shared);
      for (const [id, entry] of entries.entries()) {
        if (shared[id] !== 0 || (owners[id] !== scope && owners[id] !== -1))
          continue;
        references[id] = local.length;
        local.push(localReferences(entry, references, owners[id] === scope));
      }
      return {
        version: 4,
        entries: local,
        root: typeof root === 'number' ? references[root]! : root,
      };
    });
  }

  finish(): RecordTable {
    this.#ids.clear();
    const root = this.#entries.length;
    this.#entries.push(Array.from({ length: root }, (_, index) => index));
    return { version: 4, entries: this.#entries, root };
  }
}

// The writer allocated every fields array. Only multi-owner entries need
// their original child IDs for a later root.
function localReferences(
  entry: RecordEntry,
  references: Int32Array,
  isExclusive: boolean,
): RecordEntry {
  if (!Array.isArray(entry)) return entry;
  const fields = isExclusive ? entry : [...entry];
  for (const [index, value] of fields.entries())
    if (typeof value === 'number') fields[index] = references[value]!;
  return fields;
}
