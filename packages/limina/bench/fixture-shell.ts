import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function runFixturePreparation(
  script: string,
  fixture: {
    workspace: string;
    bin: string;
    capture: string;
    runnerTemporary: string;
    storePath: string | undefined;
  },
): void {
  const bash = ['/bin/bash', '/usr/bin/bash'].find((candidate) =>
    existsSync(candidate),
  );
  assert.ok(bash, 'expected bash executable on POSIX host');

  // With piped stdin, macOS Bash can source ~/.bashrc and replace the stub PATH.
  const home = fixture.runnerTemporary;
  writeFileSync(
    path.join(home, '.bashrc'),
    'echo "unexpected .bashrc" >&2\nexit 99\n',
  );
  execFileSync(bash, ['--noprofile', '--norc', '-c', script], {
    cwd: fixture.workspace,
    encoding: 'utf8',
    env: {
      CAPTURE: fixture.capture,
      HOME: home,
      PATH: fixture.bin,
      PNPM_STORE_PATH: fixture.storePath,
      RUNNER_TEMP: fixture.runnerTemporary,
    },
    stdio: 'pipe',
  });
}
