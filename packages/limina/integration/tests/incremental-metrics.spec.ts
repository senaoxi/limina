import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  type IncrementalEvent,
  IncrementalTrace,
} from '../../src/application/analysis/incremental-trace';
import { PerformanceGate } from '../incremental/performance';
import {
  isActivityMetric,
  isCostMetric,
  performanceMetrics,
  profileMetrics,
} from '../incremental/performance-metrics';
import {
  type StepRecord,
  stepRecord,
  traceProfile,
} from '../incremental/record';
import { TraceHistory } from '../incremental/trace-contract';

function sample(events: IncrementalEvent[] = []): StepRecord {
  const id = randomUUID();
  const local = new IncrementalTrace(id, process.cwd());
  for (const event of events) local.emit(event);
  const runner = { op: 'execution.task-runner', end: 'performed' };
  const tool = { op: 'checker-process', scope: ['task', 'b'] };
  const read = (field: string, unit: string, value: number) => ({
    key: `snapshot.read-block.${field}`,
    scope: ['task', 'a'],
    unit,
    value,
  });
  const profile = traceProfile.parse({
    schemaVersion: 2,
    metricRevision: 3,
    invocation: {
      id,
      command: 'limina check',
      result: 'passed',
      commandInvocationUs: 90,
    },
    incremental: {
      version: 1,
      daemonStatus: 'not-requested',
      local: local.drain(),
    },
    coverage: { workDetail: 'complete' },
    tasks: [
      {
        id: 'a',
        name: 'source:check',
        state: 'passed',
        runnerUs: 47,
        queueWaitUs: 10,
        readyQueueUs: 3,
        dispatchToRunnerUs: 1,
      },
      {
        id: 'b',
        name: 'checker:build',
        state: 'passed',
        runnerUs: 38,
        queueWaitUs: 17,
        readyQueueUs: 0,
        dispatchToRunnerUs: 2,
      },
    ],
    work: [
      { ...runner, scope: ['task', 'b'], time: [20, 60] },
      { ...runner, scope: ['task', 'a'], time: [11, 59] },
      { ...tool, end: 'failed', time: [30, 50] },
      { ...tool, end: 'performed', time: [21, 33] },
      { ...tool, end: 'shared', time: [21, 52] },
      { ...tool, end: 'not-run' },
      {
        op: 'cli.config-load',
        scope: ['invocation'],
        end: 'performed',
        time: [0, 6],
      },
    ],
    metrics: [
      read('bytes', 'bytes', 24),
      read('estimated-bytes', 'bytes', 24),
      read('calls', 'calls', 1),
      read('elapsed-sum', 'us', 4),
    ],
  });
  return stepRecord.parse({
    id: 'body',
    mode: 'disk',
    lane: 'check',
    force: false,
    history: 'a'.repeat(64),
    changes: [],
    wallUs: 112,
    capture: {
      firstOutputUs: 8,
      firstResultUs: 67,
      cacheFiles: 2,
      cacheBytes: 270,
    },
    verdict: { exit: 0, issues: [], codes: [], checkerExits: [] },
    profile,
  });
}

it('keeps task clocks separate and counts overlapping failed or completed processes once', () => {
  const step = sample();
  const metrics = performanceMetrics(step);
  const values = Object.fromEntries(
    metrics.map(({ key, value }) => [key, value]),
  );
  expect(values).toMatchObject({
    'command.wall': 112,
    'command.invocation': 90,
    'command.phase.cli.config-load': 6,
    'task.source.check.ready-queue': 3,
    'task.checker.build.ready-queue': 0,
    'task.source.check.runner': 47,
    'task.checker.build.source.overlap': 39,
    'tool.checker.calls': 2,
    'tool.checker.union': 29,
    'disk.snapshot.read-block.bytes': 24,
    'disk.cache.bytes': 270,
  });
  expect(values['command.first-result']).toBe(67);
  expect(values['disk.snapshot.read-block.estimated-bytes']).toBeUndefined();
  expect(step.profile.tasks[0]).toEqual({
    name: 'source:check',
    state: 'passed',
  });
  expect(isCostMetric(metrics.find((m) => m.key.endsWith('.overlap'))!)).toBe(
    false,
  );
  expect(
    isActivityMetric(metrics.find((m) => m.key === 'command.first-output')!),
  ).toBe(false);
});

