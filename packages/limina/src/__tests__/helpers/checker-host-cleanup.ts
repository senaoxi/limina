import { afterEach } from 'vitest';

// Await any unfinished owned groups after an assertion interrupts a request.
afterEach(async () => {
  const { disposeCheckerProcessHostForTesting } = await import(
    '../../typecheck/process-host'
  );
  await disposeCheckerProcessHostForTesting();
});
