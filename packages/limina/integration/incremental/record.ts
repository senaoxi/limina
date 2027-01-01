import assert from 'node:assert/strict';
import { z } from 'zod';
import { traceCount, traceLabel } from '../../src/profiling/incremental-fields';
import { incrementalReport } from '../../src/profiling/incremental-report';
import type { Lane } from './scenarios';

export const modes = z.enum(['daemon', 'disk']);
// Node clamps larger timer values to 1 ms.
export const prewarmDelay = z.int().nonnegative().max(2_147_483_647);
export type ReplayMode = z.infer<typeof modes>;

const lane = z.enum(['check', 'graph', 'source', 'proof']);
export const lanes: readonly Lane[] = lane.options;
const verdict = z.object({
  exit: z.number().int(),
  issues: z.array(z.string()),
  codes: z.array(z.string()),
  checkerExits: z.array(z.number().int()),
  rejection: z.enum(['missing-config', 'config-syntax']).optional(),
});

export type Verdict = z.infer<typeof verdict>;

export const normalizedTscFailure = 'Compilation failed.';
const normalizedTscIssue = z.object({
  code: z.literal('LIMINA_CHECKER_BUILD_FAILED'),
  checkerName: z.literal('tsc'),
  reason: z.string().endsWith(normalizedTscFailure),
});

// A cold comparison ignores the difference between tsc exits 1 and 2. Check
// both sides independently before comparing, including histories without a peer.
export function assertCheckerExits({ issues, checkerExits }: Verdict) {
  const normalized = issues.filter(
    (issue) => normalizedTscIssue.safeParse(JSON.parse(issue)).success,
  );
  assert.equal(
    checkerExits.length,
    normalized.length,
    'tsc exit count differs from normalized checker failures',
  );
  assert.ok(
    checkerExits.every((status) => status === 1 || status === 2),
    'unexpected tsc exit for a normalized compilation failure',
  );
}

// The CLI projects the full analysis profile at its public boundary. Only
// persist inputs used for correlation, semantic comparison or timing here.
const task = z.object({
  name: z.string().optional(),
  state: z.string().optional(),
});
const interval = z
  .tuple([traceCount, traceCount])
  .refine(([start, end]) => start <= end, 'reversed work interval');
const timing = z.object({
  queueWaitUs: traceCount.optional(),
  readyQueueUs: traceCount.optional(),
  dispatchToRunnerUs: traceCount.optional(),
  runnerUs: traceCount.optional(),
});
const tool = z.enum([
  'checker-process',
  'vue-declaration-candidate-process',
  'vue-producer-output-mapping-process',
]);
const phase = z.enum([
  'cli.config-load',
  'cli.check-load',
  'cli.subscriptions',
  'cli.preflight',
  'cli.check-plan',
  'cli.dispose',
  'cli.summary',
  'check.publish-attempt',
  'check.write-snapshots',
  'graph.materialize',
  'core.analyze',
  'snapshot.restore',
]);
const workDetail = z.enum(['complete', 'partial']);
const executionKey =
  /^daemon\.execution\.(?:validate\.reused|replay\.(?:unique|duplicate|reused)|verify\.(?:invalid|incomplete|conflicts|missing))$/u;
const snapshotKey =
  /^snapshot\.(?:read-bytes|read-block|check-baseline|check-block|write-block|write-index)\.(?:bytes|calls|elapsed-sum)$/u;
const recordedTask = timing.extend({ time: interval.optional() });
const counter = z
  .string()
  .regex(executionKey)
  .or(z.string().regex(snapshotKey));
const performanceEvidence = z.object({
  version: z.literal(1),
  workDetail,
  // Aligned with profile.tasks. Keep clocks out of structural comparison.
  tasks: z.array(recordedTask),
  tools: z.array(z.object({ op: tool, time: interval })),
  phases: z.array(z.object({ op: phase, time: interval })),
  counters: z.record(counter, traceCount),
});
const change = z.object({
  file: z.string(),
  action: z.enum(['add', 'edit', 'delete']),
});
export const measurement = z.object({
  key: z.string(),
  scope: z.array(z.string()),
  unit: z.string(),
  value: z.int().nonnegative(),
});

const rpc = z.record(z.string(), z.int().nonnegative());
const profile = z.object({
  schemaVersion: z.literal(2),
  metricRevision: z.literal(3),
  invocation: z.object({
    id: z.uuidv4(),
    command: z.string(),
    result: z.enum(['passed', 'failed']),
    commandInvocationUs: z.int().nonnegative(),
  }),
  tasks: z.array(task),
  incremental: incrementalReport,
  // Older recordings can be compared, but cannot certify transport totals.
  ipc: z.array(rpc).optional(),
  cancelledGovernance: z.array(z.uuidv4()).optional(),
  performance: performanceEvidence.optional(),
});

const rawTask = task.extend({ id: traceLabel.optional(), ...timing.shape });
const rawWork = z.object({
  op: traceLabel,
  scope: z.array(z.string()),
  end: traceLabel,
  time: interval.optional(),
});
export const rawProfile = profile
  .omit({ performance: true, ipc: true, cancelledGovernance: true })
  .extend({
    metrics: z.array(measurement),
    tasks: z.array(rawTask),
    coverage: z.object({ workDetail: workDetail.optional() }).optional(),
    work: z.array(rawWork).optional(),
  });

