import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { coldAgreement, expectBehavior } from './expectations';
import {
  type Judgment,
  minimumPairs,
  PerformanceGate,
  performanceVerdict,
  summarizePerformance,
  tolerances,
} from './performance';
import { performanceMetrics } from './performance-metrics';
import { modes, type Recording } from './record';
import {
  errorMessage,
  inputs,
  pairDirectory,
  pairPlan,
  readIndex,
  readJson,
  readSuite,
} from './recording-files';
import { suites } from './replay';
import { TraceHistory } from './trace-contract';

type Side = 'before' | 'after';
type Manifest = Awaited<ReturnType<typeof readIndex>>;
interface Source {
  directory: string;
  manifest: Manifest;
}

async function readPairs(paths: string[]) {
  const plan =
    paths.length === 1
      ? pairPlan.parse(await readJson(paths[0]!, 'pairs'))
      : undefined;
  const pairs = [];
  let reference;
  const builds: Partial<Record<Side, string>> = {};
  async function source(
    directory: string,
    side: Side,
    order?: { round: number; mode: Manifest['mode'] },
  ): Promise<Source> {
    const manifest = await readIndex(directory);
    assert.ok(
      manifest.measurement,
      'Recording lacks measurement identity. Record a new history.',
    );
    const { build, pair, ...system } = manifest.measurement;
    if (order && plan) {
      assert.equal(manifest.mode, order.mode, 'wrong paired mode');
      const position = side === (order.round % 2 ? 'before' : 'after') ? 1 : 2;
      assert.deepEqual(
        pair,
        { run: plan.run, round: order.round, side, position },
        'wrong paired run or order',
      );
    }
    // A pair measured by two independent commands is useful for screening,
    // but cannot prove interleaving or a shared host.
    const { mode: _mode, ...common } = inputs(manifest);
    reference ??= { ...common, system };
    assert.deepEqual(
      { ...common, system },
      reference,
      'Different environment, driver, cold controls or workload',
    );
    builds[side] ??= build;
    assert.equal(builds[side], build, `${side} build changed between samples`);
    return { directory, manifest };
  }
  if (plan) {
    for (const mode of plan.modes) {
      for (let round = 1; round <= plan.rounds; round++) {
        const read = (side: Side) =>
          source(pairDirectory(paths[0]!, mode, round, side), side, {
            round,
            mode,
          });
        pairs.push({
          mode,
          before: await read('before'),
          after: await read('after'),
        });
      }
    }
  } else {
    assert.ok(
      paths.length > 0 && paths.length % 2 === 0,
      'incomplete performance pair',
    );
    for (let index = 0; index < paths.length; index += 2) {
      const before = await source(paths[index]!, 'before');
      const after = await source(paths[index + 1]!, 'after');
      assert.equal(
        before.manifest.mode,
        after.manifest.mode,
        'different cache routes',
      );
      pairs.push({ mode: before.manifest.mode, before, after });
    }
  }
  return { pairs, builds, plan };
}

function measure(data: Recording, seen: Set<string>) {
  const history = new TraceHistory();
  const streams = new Set<string>();
  const result = data.steps.map((step) => {
    const { invocation, incremental } = step.profile;
    assert.ok(
      !seen.has(invocation.id),
      'duplicate invocation across performance samples',
    );
    seen.add(invocation.id);
    if (incremental.daemon) streams.add(incremental.daemon.id);
    try {
      expectBehavior(data.suite, history.check(step));
      return performanceMetrics(step);
    } catch (error) {
      throw new Error(`${step.id}: ${errorMessage(error)}`, { cause: error });
    }
  });
  for (const id of streams) {
    assert.ok(
      !seen.has(id),
      'reused Daemon history across performance samples',
    );
    seen.add(id);
  }
  return result;
}