it('requires feedback for verbose tasks but leaves early exits without a result unmeasured', () => {
  const step = sample();
  delete step.capture!.firstResultUs;
  expect(() => performanceMetrics(step)).toThrow(/missing first result/u);
  delete step.capture!.firstOutputUs;
  expect(() => performanceMetrics(step)).toThrow(/missing first result/u);
  step.profile.invocation.result = 'failed';
  step.verdict.exit = 1;
  step.profile.tasks = [];
  const evidence = step.profile.performance!;
  evidence.tasks = [];
  evidence.tools = [];
  const keys = performanceMetrics(step).map((m) => m.key);
  expect(keys).not.toContain('command.first-result');
  expect(keys).not.toContain('command.first-output');
});

it('keeps the observed save gap separate from execution and the first task result', () => {
  const step = sample();
  step.capture = {
    ...step.capture!,
    saveToLaunchUs: 700_000,
    firstResultUs: 27,
  };
  expect(() => performanceMetrics(step)).toThrow(/unexpected save boundary/u);
  step.changes = [{ file: 'packages/a/index.ts', action: 'edit' }];
  const missing = structuredClone(step);
  delete missing.capture!.saveToLaunchUs;
  expect(() => performanceMetrics(missing)).toThrow(/missing save boundary/u);
  const metrics = performanceMetrics(step);
  expect(
    Object.fromEntries(metrics.map(({ key, value }) => [key, value])),
  ).toMatchObject({
    'command.first-output': 8,
    'command.first-result': 27,
    'command.wall': 112,
    'command.save-to-output': 700_008,
    'command.save-to-result': 700_027,
    'command.save-to-exit': 700_112,
    'command.save-to-launch': 700_000,
  });
  expect(
    isCostMetric(metrics.find((m) => m.key === 'command.save-to-launch')!),
  ).toBe(false);
  expect(
    isActivityMetric({
      key: 'ipc.bind-workspace.server.queue',
      value: 4,
      unit: 'us',
    }),
  ).toBe(true);
});

it('charges Proof for allowlist checks independently of the coverage set', () => {
  const measure = (files: number, checked: number) =>
    profileMetrics(
      sample([{ kind: 'client-proof-coverage', files, gaps: 3, checked }])
        .profile,
    ).filter(({ key }) => key.includes('proof.coverage'));
  const gate = new PerformanceGate();
  const route = {
    mode: 'disk',
    lane: 'proof',
    suite: 'main-proof',
    step: 'body',
  } as const;
  const before = measure(100, 0);
  expect(
    gate.judge(route, [{ before, after: measure(200, 0) }]).changes,
  ).toEqual([]);
  expect(
    gate.judge(route, [{ before, after: measure(100, 1) }]).changes,
  ).toMatchObject([
    { key: 'local.proof.coverage.checks', delta: 1, direction: 'increase' },
  ]);
});

it('exposes offsetting file and query changes inside one project', () => {
  const target = 'a/tsconfig.json';
  const first = 'a/src/a.ts';
  const second = 'a/src/b.ts';
  const query = '0123456789abcdef';
  const other = '123456789abcdef0';
  const values = (file: string, key: string, mode: 'require' | 'import') => {
    const common = {
      config: target,
      importer: file,
      query: key,
      mode,
      result: { status: 'unresolved' as const },
      durationUs: 4,
    };
    return profileMetrics(
      sample([
        {
          kind: 'native-module-resolution',
          origin: 'runtime',
          typescriptCalls: 1,
          ...common,
        },
        {
          kind: 'resolution-callback',
          channel: 'module',
          calls: 0,
          answer: 'receipt',
          ...common,
        },
        { kind: 'client-source-file', config: target, file, outcome: 'dirty' },
      ]).profile,
    ).filter((row) => !row.key.includes('.resource.'));
  };
  const before = values(first, query, 'import');
  const route = {
    mode: 'disk',
    suite: 'imports-source',
    step: 'repair',
    lane: 'source',
  } as const;
  for (const after of [
    values(second, query, 'import'),
    values(first, other, 'import'),
    values(first, query, 'require'),
  ]) {
    expect(after.filter((m) => !m.file)).toEqual(before.filter((m) => !m.file));
    const row = new PerformanceGate().judge(route, [{ before, after }]);
    const increases = row.changes.filter(
      (change) => change.direction === 'increase',
    );
    expect(increases).toContainEqual(
      expect.objectContaining({
        key: 'local.resolution.runtime.query.typescript-calls',
        target,
        delta: 1,
      }),
    );
    expect(increases).toContainEqual(
      expect.objectContaining({
        key: 'local.callback.module.query.lookups',
        target,
        delta: 1,
      }),
    );
    expect(
      increases.some((change) => change.key.endsWith('.query.calls')),
    ).toBe(false);
    expect(
      increases.some((change) => change.key === 'local.source.file.dirty'),
    ).toBe(after.some((m) => m.file === second));
    expect(
      row.changes.filter((change) => change.direction === 'decrease'),
    ).toHaveLength(increases.length);
  }
  const gate = new PerformanceGate({
    version: 1,
    rules: [
      {
        key: 'local.resolution.runtime.query.typescript-calls',
        unit: 'count',
        target,
        file: second,
        query,
        resolutionMode: 'import',
        absolute: 1,
        relative: 0,
      },
    ],
  });
  const changes = gate.judge(route, [
    { before, after: values(second, query, 'import') },
  ]).changes;
  gate.checkRules();
  expect(
    changes.filter((change) => change.key.endsWith('.query.typescript-calls')),
  ).toMatchObject([
    { file: first, query, resolutionMode: 'import', direction: 'decrease' },
  ]);
});

