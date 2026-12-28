import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { z } from 'zod';
import { compareRecordings, type Difference, summarize } from './compare';
import { expectBehavior, ReplayInputError } from './expectations';
import { inspect } from './inspect';
import { modes, type Recording, recording, type ReplayMode } from './record';
import { assertReplayInputs, replay, replayPlan, suites } from './replay';
import { TraceHistory } from './trace-contract';

const index = z.object({
  version: z.literal(1),
  node: z.string(),
  typescript: z.string(),
  platform: z.string(),
  arch: z.string(),
  cold: z.boolean(),
  mode: modes,
  suites: z
    .array(z.string())
    .nonempty()
    .refine(
      (names) => names.length === new Set(names).size,
      'Duplicate suites',
    ),
});

async function readJson(directory: string, name: string): Promise<unknown> {
  return JSON.parse(
    await readFile(path.join(directory, `${name}.json`), 'utf8'),
  );
}

async function save(directory: string, name: string, value: unknown) {
  await writeFile(
    path.join(directory, `${name}.json`),
    `${JSON.stringify(value)}\n`,
    { flag: 'wx' },
  );
}

async function readSuite(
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
  return data;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function compare(before: string, after: string) {
  const left = index.parse(await readJson(before, 'index'));
  const right = index.parse(await readJson(after, 'index'));
  assert.deepEqual(left, right, 'Different environments or workload coverage');
  const diffs: Difference[] = [];
  const variations: Difference[] = [];
  const invalid: { suite: string; message: string }[] = [];
  let total = 0;
  for (const name of left.suites) {
    try {
      const original = await readSuite(before, name, left);
      const current = await readSuite(after, name, right);
      diffs.push(...compareRecordings(original, current, variations));
      total += current.steps.length;
    } catch (error) {
      const message = errorMessage(error);
      invalid.push({ suite: name, message });
      console.error(`${name}: ${message}`);
    }
  }
  for (const diff of diffs.slice(0, 16)) {
    console.error(
      `${diff.suite}/${diff.step} ${diff.facet} · -${diff.removed.length} +${diff.added.length}`,
    );
  }
  console.log(JSON.stringify({ steps: total, diffs, variations, invalid }));
  if (diffs.length > 0 || invalid.length > 0) process.exitCode = 1;
}

interface ContractFailure {
  suite: string;
  step?: string;
  stage: 'replay' | 'trace' | 'input' | 'behavior';
  message: string;
  unchecked: number;
}

function checkHistory(data: Recording, failures: ContractFailure[]) {
  const id = data.suite;
  const summary = [];
  const history = new TraceHistory();
  for (const [index, step] of data.steps.entries()) {
    let checked;
    try {
      checked = history.check(step);
    } catch (error) {
      // Later steps depend on this producer. Preserve the recording, but
      // do not count errors caused by continuing a broken history.
      const message = errorMessage(error);
      failures.push({
        suite: id,
        step: step.id,
        stage: 'trace',
        message,
        unchecked: data.steps.length - index - 1,
      });
      console.error(`${id}/${step.id}: ${message}`);
      return summary;
    }
    summary.push({ suite: id, ...summarize(checked) });
    try {
      expectBehavior(id, checked);
    } catch (error) {
      const message = errorMessage(error);
      failures.push({
        suite: id,
        step: step.id,
        stage: error instanceof ReplayInputError ? 'input' : 'behavior',
        message,
        unchecked: 0,
      });
      console.error(`${id}/${step.id}: ${message}`);
    }
  }
  return summary;
}

// Re-evaluate the raw observations after tightening an expectation. Never
// accept saved summaries or failure counts as evidence of current behavior.
async function verify(directory: string) {
  const manifest = index.parse(await readJson(directory, 'index'));
  const failures: ContractFailure[] = [];
  let total = 0;
  for (const suite of manifest.suites) {
    try {
      const data = await readSuite(directory, suite, manifest);
      total += checkHistory(data, failures).length;
    } catch (error) {
      failures.push({
        suite,
        stage: 'replay',
        message: errorMessage(error),
        unchecked:
          suites.find((item) => item.id === suite)?.workload.steps.length ?? 0,
      });
    }
  }
  console.log(JSON.stringify({ ...manifest, steps: total, failures }));
  if (failures.length > 0) process.exitCode = 1;
}

function selectSuites(selection: string[]) {
  const chosen = suites.filter(
    (s) => selection.length === 0 || selection.includes(s.id),
  );
  assert.ok(
    selection.length === 0 || chosen.length === new Set(selection).size,
    'Unknown suite. Use --list to see the available suites.',
  );
  return chosen;
}

async function record(
  selection: string[],
  destination: string | undefined,
  shouldUseCold: boolean,
  mode: ReplayMode,
) {
  const chosen = selectSuites(selection);
  const output = destination
    ? path.resolve(destination)
    : await mkdtemp(path.join(tmpdir(), 'limina-replay-'));
  if (destination) {
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output);
  }
  console.log(`Recording incremental traces in ${output}`);
  const failures: ContractFailure[] = [];
  const summary = [];
  for (const suite of chosen) {
    const { id } = suite;
    let data;
    try {
      data = await replay(suite, { cold: shouldUseCold, mode });
    } catch (error) {
      const message = errorMessage(error);
      failures.push({
        suite: id,
        stage: 'replay',
        message,
        unchecked: suite.workload.steps.length,
      });
      console.error(`${id}: ${message}`);
      continue;
    }
    await save(output, suite.id, data);
    summary.push(...checkHistory(data, failures));
    console.log(`${suite.id} · ${data.steps.length} steps`);
  }
  await save(output, 'summary', summary);
  await save(output, 'failures', failures);
  await save(
    output,
    'index',
    index.parse({
      version: 1,
      node: process.version,
      typescript: ts.version,
      platform: process.platform,
      arch: process.arch,
      cold: shouldUseCold,
      mode,
      suites: chosen.map((s) => s.id),
    }),
  );
  console.log(
    `${summary.length} traces checked · ${failures.length} contract failures`,
  );
  if (failures.length > 0) process.exitCode = 1;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: 'string' },
    mode: { type: 'string' },
    suite: { type: 'string', multiple: true },
    'no-cold': { type: 'boolean' },
    list: { type: 'boolean' },
  },
});
if (values.list) {
  assert.ok(
    positionals.length === 0 &&
      Object.keys(values).every((key) => key === 'list' || key === 'suite'),
    'Usage: pnpm run test:incremental --list [--suite NAME]',
  );
  if (values.suite) {
    console.log(
      JSON.stringify(
        selectSuites(values.suite).map((suite) => ({
          suite: suite.id,
          steps: replayPlan(suite).map(({ input }) => input),
        })),
      ),
    );
  } else {
    for (const suite of suites)
      console.log(suite.id, suite.workload.steps.length);
  }
} else if (positionals[0] === 'verify') {
  assert.ok(
    positionals.length === 2 && Object.keys(values).length === 0,
    'Usage: pnpm run test:incremental verify <recording-directory>',
  );
  await verify(positionals[1]!);
} else if (positionals[0] === 'inspect') {
  assert.ok(
    positionals.length > 1 && Object.keys(values).length === 0,
    'Usage: pnpm run test:incremental inspect <profiles...>',
  );
  await inspect(positionals.slice(1));
} else if (positionals.length > 0) {
  assert.ok(
    positionals.length === 3 &&
      positionals[0] === 'compare' &&
      Object.keys(values).length === 0,
    'Usage: pnpm run test:incremental compare before after',
  );
  await compare(positionals[1]!, positionals[2]!);
} else {
  await record(
    values.suite ?? [],
    values.output,
    !values['no-cold'],
    modes.parse(values.mode ?? 'daemon'),
  );
}
