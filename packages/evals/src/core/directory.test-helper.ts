import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export async function testDirectory(t: TestContext, prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function canonicalTestDirectory(t: TestContext, prefix: string) {
  return realpath(await testDirectory(t, prefix));
}
