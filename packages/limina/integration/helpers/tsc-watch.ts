import { formatLiminaResult } from './assertions';
import type { PreparedFixture } from './fixture';
import { runLimina } from './run-limina';

export async function withTscWatch(
  fixture: PreparedFixture,
  buildArguments: readonly string[],
  exercise: (
    waitForCycle: (expected: RegExp) => Promise<string>,
  ) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  let output = '';
  let changed = Promise.withResolvers<void>();
  const command = runLimina({
    args: [
      '--config',
      fixture.configPath,
      ...buildArguments,
      '--preset',
      'tsc',
      '--watch',
    ],
    cwd: fixture.cwd,
    fixtureName: fixture.fixtureName,
    signal: controller.signal,
    onOutput(chunk) {
      output += chunk;
      changed.resolve();
    },
  });

  async function waitForCycle(expected: RegExp): Promise<string> {
    for (;;) {
      const end = /Found \d+ errors?\. Watching for file changes\./u.exec(
        output,
      );
      if (end) {
        const offset = end.index + end[0].length;
        const cycle = output.slice(0, offset);
        output = output.slice(offset);
        if (expected.test(cycle)) return cycle;
        continue;
      }
      changed = Promise.withResolvers<void>();
      const exited = await Promise.race([command, changed.promise]);
      if (exited) throw new Error(formatLiminaResult(exited));
    }
  }

  try {
    await exercise(waitForCycle);
  } finally {
    controller.abort();
    await command;
  }
}
