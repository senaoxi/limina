import { appendFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';

import { formatLiminaResult, isExists, readJson } from './assertions';
import type { PreparedFixture } from './fixture';
import { runLimina } from './run-limina';

const pauseOnEmit = `const fs = require('node:fs');
const open = fs.openSync;
fs.openSync = (file, flags, ...args) => {
  if (flags === 'w' && String(file).endsWith(process.env.TEST_PAUSE_EMIT === 'watch' ? 'index.d.ts' : 'index.js')) {
    fs.openSync = open;
    fs.writeFileSync('paused.tmp', JSON.stringify({
      cli: Number(process.env.TEST_CLI_PID), tsc: process.pid,
    }));
    fs.renameSync('paused.tmp', 'paused.json');
    const gate = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync('resume')) {
      process.kill(Number(process.env.TEST_RUNNER_PID), 0);
      Atomics.wait(gate, 0, 0, 20);
    }
  }
  return open(file, flags, ...args);
};`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForExit(pid: number): Promise<void> {
  await expect.poll(() => isRunning(pid), { timeout: 10_000 }).toBe(false);
}

export async function withInterruptedEmit(
  fixture: PreparedFixture,
  buildArguments: readonly string[],
  mode: 'watch' | 'direct',
  exercise: () => Promise<void>,
): Promise<void> {
  await writeFile(fixture.path('repo/pause-on-emit.cjs'), pauseOnEmit);
  await appendFile(
    fixture.configPath,
    `\nimport childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.env.TEST_PAUSE_EMIT) {
  // Windows normally kills non-detached children with the CLI. Keep only
  // the paused compiler alive so this fixture exercises orphan recovery.
  if (process.platform === 'win32') {
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command === process.execPath &&
          options?.env?.NODE_OPTIONS === '--require=./pause-on-emit.cjs') {
        return spawn(command, args, { ...options, detached: true });
      }
      return spawn(command, args, options);
    };
    syncBuiltinESMExports();
  }
  process.env.TEST_CLI_PID = String(process.pid);
  process.env.NODE_OPTIONS = '--require=./pause-on-emit.cjs';
}\n`,
  );
  const controller = new AbortController();
  const command = runLimina({
    args: [
      '--config',
      fixture.configPath,
      ...buildArguments,
      ...(mode === 'watch' ? ['--watch'] : []),
    ],
    cwd: fixture.cwd,
    fixtureName: fixture.fixtureName,
    env: {
      TEST_PAUSE_EMIT: mode,
      TEST_RUNNER_PID: String(process.pid),
      LIMINA_CHECKER_HOST: mode === 'direct' ? 'off' : undefined,
    },
    signal: controller.signal,
  });
  const marker = fixture.path('repo/paused.json');
  let writer: number | undefined;
  try {
    while (!(await isExists(marker))) {
      const exited = await Promise.race([command, delay(20)]);
      if (exited) throw new Error(formatLiminaResult(exited));
    }
    const { cli, tsc } = await readJson<{ cli: number; tsc: number }>(marker);
    expect(cli).toBeGreaterThan(1);
    expect(tsc).toBeGreaterThan(1);
    writer = tsc;
    process.kill(cli, 'SIGKILL');
    await waitForExit(cli);
    expect(isRunning(tsc)).toBe(true);
    await exercise();
    expect(isRunning(tsc)).toBe(true);
  } finally {
    try {
      await writeFile(fixture.path('repo/resume'), '');
      if (writer !== undefined) await waitForExit(writer);
    } finally {
      if (writer !== undefined && isRunning(writer))
        process.kill(writer, 'SIGKILL');
      controller.abort();
      await command;
    }
  }
}
