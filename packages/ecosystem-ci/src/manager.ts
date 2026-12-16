import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

export function managerCommand(
  manager: string,
  arguments_: readonly string[],
): [string, ...string[]] {
  assert.match(manager, /^(?:pnpm|npm)@\d+\.\d+\.\d+(?:\+sha\d+\.[\da-f]+)?$/u);
  if (spawnSync('corepack', ['--version'], { stdio: 'ignore' }).status === 0) {
    return ['corepack', manager, ...arguments_];
  }
  return [
    'npm',
    'exec',
    '--yes',
    '--package=' + manager.split('+', 1)[0],
    '--',
    manager.split('@', 1)[0],
    ...arguments_,
  ];
}
