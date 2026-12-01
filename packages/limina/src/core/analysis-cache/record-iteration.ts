type Scan<T> = () => Iterable<readonly [string, T]>;

const scans = new WeakMap<object, Scan<unknown>>();

// Bulk validation consumes a row before asking a paged table for the next.
export function registerAnalysisRecordScan<T>(
  table: Record<string, T>,
  scan: Scan<T>,
): void {
  scans.set(table, scan);
}

export function* analysisRecordEntries<T>(
  table: Record<string, T>,
): IterableIterator<readonly [string, T]> {
  const scan = scans.get(table) as Scan<T> | undefined;
  if (scan !== undefined) {
    yield* scan();
    return;
  }
  for (const id in table) {
    if (Object.hasOwn(table, id)) yield [id, table[id]!];
  }
}

export function* effectiveAnalysisRecords<T>(
  current: Record<string, T>,
  previous?: Record<string, T>,
): IterableIterator<readonly [string, T]> {
  if (previous !== undefined)
    for (const entry of analysisRecordEntries(previous))
      if (!Object.hasOwn(current, entry[0])) yield entry;
  yield* analysisRecordEntries(current);
}
