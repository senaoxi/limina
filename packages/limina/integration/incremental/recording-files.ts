import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { modes, prewarmDelay, recording } from './record';
import { assertReplayInputs, suites } from './replay';

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
export const measurementIdentity = z.object({
  version: z.literal(1),
  build: digest,
  driver: digest,
  cpu: z.string().min(1),
  cores: z.int().positive(),
  release: z.string().min(1),
  pair: z
    .strictObject({
      run: z.uuidv4(),
      round: z.int().positive(),
      side: z.enum(['before', 'after']),
      position: z.literal([1, 2]),
    })
    .optional(),
});

export const index = z.object({
  measurement: measurementIdentity.optional(),
  version: z.literal(1),
  node: z.string(),
  typescript: z.string(),
  platform: z.string(),
  arch: z.string(),
  cold: z.boolean(),
  prewarmMs: prewarmDelay.optional(),
  mode: modes,
  suites: z
    .array(z.string())
    .nonempty()
    .refine(
      (names) => names.length === new Set(names).size,
      'Duplicate suites',
    ),
});

export async function readJson(
  directory: string,
  name: string,
): Promise<unknown> {
  return JSON.parse(
    await readFile(path.join(directory, `${name}.json`), 'utf8'),
  );
}

export async function save(directory: string, name: string, value: unknown) {
  await writeFile(
    path.join(directory, `${name}.json`),
    `${JSON.stringify(value)}\n`,
    { flag: 'wx' },
  );
}

export async function readSuite(
  directory: string,
  name: string,
  manifest: z.infer<typeof index>,
) {
  const required = suites.find((s) => s.id === name);
  assert.ok(required, `Unknown suite ${name}`);
  const data = recording.parse(await readJson(directory, name));
  assertReplayInputs(required, data);
  assert.ok(
    data.steps.every(
      (step) =>
        step.mode === manifest.mode && Boolean(step.cold) === manifest.cold,
    ),
    'Wrong replay mode or missing cold control',
  );
  assert.ok(
    data.steps.every((step) => step.capture?.prewarmMs === manifest.prewarmMs),
    'Prewarm schedule differs from the recording',
  );
  if (manifest.prewarmMs !== undefined) {
    assert.equal(manifest.mode, 'daemon', 'Prewarm requires a Daemon');
    for (const step of data.steps)
      assert.equal(
        step.capture?.saveToLaunchUs !== undefined,
        step.changes.length > 0,
        'missing or unexpected save boundary',
      );
  }
  return data;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function readIndex(directory: string) {
  return index.parse(await readJson(directory, 'index'));
}

export function inputs({
  measurement: _identity,
  ...rest
}: z.infer<typeof index>) {
  return rest;
}

export const pairPlan = z.strictObject({
  version: z.literal(1),
  run: z.uuidv4(),
  rounds: z.int().positive(),
  modes: z
    .array(modes)
    .nonempty()
    .refine((list) => new Set(list).size === list.length),
});

export function pairDirectory(
  directory: string,
  mode: z.infer<typeof modes>,
  round: number,
  side: 'before' | 'after',
) {
  return path.join(directory, mode, String(round), side);
}
