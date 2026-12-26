import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  cleanupFaultInjectionRuntimeEntry,
  createFaultInjectionRuntimeEntry,
} from '../helpers/fault-injection-runtime';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

it('reports a failed launcher removal and retries the same directory', async () => {
  const { args } = await createFaultInjectionRuntimeEntry();
  const directory = path.dirname(args[0]!);
  try {
    const failure = new Error('launcher directory is busy');
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw failure;
    });
    await expect(cleanupFaultInjectionRuntimeEntry()).rejects.toBe(failure);
    expect(existsSync(directory)).toBe(true);
    await cleanupFaultInjectionRuntimeEntry();
    expect(existsSync(directory)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
