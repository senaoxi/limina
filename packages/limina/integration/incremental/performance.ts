import assert from 'node:assert/strict';
import { z } from 'zod';
import { describe } from '../../bench/cli-benchmark';
import { traceKey, tracePath } from '../../src/profiling/incremental-fields';
import {
  isActivityMetric,
  isCostMetric,
  isKnipReuseMetric,
  metricIdentity,
  type PerformanceMetric,
} from './performance-metrics';
import { modes, type StepRecord } from './record';

export const minimumPairs = 10;
const ruleSchema = z.strictObject({
  key: z.string().min(1),
  unit: z.enum(['count', 'us', 'bytes']),
  mode: modes.optional(),
  suite: z.string().min(1).optional(),
  lane: z.enum(['check', 'graph', 'source', 'proof']).optional(),
  step: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
  file: tracePath.optional(),
  query: traceKey.optional(),
  resolutionMode: z.enum(['import', 'require', 'default']).optional(),
  absolute: z.int().nonnegative(),
  relative: z.number().nonnegative(),
});
export const budget = z.strictObject({
  version: z.literal(1),
  rules: z.array(ruleSchema).nonempty(),
});

export type Route = Pick<StepRecord, 'mode' | 'lane'> & {
  suite: string;
  step: string;
};
type Rule = z.infer<typeof budget>['rules'][number];
type Limit = Pick<Rule, 'absolute' | 'relative'>;

export interface Sample {
  before: PerformanceMetric[];
  after: PerformanceMetric[];
}

// Operational tolerances for traced runs, not a prediction of user latency.
// Count every extra unit of actual work. Encoded clocks can change frame
// lengths, and end-of-window RSS is sensitive to GC and process scheduling.
export const tolerances = {
  count: { absolute: 0, relative: 0 },
  bytes: { absolute: 1024, relative: 0.05 },
  memory: { absolute: 16 * 1024 * 1024, relative: 0.2 },
  us: { absolute: 50_000, relative: 0.2 },
  screenUs: { absolute: 250_000, relative: 0.5 },
};

function standard({ key, unit }: PerformanceMetric, isScreen: boolean): Limit {
  if (unit === 'us' && isScreen) return tolerances.screenUs;
  return unit === 'bytes' && key.includes('.resource.end.')
    ? tolerances.memory
    : tolerances[unit];
}

function series(samples: Sample[]) {
  const metrics = new Map<string, PerformanceMetric>();
  function index(list: PerformanceMetric[]) {
    const values = new Map<string, number>();
    for (const metric of list) {
      const id = metricIdentity(metric);
      assert.ok(!values.has(id), `duplicate metric ${id}`);
      assert.ok(
        Number.isSafeInteger(metric.value) && metric.value >= 0,
        `invalid value ${id}`,
      );
      const previous = metrics.get(id);
      if (previous)
        assert.equal(metric.unit, previous.unit, `unit mismatch ${id}`);
      else metrics.set(id, metric);
      values.set(id, metric.value);
    }
    return values;
  }
  const pairs = samples.map(({ before, after }) => ({
    before: index(before),
    after: index(after),
  }));
  assert.ok(metrics.size > 0, 'missing performance measurements');
  return { metrics, pairs };
}

function median(values: number[]) {
  return describe([...values]).median;
}

function compare(before: number[], after: number[], limit: Limit) {
  // Always work with matched deltas. A small denominator or a zero baseline
  // needs no special case. Never subtract independent P50s or sum clocks.
  const tolerance = (base: number) =>
    Math.max(limit.absolute, base * limit.relative);
  const deltas = before.map((base, index) => after[index]! - base);
  const over = deltas.filter(
    (v, index) => v > tolerance(before[index]!),
  ).length;
  const under = deltas.filter(
    (v, index) => -v > tolerance(before[index]!),
  ).length;
  if (!over && !under) return null;
  const delta = median(deltas);
  const base = median(before);
  const mad = median(deltas.map((d) => Math.abs(d - delta)));
  const consistent = Math.ceil(0.8 * before.length);
  const isSignificant = Math.abs(delta) > tolerance(base);
  const direction =
    isSignificant &&
    Math.abs(delta) > 2 * mad &&
    (delta > 0 ? over : under) >= consistent
      ? delta > 0
        ? 'increase'
        : 'decrease'
      : isSignificant
        ? 'unstable'
        : 'outlier';
  return {
    direction,
    before: base,
    after: median(after),
    delta,
    mad,
    over,
    under,
    limit,
    samples: before.map((value, index) => [value, after[index]!]),
  } as const;
}

export class PerformanceGate {
  readonly #matched = new Set<Rule>();
  readonly #rules: Rule[];

  constructor(policy?: unknown) {
    this.#rules = policy === undefined ? [] : budget.parse(policy).rules;
  }