// Rebuild absolute values on demand. Large paired recordings keep just the
// raw observations and do not need another copy of every unchanged metric.
export async function measuredSteps(directory: string, selection: string[]) {
  const manifest = await readIndex(directory);
  for (const id of selection)
    assert.ok(manifest.suites.includes(id), `Suite not recorded: ${id}`);
  const seen = new Set<string>();
  const rows = [];
  for (const suite of manifest.suites) {
    if (selection.length > 0 && !selection.includes(suite)) continue;
    const data = await readSuite(directory, suite, manifest);
    const values = measure(data, seen);
    for (const [index, step] of data.steps.entries())
      rows.push({
        suite,
        step: step.id,
        lane: step.lane,
        exit: step.verdict.exit,
        metrics: values[index],
      });
  }
  return {
    version: 1,
    mode: manifest.mode,
    cold: manifest.cold,
    prewarmMs: manifest.prewarmMs,
    measurement: manifest.measurement,
    rows,
  };
}

export async function evaluatePerformance(
  paths: string[],
  options: { full?: boolean; confirm?: boolean; policy?: unknown } = {},
) {
  const { pairs, builds, plan } = await readPairs(paths);
  const { cold, suites: names } = pairs[0]!.before.manifest;
  const byMode = Object.groupBy(pairs, (pair) => pair.mode);
  const coverage = modes.options.map((mode) => ({
    mode,
    pairs: byMode[mode]?.length ?? 0,
  }));
  const isFull =
    cold &&
    coverage.every((route) => route.pairs > 0) &&
    isDeepStrictEqual(
      names,
      suites.map((s) => s.id),
    );
  if (options.full)
    assert.ok(
      isFull,
      'Full coverage requires both modes, all suites and fresh cold controls',
    );
  const isScreen = !plan || plan.rounds < minimumPairs || !cold;
  const gate = new PerformanceGate(options.policy);
  const rows: Judgment[] = [];
  const invalid = [];
  const seen = new Set<string>();
  // Stream one complete history at a time, including failed and repaired
  // steps. Never trust the previous run's summary or its failure list.
  for (const group of Object.values(byMode)) {
    const mode = group[0]!.mode;
    for (const suite of names) {
      try {
        const samples: {
          before: ReturnType<typeof measure>;
          after: ReturnType<typeof measure>;
        }[] = [];
        let reference: Recording | undefined;
        const read = async ({ directory, manifest }: Source) => {
          const data = await readSuite(directory, suite, manifest);
          const metrics = measure(data, seen);
          reference ??= data;
          for (const [index, step] of data.steps.entries()) {
            assert.deepEqual(
              coldAgreement(step.verdict),
              coldAgreement(reference.steps[index]!.verdict),
              `${step.id}: different diagnostics across samples`,
            );
          }
          return metrics;
        };
        for (const pair of group) {
          samples.push({
            before: await read(pair.before),
            after: await read(pair.after),
          });
        }
        assert.ok(reference);
        const judgments = reference.steps.map(({ id, lane }, index) =>
          gate.judge(
            { mode, suite, step: id, lane },
            samples.map((p) => ({
              before: p.before[index]!,
              after: p.after[index]!,
            })),
            isScreen,
          ),
        );
        rows.push(...judgments);
      } catch (error) {
        invalid.push({ mode, suite, message: errorMessage(error) });
      }
    }
  }
  if (invalid.length === 0) gate.checkRules();
  const summary = summarizePerformance(rows);
  const unmeasuredSteps = rows.filter((row) => row.unmeasured?.length).length;
  const verdict = performanceVerdict(summary, {
    invalid: invalid.length > 0,
    incomplete: unmeasuredSteps > 0,
    screen: isScreen,
    confirm: options.confirm ?? false,
  });
  return {
    version: 1,
    verdict,
    builds,
    sameBuild: builds.before === builds.after,
    sampling: isScreen ? 'screen' : 'paired',
    minimumPairs,
    coverage: {
      full: isFull && invalid.length === 0 && unmeasuredSteps === 0,
      unmeasuredSteps,
      cold,
      prewarmMs: pairs[0]!.before.manifest.prewarmMs,
      routes: coverage,
      suites: names,
      steps: rows.length,
    },
    tolerances,
    policy: options.policy,
    summary,
    invalid,
    rows,
  };
}
