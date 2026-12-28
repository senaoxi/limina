import assert from 'node:assert/strict';
import { z } from 'zod';
import { incrementalReport } from '../../src/profiling/incremental-report';
import type { Lane } from './scenarios';

export const modes = z.enum(['daemon', 'disk']);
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
});

export const rawProfile = profile.extend({ metrics: z.array(measurement) });

// Preserve one group per request without retaining its random ID or duplicating
// invocation counters. Verify the individual frames again on saved histories.
export function projectProfile({
  metrics,
  ...rest
}: z.infer<typeof rawProfile>) {
  const requests = new Map<string, Record<string, number>>();
  for (const { key, scope, value } of metrics) {
    if (scope[0] !== 'daemon-request' || !key.startsWith('daemon.ipc.'))
      continue;
    const request = scope[1]!;
    const group = requests.get(request) ?? {};
    const name = key.slice('daemon.ipc.'.length);
    assert.ok(
      !Object.hasOwn(group, name),
      `duplicate request measurement ${key}`,
    );
    group[name] = value;
    requests.set(request, group);
  }
  return { ...rest, ipc: requests.values().toArray() };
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
