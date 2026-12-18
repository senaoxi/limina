const ledgers = new WeakMap<object, Record<string, unknown>>();

export function bindAnalysisLedger(
  table: object,
  rows: Record<string, unknown>,
): void {
  ledgers.set(table, rows);
}

// An immutable row can belong to more than one live pager. Keep identity
// with its request-owned table, never on the shared row.
const origins = new WeakMap<object, WeakMap<object, string>>();
const readers = new WeakMap<object, (id: string) => unknown>();

export function registerAnalysisRecordReader<T>(
  table: Record<string, T>,
  read: (id: string) => T | undefined,
): void {
  readers.set(table, read);
}

export function markRestoredAnalysisRow(
  table: object,
  id: string,
  value: object,
): void {
  let rows = origins.get(table);
  if (!rows) {
    rows = new WeakMap();
    origins.set(table, rows);
  }
  rows.set(value, id);
}

export function isPagedAnalysisTable(table: object): boolean {
  return readers.has(table);
}

export function isAnalysisRecord<T>(
  table: Record<string, T> | undefined,
  id: string,
  value: T,
): boolean {
  if (table === undefined || value === undefined) return false;
  const ledger = ledgers.get(table);
  if (ledger && Object.hasOwn(ledger, id)) return ledger[id] === value;
  if (value !== null && typeof value === 'object') {
    if (origins.get(table)?.get(value) === id) return true;
  }
  return Object.getOwnPropertyDescriptor(table, id)?.value === value;
}

export function readAnalysisRecord<T>(
  table: Record<string, T> | undefined,
  id: string,
): T | undefined {
  if (table === undefined) return undefined;
  const read = readers.get(table);
  return read === undefined ? table[id] : (read(id) as T | undefined);
}
