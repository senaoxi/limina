import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { withTemporaryDirectory } from '../../src/__tests__/helpers/fixture-files';
import { compareRecordings } from '../incremental/compare';
import {
  PerformanceGate,
  performanceVerdict,
  type Route,
  type Sample,
  summarizePerformance,
} from '../incremental/performance';
import type { PerformanceMetric } from '../incremental/performance-metrics';
import {
  evaluatePerformance,
  measuredSteps,
} from '../incremental/performance-run';
import { recording } from '../incremental/record';
import { recordPairs } from '../incremental/record-history';

const edit: Route = {
  mode: 'daemon',
  suite: 'main-check',
  lane: 'check',
  step: 'body',
};
function wall(value: number): PerformanceMetric {
  return { key: 'command.wall', unit: 'us', value };
}

it('separates paired growth, scheduling outliers and ambiguous direction', () => {
  const gate = new PerformanceGate();
  const sample = (delta: number): Sample => ({
    before: [wall(100_000)],
    after: [wall(100_000 + delta)],
  });
  const judge = (...deltas: number[]) =>
    gate.judge(edit, deltas.map(sample)).changes;
  // A single slow process should remain visible without failing ten pairs.
  expect(judge(0, 0, 0, 0, 0, 0, 0, 0, 0, 1_000_000)).toMatchObject([
    { direction: 'outlier', over: 1, delta: 0 },
  ]);
  expect(
    judge(0, 0, 0, 0, 90_000, 90_000, 90_000, 90_000, 90_000, 90_000),
  ).toMatchObject([{ direction: 'unstable', over: 6 }]);
  const normal = Array.from({ length: 10 }, () => sample(50_000));
  expect(gate.judge(edit, normal).changes).toEqual([]);
  // Pair before taking medians. Here the independent medians differ by
  // 100,000us but the median within a pair is 150,000us.
  const varied = [
    0, 0, 100_000, 100_000, 100_000, 200_000, 200_000, 200_000, 200_000,
    200_000,
  ].map((base, index) => ({
    before: [wall(base)],
    after: [wall(base + ([0, 1, 5, 6, 7].includes(index) ? 200_000 : 100_000))],
  }));
  expect(gate.judge(edit, varied).changes).toMatchObject([
    {
      direction: 'increase',
      before: 150_000,
      after: 250_000,
      delta: 150_000,
      over: 10,
    },
  ]);
});

it('never clears a sustained increase with savings, noise or incomplete evidence', () => {
  const gate = new PerformanceGate();
  const movement = (delta: number, changed: number) =>
    gate.judge(
      edit,
      Array.from({ length: 10 }, (_, index) => ({
        before: [wall(1_000_000)],
        after: [wall(1_000_000 + (index < changed ? delta : 0))],
      })),
    );
  const saving = movement(-700_000, 10);
  const cost = movement(400_000, 8);
  const noisy = movement(400_000, 6);
  const isolated = movement(400_000, 1);
  const paired = { invalid: false, screen: false };
  const screen = { invalid: false, screen: true };
  const reduced = summarizePerformance([saving, isolated]);
  const mixed = summarizePerformance([saving, cost, noisy]);
  expect(performanceVerdict(mixed, paired)).toBe('regression');
  expect(performanceVerdict(mixed, { ...paired, invalid: true })).toBe(
    'invalid',
  );
  expect(performanceVerdict(mixed, screen)).toBe('inconclusive');
  expect(performanceVerdict(summarizePerformance([noisy]), paired)).toBe(
    'inconclusive',
  );
  expect(performanceVerdict(reduced, paired)).toBe('within-budget');
  expect(performanceVerdict(reduced, screen)).toBe('screened');
  expect(performanceVerdict(reduced, { ...screen, incomplete: true })).toBe(
    'inconclusive',
  );
  expect(performanceVerdict(reduced, { ...paired, incomplete: true })).toBe(
    'inconclusive',
  );
  expect(performanceVerdict(mixed, { ...paired, incomplete: true })).toBe(
    'regression',
  );
  expect(performanceVerdict(reduced, { ...screen, confirm: true })).toBe(
    'inconclusive',
  );
});