const epoch = {
  kind: 'epoch-validation',
  epoch: 1,
  revision: 7,
  replay: 2,
  entries: 5,
  visited: 5,
  hits: 0,
  outcome: 'stable',
  durationUs: 10,
} as const;

it('separates scope hits, repeated visits, and work on a new revision', () => {
  const runtime = {
    kind: 'runtime-collection',
    config: 'a/tsconfig.json',
    hit: false,
    fileSlots: 4,
    directEvidence: 2,
    preparationHits: 1,
    preparationMisses: 3,
    dependencies: 3,
    outcome: 'completed',
    durationUs: 14,
  } as const;
  const step = sample([
    epoch,
    { ...epoch, replay: 3, visited: 2, hits: 1, outcome: 'failed' },
    { ...epoch, revision: 8 },
    { ...epoch, revision: 8, visited: 0, outcome: 'reused' },
    runtime,
    { ...runtime, config: 'b/tsconfig.json' },
    {
      ...runtime,
      hit: true,
      fileSlots: 0,
      directEvidence: 0,
      preparationHits: 0,
      preparationMisses: 0,
    },
  ]);
  const rows = profileMetrics(step.profile);
  expect(rows).toContainEqual({
    key: 'local.runtime.file-slots',
    unit: 'count',
    value: 4,
    target: 'a/tsconfig.json',
  });
  const totals = rows.filter((metric) => metric.target === undefined);
  const values = Object.fromEntries(
    totals.map(({ key, value }) => [key, value]),
  );
  expect(values).toMatchObject({
    'local.epoch.calls': 4,
    'local.epoch.repeated': 2,
    'local.epoch.visited': 12,
    'local.epoch.repeat-visits': 2,
    'local.epoch.revisit.calls': 2,
    'local.epoch.revisit.visited': 7,
    'local.epoch.revisit.checks': 6,
    'local.epoch.revisit.duration': 20,
    'local.epoch.revalidation.checks': 11,
    'local.runtime.collections': 2,
    'local.runtime.hits': 1,
    'local.runtime.direct-evidence': 4,
    'local.runtime.file-slots': 8,
  });
  expect(
    isCostMetric(totals.find((row) => row.key === 'local.runtime.hits')!),
  ).toBe(false);
  expect(
    isCostMetric(
      totals.find((row) => row.key === 'local.epoch.repeat-visits')!,
    ),
  ).toBe(true);
  expect(() =>
    profileMetrics(sample([{ ...runtime, hit: true }]).profile),
  ).toThrow(/hit includes collection/u);
  step.profile.incremental.local.events.pop();
  expect(() => performanceMetrics(step)).toThrow(
    /inconsistent local work counts/u,
  );
});

it('charges command admission independently of later validation and rejects dropped observations', () => {
  const event = {
    kind: 'command-inputs',
    visited: 9,
    listings: 2,
    changes: 1,
    durationUs: 7,
  } as const;
  const step = sample([event]);
  const values = performanceMetrics(step).filter(({ key }) =>
    key.includes('admission.'),
  );
  expect(
    Object.fromEntries(values.map(({ key, value }) => [key, value])),
  ).toMatchObject({
    'local.admission.inputs.calls': 1,
    'local.admission.inputs.visited': 9,
    'local.admission.listings.checks': 2,
    'local.admission.changes': 1,
    'local.admission.inputs.duration': 7,
  });
  expect(values.filter(isCostMetric).map(({ key }) => key)).not.toContain(
    'local.admission.changes',
  );
  step.profile.incremental.local.events.pop();
  expect(() => performanceMetrics(step)).toThrow(
    /inconsistent local work counts/u,
  );
});

