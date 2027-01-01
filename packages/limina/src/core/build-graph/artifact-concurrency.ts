const maxConcurrentArtifactOperations = 16;

export async function runArtifactOperations<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  let hasFailed = false;
  let firstError: unknown;
  const runWorker = async () => {
    while (!hasFailed) {
      const current = index++;
      if (current >= items.length) return;
      try {
        await worker(items[current]!);
      } catch (error) {
        if (!hasFailed) {
          hasFailed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(
    Array.from(
      { length: Math.min(maxConcurrentArtifactOperations, items.length) },
      runWorker,
    ),
  );
  if (hasFailed) throw firstError;
}
