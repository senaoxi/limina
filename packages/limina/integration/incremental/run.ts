import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { compareRecordings, type Difference } from './compare';
import { inspect } from './inspect';
import { modes, prewarmDelay } from './record';
import {
  checkHistory,
  type ContractFailure,
  record,
  recordPairs,
  selectSuites,
} from './record-history';
import { errorMessage, inputs, readIndex, readSuite } from './recording-files';
import { replayPlan, suites } from './replay';

async function compare(before: string, after: string) {
  const left = await readIndex(before);
  const right = await readIndex(after);
  assert.deepEqual(
    inputs(left),
    inputs(right),
    'Different environments or workload coverage',
  );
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

// Re-evaluate the raw observations after tightening an expectation. Never
// accept saved summaries or failure counts as evidence of current behavior.
async function verify(directory: string) {
  const manifest = await readIndex(directory);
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

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: 'string' },
    mode: { type: 'string' },
    suite: { type: 'string', multiple: true },
    'no-cold': { type: 'boolean' },
    list: { type: 'boolean' },
    budget: { type: 'string' },
    full: { type: 'boolean' },
    confirm: { type: 'boolean' },
    pairs: { type: 'string' },
    'prewarm-ms': { type: 'string' },
  },
});
const prewarmMs =
  values['prewarm-ms'] === undefined
    ? undefined
    : prewarmDelay.parse(Number(values['prewarm-ms']));
switch (values.list ? '--list' : positionals[0]) {
  case '--list': {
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
    break;
  }
  case 'pair': {
    assert.ok(
      positionals.length === 3 &&
        values.output &&
        Object.keys(values).every((key) =>
          [
            'pairs',
            'output',
            'suite',
            'no-cold',
            'mode',
            'prewarm-ms',
          ].includes(key),
        ),
      'Usage: pnpm run test:incremental pair <before-checkout> <after-checkout> --output <new-directory> [--pairs N] [--mode daemon|disk] [--suite NAME] [--no-cold] [--prewarm-ms N]',
    );
    await recordPairs(
      { before: positionals[1]!, after: positionals[2]! },
      values.suite ?? [],
      values.output,
      !values['no-cold'],
      Number(values.pairs ?? 1),
      modes.optional().parse(values.mode),
      prewarmMs,
    );
    break;
  }
  case 'performance': {
    assert.ok(
      (positionals.length === 2 ||
        (positionals.length >= 3 && positionals.length % 2 === 1)) &&
        Object.keys(values).every((key) =>
          ['budget', 'full', 'confirm'].includes(key),
        ),
      'Usage: pnpm run test:incremental performance <pair-directory> | <before> <after> [...] [--full] [--confirm] [--budget FILE]',
    );
    try {
      const { evaluatePerformance } = await import('./performance-run');
      const report = await evaluatePerformance(positionals.slice(1), {
        full: values.full ?? false,
        confirm: values.confirm ?? false,
        policy: values.budget
          ? JSON.parse(await readFile(values.budget, 'utf8'))
          : undefined,
      });
      console.log(JSON.stringify(report));
      if (report.verdict === 'invalid' || report.verdict === 'regression')
        process.exitCode = 1;
      else if (report.verdict === 'inconclusive') process.exitCode = 2;
    } catch (error) {
      console.log(
        JSON.stringify({
          version: 1,
          verdict: 'invalid',
          error: errorMessage(error),
        }),
      );
      process.exitCode = 1;
    }
    break;
  }
  case 'metrics': {
    assert.ok(
      positionals.length === 2 &&
        Object.keys(values).every((key) => key === 'suite'),
      'Usage: pnpm run test:incremental metrics <recording-directory> [--suite NAME]',
    );
    const { measuredSteps } = await import('./performance-run');
    console.log(
      JSON.stringify(await measuredSteps(positionals[1]!, values.suite ?? [])),
    );
    break;
  }
  case 'challenge': {
    assert.ok(
      positionals.length === 2 && Object.keys(values).length === 0,
      'Usage: pnpm run test:incremental challenge <recording-directory>',
    );
    const { challenge } = await import('./challenge');
    console.log(JSON.stringify(await challenge(positionals[1]!)));
    break;
  }
  case 'verify': {
    assert.ok(
      positionals.length === 2 && Object.keys(values).length === 0,
      'Usage: pnpm run test:incremental verify <recording-directory>',
    );
    await verify(positionals[1]!);
    break;
  }
  case 'inspect': {
    assert.ok(
      positionals.length > 1 && Object.keys(values).length === 0,
      'Usage: pnpm run test:incremental inspect <profiles...>',
    );
    await inspect(positionals.slice(1));
    break;
  }
  case 'compare': {
    assert.ok(
      positionals.length === 3 && Object.keys(values).length === 0,
      'Usage: pnpm run test:incremental compare before after',
    );
    await compare(positionals[1]!, positionals[2]!);
    break;
  }
  case undefined: {
    assert.ok(
      Object.keys(values).every((key) =>
        ['output', 'mode', 'suite', 'no-cold', 'prewarm-ms'].includes(key),
      ),
      'Unexpected recording options',
    );
    await record(
      values.suite ?? [],
      values.output,
      !values['no-cold'],
      modes.parse(values.mode ?? 'daemon'),
      prewarmMs,
    );
    break;
  }
  default: {
    throw new Error(
      'Expected pair, metrics, performance, challenge, verify, inspect, compare or --list',
    );
  }
}