it('reports a revision-only change and charges extra traversals even when totals cancel', () => {
  const route = {
    mode: 'disk',
    suite: 'runtime-graph',
    lane: 'graph',
    step: 'console-log',
  } as const;
  const measure = (...events: IncrementalEvent[]) =>
    profileMetrics(sample(events).profile).filter(({ key }) =>
      key.includes('.epoch.'),
    );
  const pass = { ...epoch, replay: 3, durationUs: 500_000 };
  const before = measure(epoch, { ...pass, revision: 8 });
  const after = measure(epoch, pass);
  const gate = new PerformanceGate();
  const result = gate.judge(route, [{ before, after }]);
  expect(result.changes).toEqual([]);
  expect(result.sameRevisionChanges).toMatchObject([
    { key: 'local.epoch.repeat-duration', delta: 500_000 },
    { key: 'local.epoch.repeat-visits', samples: [[0, 5]] },
    { key: 'local.epoch.repeated', delta: 1 },
  ]);
  const key = 'local.epoch.repeat-visits';
  const explicit = new PerformanceGate({
    version: 1,
    rules: [{ key, unit: 'count', absolute: 0, relative: 0 }],
  });
  expect(explicit.judge(route, [{ before, after }]).changes).toMatchObject([
    { key, delta: 5, direction: 'increase' },
  ]);
  explicit.checkRules();

  const partial = {
    ...pass,
    revision: 8,
    visited: 2,
    hits: 1,
    outcome: 'failed',
  } as const;
  const moved = gate.judge(route, [
    {
      before: measure(epoch, { ...partial, epoch: 4 }),
      after: measure(epoch, partial),
    },
  ]);
  expect(moved.changes).toMatchObject([
    { key: 'local.epoch.revisit.calls', delta: 1 },
    { key: 'local.epoch.revisit.checks', delta: 1 },
    { key: 'local.epoch.revisit.duration', delta: 500_000 },
    { key: 'local.epoch.revisit.visited', delta: 2 },
  ]);
  const hit = { ...epoch, visited: 0, outcome: 'reused' } as const;
  expect(measure(hit, pass, hit).some((m) => m.key.includes('.revisit.'))).toBe(
    false,
  );
});

it('retains historical recordings for structural checks and refuses incomplete timing or I/O evidence', () => {
  const step = sample();
  const old = structuredClone(step);
  delete old.capture;
  delete old.profile.performance;
  delete old.profile.incremental.local.workCounts;
  delete old.profile.incremental.local.usage;
  const historical = stepRecord.parse(old);
  expect(historical.profile.tasks).toEqual(step.profile.tasks);
  expect(() => performanceMetrics(historical)).toThrow(
    /missing command capture/u,
  );
  expect(() => profileMetrics(historical.profile)).toThrow(
    /missing performance evidence/u,
  );

  step.capture!.firstResultUs = 7;
  expect(() => performanceMetrics(step)).toThrow(/first result/u);
  step.capture!.firstResultUs = 85;
  const evidence = step.profile.performance!;
  evidence.workDetail = 'partial';
  expect(() => performanceMetrics(step)).toThrow(/partial work/u);
  evidence.workDetail = 'complete';
  delete evidence.counters['snapshot.read-block.bytes'];
  expect(() => performanceMetrics(step)).toThrow(
    /missing snapshot.read-block.bytes/u,
  );
});

