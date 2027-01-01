export const MIGRATION_IO_CONCURRENCY: number = 16;

export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: R[] = [];
  let nextIndex = 0;
  let hasFailure = false;
  let firstFailureIndex = Infinity;
  let firstFailureError: unknown;

  function recordFailure(index: number, error: unknown): void {
    if (hasFailure && index >= firstFailureIndex) return;
    hasFailure = true;
    firstFailureIndex = index;
    firstFailureError = error;
  }

  async function worker(): Promise<void> {
    while (!hasFailure) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await mapper(items[index]!, index);
      } catch (error) {
        recordFailure(index, error);
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, worker));
  if (hasFailure) throw firstFailureError;
  return results;
}

export async function runAllSettledInOrder(
  operations: readonly (() => Promise<void>)[],
): Promise<void> {
  const outcomes = await Promise.allSettled(
    operations.map((operation) => operation()),
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}