function projectWork({
  tasks,
  work,
  coverage,
  metrics,
}: z.infer<typeof rawProfile>) {
  if (!work || !coverage?.workDetail) return {};
  const result: z.infer<typeof performanceEvidence> = {
    version: 1,
    workDetail: coverage.workDetail,
    tasks: tasks.map((item) => timing.parse(item)),
    tools: [],
    phases: [],
    counters: {},
  };
  // Snapshot I/O is recorded at the current scope only. Execution metrics
  // have a second copy attributed to each RPC, which must not be added.
  for (const { key, scope, unit, value } of metrics) {
    if (snapshotKey.test(key)) {
      assert.equal(
        unit,
        key.endsWith('.elapsed-sum') ? 'us' : key.split('.').at(-1),
        key,
      );
    } else if (scope[0] === 'invocation' && executionKey.test(key)) {
      assert.ok(unit === 'calls' || unit === 'items', key);
    } else continue;
    result.counters[key] = (result.counters[key] ?? 0) + value;
  }
  const byId = new Map(
    tasks.map(({ id }, index) => [id, result.tasks[index]!]),
  );
  for (const { op, scope, time, end } of work) {
    if (end === 'not-run' || end === 'shared') continue;
    if (!time) {
      result.workDetail = 'partial';
      continue;
    }
    if (
      op === 'execution.task-runner' ||
      op === 'execution.standalone-action'
    ) {
      const target = scope[0] === 'task' && byId.get(scope[1]);
      if (!target || target.time) result.workDetail = 'partial';
      else target.time = time;
    } else if (Object.hasOwn(tool.enum, op)) {
      result.tools.push({ op: tool.parse(op), time });
    } else if (Object.hasOwn(phase.enum, op)) {
      result.phases.push({ op: phase.parse(op), time });
    }
  }
  return { performance: result };
}

// Keep a request ID only to prove an interruption before a Memo decision.
// A failed delivery alone cannot distinguish cancellation from a lost event.
export function projectProfile(input: z.infer<typeof rawProfile>) {
  const {
    metrics,
    tasks,
    schemaVersion,
    metricRevision,
    invocation,
    incremental,
  } = input;
  const requests = new Map<string, Record<string, number>>();
  for (const { key, scope, value, unit } of metrics) {
    if (scope[0] !== 'daemon-request' || !key.startsWith('daemon.ipc.'))
      continue;
    assert.ok(scope.length === 2 && scope[1], 'missing IPC request ID');
    const request = scope[1]!;
    const group = requests.get(request) ?? {};
    const name = key.slice('daemon.ipc.'.length);
    if (name.endsWith('.bytes')) assert.equal(unit, 'bytes', key);
    if (/\.(?:roundtrip|work|encode|decode|queue)$/u.test(name))
      assert.equal(unit, 'us', key);
    if (
      /\.(?:frames|success|failed|fallback|cancelled|disconnected|merged)$/u.test(
        name,
      )
    )
      assert.equal(unit, 'calls', key);
    assert.ok(
      !Object.hasOwn(group, name),
      `duplicate request measurement ${key}`,
    );
    group[name] = value;
    requests.set(request, group);
  }
  const cancelledGovernance = requests
    .entries()
    .filter(([, group]) => group['request-governance-task.cancelled'] === 1)
    .map(([id]) => z.uuidv4().parse(id))
    .toArray();
  return {
    schemaVersion,
    metricRevision,
    invocation,
    incremental,
    ...(cancelledGovernance.length > 0 && { cancelledGovernance }),
    tasks: tasks.map(({ name, state }) => ({ name, state })),
    ipc: requests.values().toArray(),
    ...projectWork(input),
  };
}

export const traceProfile = rawProfile.transform(projectProfile);

export const stepRecord = z.object({
  id: z.string(),
  mode: modes,
  lane,
  force: z.boolean(),
  history: z.string().regex(/^[0-9a-f]{64}$/u),
  changes: z.array(change),
  wallUs: z.int().nonnegative(),
  capture: z
    .object({
      firstOutputUs: traceCount.optional(),
      saveToLaunchUs: traceCount.optional(),
      prewarmMs: prewarmDelay.optional(),
      retirement: z
        .enum([
          'idle',
          'stop',
          'incompatible',
          'error',
          'incompatible.config',
          'incompatible.env',
          'incompatible.node',
          'incompatible.toolchain',
        ])
        .optional(),
      firstResultUs: traceCount.optional(),
      cacheFiles: traceCount,
      cacheBytes: traceCount,
    })
    .optional(),
  verdict,
  cold: verdict.optional(),
  profile,
});

export type StepRecord = z.infer<typeof stepRecord>;

export const recording = z.object({
  version: z.literal(1),
  suite: z.string(),
  steps: z.array(stepRecord).nonempty(),
});
export type Recording = z.infer<typeof recording>;