it('counts a failed main reply and keeps the trace reply and timing frames separate', () => {
  const step = sample([
    {
      kind: 'client-summary',
      mode: 'cold',
      ipcCalls: 2,
      ipcBytes: 46,
      queueUs: 7,
      workUs: 13,
      codecUs: 5,
      ipcUs: 8,
      analysisUs: 1,
      connectUs: 2,
      bindUs: 3,
    },
  ]);
  step.mode = 'daemon';
  const { profile } = step;
  profile.incremental.daemonStatus = 'received';
  profile.incremental.daemon = new IncrementalTrace(
    randomUUID(),
    process.cwd(),
  ).drain(127);
  function rpc(request: string, reply: string, bytes: number) {
    return {
      [`${request}.${reply === 'failed' ? 'failed' : 'success'}`]: 1,
      [`${request}.frames`]: 1,
      [`${request}.bytes`]: 5,
      [`${request}.roundtrip`]: 27,
      [`${request}.encode`]: 1,
      [`${reply}.frames`]: 1,
      [`${reply}.bytes`]: bytes,
      [`${reply}.decode`]: 1,
      'response-timing.frames': 1,
      'response-timing.bytes': 100,
      'response-timing.decode': 1,
      [`${request}.server.decode`]: 1,
      [`${request}.server.work`]: 4,
      [`${request}.server.encode`]: 2,
    };
  }
  profile.ipc = [
    rpc('acquire', 'admitted', 11),
    {
      ...rpc('prepare', 'failed', 25),
      'prepare.server.decode': 1,
      'prepare.reply.work': 13,
      'prepare.server.work': 16,
    },
    {
      ...rpc('end-command', 'command-ended', 400),
      'end-command.reply.work': 19,
    },
  ];
  const rows = performanceMetrics(step);
  expect(
    Object.fromEntries(rows.map(({ key, value }) => [key, value])),
  ).toMatchObject({
    'ipc.calls': 2,
    'ipc.prepare.bytes': 30,
    'ipc.prepare.request.bytes': 5,
    'ipc.prepare.reply.bytes': 25,
    'ipc.prepare.server.work': 16,
    'ipc.prepare.reply.decode': 1,
    'ipc.bytes': 46,
    'ipc.work': 13,
    'ipc.queue': 7,
    'ipc.end-command.bytes': 405,
    'ipc.end-command.work': 19,
    'ipc.response-timing.bytes': 300,
    'ipc.response-timing.decode': 3,
    'daemon.resource.resident-cache': 127,
  });
  delete profile.ipc[1]!['prepare.server.work'];
  expect(() => performanceMetrics(step)).toThrow(
    /missing IPC measurement prepare.server.work/u,
  );
  profile.ipc[1]!['prepare.server.work'] = 16;
  delete profile.ipc[1]!['prepare.reply.work'];
  expect(() => performanceMetrics(step)).toThrow(
    /missing IPC measurement prepare.reply.work/u,
  );
});

it('requires a matching cancelled request and an aborted lease when no Memo ran', () => {
  const request = randomUUID();
  const config = 'limina.config.mjs';
  const step = sample([
    { kind: 'limina-config', config, outcome: 'loaded', durationUs: 1 },
    { kind: 'client-request', request, rule: 'graph:routes' },
    { kind: 'client-delivery', request, delivery: 'failed', rpcUs: 8 },
    { kind: 'client-callback', request, outcome: 'omitted' },
    {
      kind: 'client-summary',
      mode: 'warm',
      ipcCalls: 1,
      ipcBytes: 17,
      ipcUs: 8,
      workUs: 0,
      codecUs: 2,
      analysisUs: 0,
      bindUs: 0,
      queueUs: 0,
      connectUs: 0,
    },
  ]);
  const { profile } = step;
  const invocation = profile.invocation.id;
  profile.invocation.result = 'failed';
  const daemon = new IncrementalTrace(randomUUID(), process.cwd());
  const state = { version: 0, generation: 1 };
  daemon.emit({
    kind: 'command-admitted',
    invocation,
    ...state,
    history: 'start',
    queueUs: 0,
  });
  daemon.emit({
    kind: 'workspace-inputs',
    config,
    files: [config],
    cache: true,
  });
  daemon.emit({
    kind: 'workspace-bound',
    ...state,
    reset: false,
    force: false,
    capabilities: [],
  });
  daemon.emit({ kind: 'command-aborted', version: 0, files: [] });
  daemon.emit({
    kind: 'command-ended',
    invocation,
    ...state,
    publishRequested: false,
  });
  profile.incremental.daemonStatus = 'received';
  profile.incremental.daemon = daemon.drain(0);
  const transport = (suffix: string, unit: string, value: number) => ({
    key: `daemon.ipc.request-governance-task.${suffix}`,
    scope: ['daemon-request', request],
    unit,
    value,
  });
  const parsed = traceProfile.parse({
    ...profile,
    metrics: [
      transport('cancelled', 'calls', 1),
      transport('bytes', 'bytes', 17),
      transport('encode', 'us', 2),
      transport('frames', 'calls', 1),
    ],
  });
  const check = () => new TraceHistory().checkProfile(parsed);
  expect(check()).toMatchObject({
    requests: [],
    cancelled: [{ request, rule: 'graph:routes' }],
  });
  expect(() =>
    new TraceHistory().check({
      ...step,
      mode: 'daemon',
      profile: parsed,
      verdict: { ...step.verdict, exit: 1 },
    }),
  ).toThrow(/aborted command/u);
  parsed.cancelledGovernance = [randomUUID()];
  expect(check).toThrow(/unknown cancelled request/u);
  delete parsed.cancelledGovernance;
  expect(check).toThrow(/unpaired request IDs/u);
  parsed.cancelledGovernance = [request];
  parsed.invocation.result = 'passed';
  expect(check).toThrow(/without a failed command/u);
});
