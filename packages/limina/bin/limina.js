#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDirectory = path.resolve(
  fileURLToPath(new URL('..', import.meta.url)),
);
const distributionCliPath = path.join(packageDirectory, 'cli.js');
const sourceCliPath = path.join(packageDirectory, 'src/cli.ts');
const require = createRequire(import.meta.url);

if (existsSync(sourceCliPath)) {
  // The tsx CLI opens an IPC socket under TMPDIR. Frozen build workspaces
  // can exceed the Unix socket path limit before the command even starts.
  const loader = pathToFileURL(require.resolve('tsx')).href;
  const result = spawnSync(
    process.execPath,
    ['--import', loader, sourceCliPath, ...process.argv.slice(2)],
    {
      stdio: 'inherit',
    },
  );

  if (result.error) {
    throw result.error;
  }

  process.exit(result.status ?? 1);
}
if (existsSync(distributionCliPath)) {
  const { runCli } = await import(pathToFileURL(distributionCliPath).href);
  await runCli(process.argv);
} else {
  throw new Error(
    `Unable to find limina CLI entry. Expected ${distributionCliPath}.`,
  );
}