it('keeps target, history, command and cache route costs even when totals cancel', () => {
  const gate = new PerformanceGate();
  const program = (target: string): PerformanceMetric => ({
    key: 'daemon.program.calls',
    unit: 'count',
    value: 1,
    target,
  });
  const original = program('packages/a/tsconfig.json');
  const replacement = program('packages/b/tsconfig.json');
  const during = gate.judge(edit, [
    {
      before: [original, wall(1_000_000)],
      after: [replacement, wall(200_000)],
    },
  ]);
  expect(during.changes).toMatchObject([
    { target: original.target, direction: 'decrease' },
    { key: 'command.wall', direction: 'decrease' },
    { target: replacement.target, direction: 'increase', before: 0, after: 1 },
  ]);
  const next = gate.judge({ ...edit, step: 'hot' }, [
    { before: [], after: [original] },
  ]);
  const moved = gate.judge(
    { ...edit, mode: 'disk', lane: 'source', suite: 'main-source' },
    [
      {
        before: [wall(200_000)],
        after: [wall(1_000_000)],
      },
    ],
  );
  const unrelated = gate.judge({ ...edit, suite: 'arrival-check' }, [
    {
      before: [wall(1_000_000)],
      after: [wall(100_000)],
    },
  ]);
  const report = summarizePerformance([during, next, moved, unrelated]);
  expect(report).toMatchObject({ increase: 3, decrease: 3 });
  expect(report.opposingChanges).toEqual([
    {
      basis: 'edit',
      increase: [
        { row: 0, change: 2 },
        { row: 2, change: 0 },
      ],
      decrease: [
        { row: 0, change: 0 },
        { row: 0, change: 1 },
      ],
    },
    {
      basis: 'history',
      increase: [{ row: 1, change: 0 }],
      decrease: [{ row: 0, change: 0 }],
    },
  ]);
});

it('requires actual usage, unique keys and unambiguous matched budgets', () => {
  const limit = {
    key: 'command.wall',
    unit: 'us',
    mode: 'daemon',
    step: 'body',
    absolute: 60,
    relative: 0.05,
  };
  const sample = { before: [wall(1000)], after: [wall(1061)] };
  const gate = new PerformanceGate({ version: 1, rules: [limit] });
  expect(gate.judge(edit, [sample]).changes).toMatchObject([
    { direction: 'increase', delta: 61 },
  ]);
  expect(gate.judge({ ...edit, mode: 'disk' }, [sample]).changes).toEqual([]);
  gate.checkRules();
  expect(() => gate.judge(edit, [{ ...sample, after: [] }])).toThrow(
    /missing measurement/u,
  );
  expect(() =>
    gate.judge(edit, [{ ...sample, after: [wall(5), wall(6)] }]),
  ).toThrow(/duplicate metric/u);
  const policy = (rule: object) =>
    new PerformanceGate({ version: 1, rules: [rule] });
  expect(() =>
    policy({ ...limit, unit: 'bytes' }).judge(edit, [sample]),
  ).toThrow(/unit mismatch/u);
  expect(() =>
    policy({ ...limit, key: 'command.misspelled' }).checkRules(),
  ).toThrow(/unused/u);
  expect(() => policy({ ...limit, tolerance: 1 })).toThrow();
  expect(() =>
    new PerformanceGate({ version: 1, rules: [limit, limit] }).judge(edit, [
      sample,
    ]),
  ).toThrow(/overlapping/u);
});