  #override(route: Route, metric: PerformanceMetric) {
    const matches = this.#rules.filter(
      (rule) =>
        rule.key === metric.key &&
        (!rule.mode || rule.mode === route.mode) &&
        (!rule.suite || rule.suite === route.suite) &&
        (!rule.step || rule.step === route.step) &&
        (!rule.lane || rule.lane === route.lane) &&
        (!rule.target || rule.target === metric.target) &&
        (!rule.file || rule.file === metric.file) &&
        (!rule.query || rule.query === metric.query) &&
        (!rule.resolutionMode || rule.resolutionMode === metric.resolutionMode),
    );
    assert.ok(
      matches.length <= 1,
      `overlapping performance budgets for ${metric.key}`,
    );
    const rule = matches[0];
    if (!rule) return null;
    assert.equal(
      rule.unit,
      metric.unit,
      `budget unit mismatch for ${metric.key}`,
    );
    this.#matched.add(rule);
    return { absolute: rule.absolute, relative: rule.relative };
  }

  judge(
    route: Route,
    samples: Sample[],
    isScreen = samples.length < minimumPairs,
  ) {
    const { metrics, pairs } = series(samples);
    const changes = [];
    const sameRevisionChanges = [];
    // Old traces cannot prove that no worker ran. An unreadable report
    // still proves the launch, and does not hide work in other projects.
    const unmeasured = metrics
      .values()
      .filter(({ key }) => key.endsWith('.unmeasured'))
      .map(({ key, target }) => ({
        prefix: key.slice(0, -'unmeasured'.length),
        target,
      }))
      .toArray();
    let compared = 0;
    for (const [id, metric] of metrics) {
      const isCost = isCostMetric(metric);
      if (!isCost && !isKnipReuseMetric(metric)) continue;
      const override = this.#override(route, metric);
      if (!isCost && !override) continue;
      if (
        unmeasured.some(
          ({ prefix, target }) =>
            metric.key.startsWith(prefix) &&
            (target === metric.target || prefix.endsWith('.vue-worker.')),
        )
      )
        continue;
      const read = (values: Map<string, number>) => {
        const value = values.get(id);
        if (value !== undefined) return value;
        assert.ok(isActivityMetric(metric), `missing measurement ${id}`);
        return 0;
      };
      const isRevisionObservation =
        !override &&
        /^(?:local|daemon)\.epoch\.(?:repeated|repeat-visits|repeat-duration)$/u.test(
          metric.key,
        );
      const difference = compare(
        pairs.map((p) => read(p.before)),
        pairs.map((p) => read(p.after)),
        override ?? standard(metric, isScreen),
      );
      if (!isRevisionObservation) compared++;
      if (!difference) continue;
      const change = {
        key: metric.key,
        target: metric.target,
        file: metric.file,
        query: metric.query,
        resolutionMode: metric.resolutionMode,
        unit: metric.unit,
        ...difference,
      };
      if (isRevisionObservation) sameRevisionChanges.push(change);
      else changes.push(change);
    }
    return {
      ...route,
      pairs: pairs.length,
      metrics: metrics.size,
      compared,
      ...(unmeasured.length > 0 && { unmeasured }),
      changes,
      sameRevisionChanges,
    };
  }

  checkRules() {
    for (const rule of this.#rules)
      assert.ok(
        this.#matched.has(rule),
        `unused performance budget ${JSON.stringify(rule)}`,
      );
  }
}

export type Judgment = ReturnType<PerformanceGate['judge']>;

// Keep exact row/change references. Only join opposite movements for the
// same scripted edit across commands or modes, or for the same target and
// metric across steps in one history. Neither grouping establishes causality.
interface Location {
  row: number;
  change: number;
}
export interface OpposingChanges {
  basis: 'edit' | 'history';
  increase: Location[];
  decrease: Location[];
}

// Eligibility comes from the recording, never from the number of metric
// rows. Ambiguity in a different metric cannot hide a confirmed increase.
export function performanceVerdict(
  {
    increase,
    unstable,
  }: Pick<ReturnType<typeof summarizePerformance>, 'increase' | 'unstable'>,
  {
    invalid,
    screen,
    confirm,
    incomplete,
  }: {
    invalid: boolean;
    screen: boolean;
    confirm?: boolean;
    incomplete?: boolean;
  },
) {
  if (invalid) return 'invalid';
  if (!screen && increase > 0) return 'regression';
  if (incomplete || unstable > 0 || (screen && (confirm || increase > 0)))
    return 'inconclusive';
  return screen ? 'screened' : 'within-budget';
}

export function summarizePerformance(rows: Judgment[]) {
  const movements = { increase: 0, decrease: 0, unstable: 0, outlier: 0 };
  const groups = new Map<string, OpposingChanges>();
  let compared = 0;
  for (const [index, row] of rows.entries()) {
    compared += row.compared;
    const family = row.suite.replace(/-(?:check|graph|proof|source)$/u, '');
    for (const [change, observation] of row.changes.entries()) {
      const { direction } = observation;
      movements[direction]++;
      if (direction !== 'increase' && direction !== 'decrease') continue;
      for (const basis of ['edit', 'history'] as const) {
        const id =
          basis === 'edit'
            ? JSON.stringify([family, row.step])
            : JSON.stringify([
                row.mode,
                row.suite,
                metricIdentity(observation),
              ]);
        const group: OpposingChanges = groups.get(id) ?? {
          basis,
          increase: [],
          decrease: [],
        };
        group[direction].push({ row: index, change });
        groups.set(id, group);
      }
    }
  }
  const opposingChanges = groups
    .values()
    .filter((group) => group.increase.length > 0 && group.decrease.length > 0)
    .toArray();
  return { compared, ...movements, opposingChanges };
}
