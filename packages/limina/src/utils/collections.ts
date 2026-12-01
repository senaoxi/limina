export function uniqueValues<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

export function appendRecords<T>(target: T[], source: readonly T[]): void {
  const length = source.length;
  for (let index = 0; index < length; index++) target.push(source[index]!);
}

export function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function incrementCount(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export function countDefinedBy<T>(
  values: Iterable<T>,
  getKey: (value: T) => string | null | undefined,
): Map<string, number> {
  const counts = new Map<string, number>();

  for (const value of values) {
    const key = getKey(value);

    if (!key) {
      continue;
    }

    incrementCount(counts, key);
  }

  return counts;
}

export function uniqueCodeUnitSortedStrings(
  values: Iterable<string>,
): string[] {
  return uniqueValues(values).sort(compareCodeUnits);
}

export function uniqueSortedStrings(values: Iterable<string>): string[] {
  return uniqueValues(values).sort((left, right) => left.localeCompare(right));
}

export function uniqueTrimmedNonEmptySortedStrings(
  values: Iterable<string | null | undefined>,
): string[] {
  return uniqueSortedStrings(
    [...values]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
  );
}