it('reads paired CLI histories, rejects forged evidence and screens a balanced IPC increase independently of behavior', async () => {
  await withTemporaryDirectory('limina-paired-', async (temporary) => {
    const root = path.resolve(import.meta.dirname, '../../../..');
    const output = path.join(temporary, 'run');
    await recordPairs(
      { before: root, after: root },
      ['batch-graph'],
      output,
      false,
      1,
      'daemon',
      300,
    );
    const after = path.join(output, 'daemon', '1', 'after');
    const file = path.join(after, 'batch-graph.json');
    const original = recording.parse(JSON.parse(await readFile(file, 'utf8')));
    const view = await measuredSteps(after, ['batch-graph']);
    expect(view).toMatchObject({ mode: 'daemon', prewarmMs: 300, cold: false });
    expect(view.rows).toHaveLength(5);
    for (const [index, step] of original.steps.entries()) {
      const observed = view.rows[index]!.metrics!;
      const delay = step.capture!.saveToLaunchUs;
      if (step.changes.length > 0) {
        expect(delay).toBeGreaterThan(0);
        expect(observed).toContainEqual({
          key: 'command.save-to-exit',
          unit: 'us',
          value: delay! + step.wallUs,
        });
      } else expect(delay).toBeUndefined();
    }
    await expect(measuredSteps(after, ['main-graph'])).rejects.toThrow(
      /not recorded/u,
    );
    const prior = structuredClone(original);
    delete prior.steps[0]!.profile.incremental.local.workCounts!['vue-worker'];
    await writeFile(file, JSON.stringify(prior));
    const legacy = await evaluatePerformance([output]);
    expect(legacy).toMatchObject({
      verdict: 'inconclusive',
      coverage: { full: false, unmeasuredSteps: 1 },
      invalid: [],
    });
    expect(legacy.rows.flatMap((row) => row.unmeasured ?? [])).toEqual([
      { prefix: 'local.vue-worker.' },
    ]);
    const candidate = structuredClone(original);
    const baseline = candidate.steps[0]!;
    const summary = baseline.profile.incremental.local.events.find(
      (row) => row.event.kind === 'client-summary',
    )!.event;
    if (summary.kind !== 'client-summary')
      throw new Error('Missing IPC snapshot');
    const request = baseline.profile.ipc!.find(
      (entry) => entry['bind-workspace.success'] === 1,
    )!;
    const addition = 4 * 1024 * 1024;
    summary.ipcBytes += addition;
    request['bind-workspace.bytes'] =
      request['bind-workspace.bytes']! + addition;
    expect(compareRecordings(original, candidate)).toEqual([]);
    await writeFile(file, JSON.stringify(candidate));
    await writeFile(path.join(after, 'summary.json'), '[]');
    const result = await evaluatePerformance([output]);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      sampling: 'screen',
      sameBuild: true,
      invalid: [],
      coverage: { full: false, cold: false, steps: 5 },
    });
    expect(result.rows[0]!.changes).toContainEqual(
      expect.objectContaining({
        key: 'ipc.bind-workspace.bytes',
        direction: 'increase',
      }),
    );
    await expect(evaluatePerformance([output], { full: true })).rejects.toThrow(
      /Full coverage/u,
    );
    summary.ipcBytes++;
    await writeFile(file, JSON.stringify(candidate));
    const corrupt = await evaluatePerformance([output]);
    expect(corrupt).toMatchObject({
      verdict: 'invalid',
      invalid: [
        { message: expect.stringContaining('IPC request and reply bytes') },
      ],
    });
    const retired = structuredClone(original);
    retired.steps[2]!.capture!.retirement = 'incompatible.config';
    await writeFile(file, JSON.stringify(retired));
    expect(await evaluatePerformance([output])).toMatchObject({
      verdict: 'invalid',
      invalid: [
        {
          message: expect.stringContaining(
            'Daemon retired (incompatible.config)',
          ),
        },
      ],
    });
    await writeFile(file, JSON.stringify(original));
    const duplicate = await evaluatePerformance([after, after]);
    expect(duplicate).toMatchObject({
      verdict: 'invalid',
      invalid: [{ message: expect.stringContaining('duplicate invocation') }],
    });
  });
});
