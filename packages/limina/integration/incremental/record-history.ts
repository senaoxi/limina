import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type { z } from 'zod';
import { codeIdentity, hashFiles } from '../../bench/cli-benchmark';
import { summarize } from './compare';
import { expectBehavior, ReplayInputError } from './expectations';
import { modes, type Recording, type ReplayMode } from './record';
import {
  errorMessage,
  index,
  type measurementIdentity,
  pairDirectory,
  pairPlan,
  save,
} from './recording-files';
import { replay, type Suite, suites } from './replay';
import { TraceHistory } from './trace-contract';

export interface ContractFailure {
  suite: string;
  step?: string;
  stage: 'replay' | 'trace' | 'input' | 'behavior';
  message: string;
  unchecked: number;
}

export function checkHistory(data: Recording, failures: ContractFailure[]) {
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

export function selectSuites(selection: string[]) {
  const chosen = suites.filter(
    (s) => selection.length === 0 || selection.includes(s.id),
  );
  assert.ok(
    selection.length === 0 || chosen.length === new Set(selection).size,
    'Unknown suite. Use --list to see the available suites.',
  );
  return chosen;
}

const driverRoot = realpathSync(path.join(import.meta.dirname, '../../../..'));
const driverFiles = [
  'packages/limina/integration/incremental/record.ts',
  'packages/limina/integration/incremental/replay.ts',
  'packages/limina/integration/helpers/run-limina.ts',
];

async function newDirectory(destination?: string) {
  if (!destination) return mkdtemp(path.join(tmpdir(), 'limina-replay-'));
  const output = path.resolve(destination);
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output);
  return output;
}

type PairIdentity = NonNullable<z.infer<typeof measurementIdentity>['pair']>;

async function recorder(
  chosen: Suite[],
  output: string,
  shouldUseCold: boolean,
  mode: ReplayMode,
  root: string,
  pair?: PairIdentity,
  prewarmMs?: number,
) {
  const processors = cpus();
  const build = codeIdentity(root, 'dist');
  const driver = hashFiles(driverRoot, driverFiles);
  const manifest = index.parse({
    version: 1,
    node: process.version,
    typescript: ts.version,
    platform: process.platform,
    arch: process.arch,
    cold: shouldUseCold,
    prewarmMs,
    mode,
    suites: chosen.map((s) => s.id),
    measurement: {
      version: 1,
      build,
      driver,
      pair,
      cpu: processors[0]?.model,
      cores: processors.length,
      release: release(),
    },
  });
  console.log(`Recording incremental traces in ${output}`);
  const failures: ContractFailure[] = [];
  const summary: ReturnType<typeof checkHistory> = [];
  return {
    async run(suite: Suite) {
      const { id } = suite;
      let data;
      try {
        data = await replay(suite, {
          cold: shouldUseCold,
          prewarmMs,
          mode,
          distribution: path.join(root, 'packages/limina/dist'),
        });
      } catch (error) {
        const message = errorMessage(error);
        failures.push({
          suite: id,
          stage: 'replay',
          message,
          unchecked: suite.workload.steps.length,
        });
        console.error(`${id}: ${message}`);
        return;
      }
      await save(output, id, data);
      summary.push(...checkHistory(data, failures));
      console.log(`${id} · ${data.steps.length} steps`);
    },
    async finish() {
      assert.equal(
        codeIdentity(root, 'dist'),
        build,
        'Build changed during recording',
      );
      assert.equal(
        hashFiles(driverRoot, driverFiles),
        driver,
        'Replay driver changed during recording',
      );
      await save(output, 'summary', summary);
      await save(output, 'failures', failures);
      await save(output, 'index', manifest);
      console.log(
        `${summary.length} traces checked · ${failures.length} contract failures`,
      );
      if (failures.length > 0) process.exitCode = 1;
    },
  };
}

export async function record(
  selection: string[],
  destination: string | undefined,
  shouldUseCold: boolean,
  mode: ReplayMode,
  prewarmMs?: number,
) {
  assert.ok(
    prewarmMs === undefined || mode === 'daemon',
    'Prewarm requires a Daemon',
  );
  const chosen = selectSuites(selection);
  const writer = await recorder(
    chosen,
    await newDirectory(destination),
    shouldUseCold,
    mode,
    driverRoot,
    undefined,
    prewarmMs,
  );
  for (const suite of chosen) await writer.run(suite);
  await writer.finish();
}

// Alternate whole histories. Swapping binaries within a history would give
// the second build the first build's cache and a different Daemon lifetime.
export async function recordPairs(
  roots: { before: string; after: string },
  selection: string[],
  destination: string,
  shouldUseCold: boolean,
  rounds: number,
  mode?: ReplayMode,
  prewarmMs?: number,
) {
  assert.ok(
    prewarmMs === undefined || mode === 'daemon',
    'Choose --mode daemon for prewarm pairs',
  );
  const chosen = selectSuites(selection);
  const plan = pairPlan.parse({
    version: 1,
    run: randomUUID(),
    rounds,
    modes: mode ? [mode] : modes.options,
  });
  const directory = await newDirectory(destination);
  for (let round = 1; round <= plan.rounds; round++) {
    for (const route of plan.modes) {
      const order: PairIdentity['side'][] =
        round % 2 ? ['before', 'after'] : ['after', 'before'];
      const writers = [];
      for (const [position, side] of order.entries()) {
        const output = await newDirectory(
          pairDirectory(directory, route, round, side),
        );
        writers.push(
          await recorder(
            chosen,
            output,
            shouldUseCold,
            route,
            realpathSync(roots[side]),
            {
              run: plan.run,
              round,
              side,
              position: position === 0 ? 1 : 2,
            },
            prewarmMs,
          ),
        );
      }
      for (const suite of chosen)
        for (const writer of writers) await writer.run(suite);
      for (const writer of writers) await writer.finish();
    }
  }
  // Write the plan last. An interrupted run cannot masquerade as fewer pairs.
  await save(directory, 'pairs', plan);
}
