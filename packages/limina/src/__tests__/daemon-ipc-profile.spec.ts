import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import {
  ClientGovernanceCollector,
  runWithClientGovernanceCollector,
} from '../application/analysis/daemon-governance-profile';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import { DaemonComputeClient } from '../daemon/compute-client';
import { prepareReply } from '../daemon/ipc-profile';
import {
  frameMeasurement,
  type Message,
  messages,
  send,
} from '../daemon/protocol';
import { DaemonTelemetryCollector } from '../daemon/telemetry';
import { withExecutionTaskContext } from '../execution/task-context';
import { taskId } from '../execution/tasks';
import { DaemonComputeDisconnectedError } from '../preflight/daemon-bridge';
import { encodeAnalysisProfile } from '../profiling/report-schema';

async function openChannel(telemetry?: DaemonTelemetryCollector) {
  const connected = Promise.withResolvers<Socket>();
  const server = createServer(connected.resolve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener.');
  const socket = createConnection(address.port, address.address);
  const peer = await connected.promise;
  const input = messages(peer);
  const abort = new AbortController();
  const client = new DaemonComputeClient(
    socket,
    messages(socket),
    abort.signal,
    telemetry,
  );
  const validate = () =>
    client.validateInputs({ mode: 'graph', snapshotId: 'private-snapshot' });
  const nextMessage = async () => {
    const frame = await input.next();
    if (frame.done) throw new Error('Unexpected daemon channel close.');
    return frame.value;
  };
  const next = async () => {
    const frame = await nextMessage();
    if (frame.kind !== 'validate-inputs')
      throw new Error('Expected validation request.');
    return frame;
  };
  return {
    abort,
    client,
    peer,
    next,
    nextMessage,
    validate,
    close() {
      client.close();
      peer.destroy();
      server.close();
    },
  };
}

it('joins out-of-order batches to request timings without exposing validation paths', async () => {
  const { client, close, validate, peer, next } = await openChannel();
  const observer = new AnalysisObserver('limina check', performance.now());
  try {
    const replay = new EpochInputReplay();
    const select = (scopeId: string) =>
      client.validateInputs(
        { mode: 'selected', snapshotId: 'private-snapshot', scopeId },
        replay,
      );
    const results = runWithProfile(observer, () =>
      Promise.allSettled([validate(), select('a'), select('b')]),
    );
    const first = await next();
    const second = await next();
    const trace = prepareReply(peer, second);
    trace.profile?.metric(
      'daemon.execution.replay.unique',
      ['invocation'],
      'items',
      9,
    );
    trace.profile?.metric(
      'daemon.execution.private/path',
      ['invocation'],
      'items',
      3,
    );
    trace.reply({
      kind: 'validate-inputs-result',
      id: second.id,
      responses: [{ ok: false, driftPath: 'private/path' }, { ok: true }],
    });
    send(peer, {
      kind: 'response-timing',
      id: second.id,
      workUs: 999,
      encodeUs: 10,
      decodeUs: 4,
      metrics: [],
    });
    prepareReply(peer, first).reply({
      kind: 'failed',
      id: first.id,
      message: 'private-failure',
    });
    expect(await results).toMatchObject([
      { status: 'rejected' },
      { status: 'fulfilled', value: { ok: false, driftPath: 'private/path' } },
      { status: 'fulfilled', value: { ok: true } },
    ]);
    observer.stop(false);
    const snapshot = observer.snapshot();
    expect(encodeAnalysisProfile(snapshot)).not.toMatch(/private/);
    const metrics = (id?: string) =>
      Object.fromEntries(
        snapshot.metrics
          .filter((m) => m.scope[1] === id)
          .map((m) => [m.key, m.value]),
      );
    expect(metrics(first.id)).toMatchObject({
      'daemon.ipc.validate-inputs.failed': 1,
      'daemon.ipc.failed.frames': 1,
    });
    expect(metrics(first.id)).not.toHaveProperty([
      'daemon.execution.replay.unique',
    ]);
    expect(metrics(second.id)).toMatchObject({
      'daemon.ipc.validate-inputs.queue': expect.any(Number),
      'daemon.ipc.validate-inputs.merged': 1,
      'daemon.ipc.validate-inputs.rejected.drift': 1,
      'daemon.ipc.validate-inputs.server.encode': expect.any(Number),
      'daemon.ipc.validate-inputs.server.decode': expect.any(Number),
      'daemon.ipc.validate-inputs.server.work': expect.any(Number),
      'daemon.ipc.validate-inputs.unattributed': expect.any(Number),
      'daemon.execution.replay.unique': 9,
    });
    expect(metrics()).toMatchObject({
      'daemon.ipc.validate-inputs.targets': 3,
      'daemon.ipc.validate-inputs.batches': 2,
      'daemon.ipc.response-timing.frames': 2,
    });
    expect(snapshot.work).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: ['daemon-request', first.id],
          end: 'failed',
        }),
        expect.objectContaining({
          scope: ['daemon-request', second.id],
          end: 'performed',
        }),
      ]),
    );
  } finally {
    close();
  }
});

it.each([
  ['graph:check', 'graph'],
  ['step:0:task:source:check', 'source'],
  ['step:12:task:proof:check', 'proof'],
] as const)(
  'reconciles profiled RPCs with task %s to the microsecond',
  async (id, domain) => {
    const telemetry = new DaemonTelemetryCollector({
      connectDurationMs: 0,
      spawned: false,
    });
    const collector = new ClientGovernanceCollector();
    const observer = new AnalysisObserver('limina check', performance.now());
    const { close, validate, peer, next } = await openChannel(telemetry);
    const task = taskId(id);
    try {
      const pending = runWithProfile(observer, () =>
        runWithClientGovernanceCollector(collector, () =>
          withExecutionTaskContext(task, validate),
        ),
      );
      const request = await next();
      prepareReply(peer, request).reply({
        kind: 'validate-inputs-result',
        id: request.id,
        responses: [{ ok: true }],
      });
      await pending;
      observer.stop(true);
      const summary = telemetry.snapshot().tasks.get(task)!;
      expect(summary.calls).toBe(1);
      expect(collector.snapshot().domains).toMatchObject([
        {
          domain,
          rpc: {
            calls: summary.calls,
            bytes: summary.bytes,
            serverWorkUs: Math.round(summary.workDurationMs * 1000),
            estimatedOverheadUs: Math.round(summary.ipcDurationMs * 1000),
          },
        },
      ]);
    } finally {
      close();
    }
  },
);

it('distinguishes an unprofiled exchange, foreground fallback and cancellation before a reply', async () => {
  const { abort, close, validate, peer, next } = await openChannel();
  const observer = new AnalysisObserver('limina check', performance.now());
  try {
    const plain = validate();
    const first = await next();
    expect(first).not.toHaveProperty('trace');
    prepareReply(peer, first).reply({
      kind: 'validate-inputs-result',
      id: first.id,
      responses: [{ ok: true }],
    });
    await expect(plain).resolves.toEqual({ ok: true });
    const fallback = runWithProfile(observer, validate);
    const second = await next();
    prepareReply(peer, second).reply({
      kind: 'foreground-required',
      id: second.id,
    });
    await expect(fallback).rejects.toBeInstanceOf(
      DaemonComputeDisconnectedError,
    );
    const pending = runWithProfile(observer, validate);
    const third = await next();
    abort.abort();
    await expect(pending).rejects.toBeInstanceOf(
      DaemonComputeDisconnectedError,
    );
    observer.stop(false);
    const { metrics, work } = observer.snapshot();
    expect(work).toContainEqual(
      expect.objectContaining({
        scope: ['daemon-request', third.id],
        end: 'cancelled',
      }),
    );
    expect(metrics.some((row) => row.scope[1] === first.id)).toBe(false);
    expect(
      metrics.some(
        (row) => row.scope[1] === third.id && row.key.includes('.server.'),
      ),
    ).toBe(false);
    expect(metrics).toContainEqual(
      expect.objectContaining({
        scope: ['daemon-request', second.id],
        key: 'daemon.ipc.validate-inputs.fallback',
        value: 1,
      }),
    );
  } finally {
    close();
  }
});

it.each([
  [{ kind: 'failed', message: 'compute' }, 'DaemonComputeExecutionError'],
  [
    { kind: 'failed', message: 'drift', driftPath: 'input.ts' },
    'AnalysisInputDriftError',
  ],
  [
    {
      kind: 'failed',
      message: 'issues',
      structuredIssues: [
        { code: 'LIMINA_GRAPH_PREPARE_FAILED', title: 'Invalid graph' },
      ],
    },
    'LiminaStructuredError',
  ],
  [{ kind: 'foreground-required' }, 'DaemonComputeDisconnectedError'],
  [{ kind: 'finish-approved' }, 'DaemonComputeDisconnectedError'],
] as const)(
  'charges a rejected %j reply to its run and task exactly once',
  async (response, name) => {
    const telemetry = new DaemonTelemetryCollector({
      connectDurationMs: 0,
      spawned: false,
    });
    const { close, validate, peer, next } = await openChannel(telemetry);
    const task = taskId('step:1:task:source:check');
    try {
      const pending = withExecutionTaskContext(task, validate);
      const request = await next();
      expect(request).not.toHaveProperty('trace');
      const reply: Message = {
        ...response,
        id: request.id,
        serverTiming: { decodeUs: 1234, workUs: 5678 },
      };
      send(peer, reply);
      await expect(pending).rejects.toMatchObject({ name });
      const bytes =
        frameMeasurement(request)!.bytes + frameMeasurement(reply)!.bytes;
      const { run, tasks } = telemetry.snapshot();
      expect(run).toMatchObject({
        ipcCalls: 1,
        ipcBytes: bytes,
        workDurationMs: 5.678,
      });
      expect(run.ipcCodecDurationMs).toBeGreaterThanOrEqual(1.234);
      expect(tasks.get(task)).toMatchObject({
        calls: 1,
        bytes,
        workDurationMs: 5.678,
        codecDurationMs: run.ipcCodecDurationMs,
        ipcDurationMs: run.ipcDurationMs,
      });
    } finally {
      close();
    }
  },
);

it.each(['abort', 'disconnect'])(
  'counts only a sent request on %s before its reply',
  async (reason) => {
    const telemetry = new DaemonTelemetryCollector({
      connectDurationMs: 0,
      spawned: false,
    });
    const { abort, close, validate, peer, next } = await openChannel(telemetry);
    try {
      const pending = validate();
      const request = await next();
      if (reason === 'abort') abort.abort();
      else peer.end();
      await expect(pending).rejects.toBeInstanceOf(
        DaemonComputeDisconnectedError,
      );
      expect(telemetry.snapshot().run).toMatchObject({
        ipcCalls: 1,
        ipcBytes: frameMeasurement(request)!.bytes,
        workDurationMs: 0,
      });
    } finally {
      close();
    }
  },
);

it('rejects raw identifiers in a daemon request profile scope', () => {
  const observer = new AnalysisObserver('limina check', performance.now());
  observer.metric(
    'daemon.ipc.acquire.frames',
    ['daemon-request', 'private-value'],
    'calls',
    1,
  );
  observer.stop(true);
  expect(() => encodeAnalysisProfile(observer.snapshot())).toThrow();
});

it('records lightweight daemon telemetry with per-task attribution and non-overlapping IPC intervals without trace', async () => {
  const telemetry = new DaemonTelemetryCollector({
    connectDurationMs: 1.5,
    spawnDurationMs: 30,
    spawned: true,
  });
  const { client, close, peer, nextMessage } = await openChannel(telemetry);
  const sourceTaskId = taskId('step:1:task:source:check');
  try {
    const acquirePromise = client.acquire();
    const acquireMessage = await nextMessage();
    expect(acquireMessage.kind).toBe('acquire');
    expect(acquireMessage).not.toHaveProperty('trace');
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (acquireMessage.kind === 'acquire') {
      prepareReply(peer, acquireMessage).reply({
        id: acquireMessage.id,
        kind: 'admitted',
      });
    }
    await acquirePromise;
    telemetry.recordQueue(25);
    telemetry.recordBind(12, {
      changedFiles: 2,
      durationMs: 10,
      mode: 'incremental',
      rebuiltProjects: 1,
      reusedProjects: 4,
      totalProjects: 5,
    });

    const taskPromise = withExecutionTaskContext(sourceTaskId, () =>
      Promise.all([
        client.requestGovernanceTask({
          cache: true,
          checkId: 'check-1',
          dependencies: ['source-routes'],
          requestId: 'req-1',
          subtaskId: 'source:routes',
          taskId: 'source:check',
        }),
        client.requestGovernanceTask({
          cache: true,
          checkId: 'check-1',
          dependencies: ['source-tsconfig-scope'],
          requestId: 'req-2',
          subtaskId: 'source:tsconfig-scope',
          taskId: 'source:check',
        }),
      ]),
    );
    const [firstMessage, secondMessage] = [
      await nextMessage(),
      await nextMessage(),
    ];
    expect(firstMessage).not.toHaveProperty('trace');
    expect(secondMessage).not.toHaveProperty('trace');
    if (firstMessage.kind === 'request-governance-task') {
      prepareReply(peer, firstMessage).reply({
        id: firstMessage.id,
        kind: 'governance-task-skip',
        response: {
          dataVersion: 'v1',
          kind: 'skip',
          summary: { checks: 3 },
          versions: [{ commitId: 1, kind: 'source-routes' }],
        },
      });
    }
    if (secondMessage.kind === 'request-governance-task') {
      prepareReply(peer, secondMessage).reply({
        id: secondMessage.id,
        kind: 'governance-task-execute',
        response: {
          dataVersion: 'v1',
          kind: 'execute',
          payload: { ok: true },
          versions: [{ commitId: 1, kind: 'source-tsconfig-scope' }],
        },
      });
    }
    await taskPromise;

    const snapshot = telemetry.snapshot();
    expect(snapshot.run).toMatchObject({
      analysisDurationMs: 10,
      analysisMode: 'incremental',
      bindDurationMs: 12,
      changedFiles: 2,
      connectDurationMs: 1.5,
      ipcCalls: 3,
      queueDurationMs: 25,
      rebuiltProjects: 1,
      reusedProjects: 4,
      spawnDurationMs: 30,
      spawned: true,
      totalProjects: 5,
    });
    // Queue waiting must not enter run IPC. Only the two task requests
    // contribute intervals; compare their measured durations, not wall time.
    expect(snapshot.run.ipcDurationMs).toBe(
      snapshot.tasks.get(sourceTaskId)?.ipcDurationMs,
    );
    expect(snapshot.run.ipcBytes).toBeGreaterThan(0);

    const taskDaemon = snapshot.tasks.get(sourceTaskId);
    expect(taskDaemon).toMatchObject({
      cachedRules: 1,
      calls: 2,
      totalRules: 2,
    });
    expect(taskDaemon!.bytes).toBeGreaterThan(0);
    expect(taskDaemon!.ipcDurationMs).toBeGreaterThanOrEqual(0);
    expect(taskDaemon!.workDurationMs).toBeGreaterThanOrEqual(0);
  } finally {
    close();
  }
});

it('excludes queue waiting and unions overlapping RPC intervals', () => {
  const telemetry = new DaemonTelemetryCollector({
    connectDurationMs: 0,
    spawned: false,
  });
  const task = taskId('step:1:task:source:check');
  telemetry.recordQueue(25);
  telemetry.recordRpc({
    bytes: 10,
    codecUs: 0,
    requestKind: 'acquire',
    interval: [0, 25_000],
    serverWorkUs: 0,
  });
  for (const [offset, duration, work] of [
    [30, 12, 2000],
    [36, 12, 3000],
  ] as const) {
    telemetry.recordRpc({
      bytes: 10,
      codecUs: 0,
      requestKind: 'request-governance-task',
      interval: [offset * 1000, (offset + duration) * 1000],
      serverWorkUs: work,
      taskId: task,
    });
  }

  const snapshot = telemetry.snapshot();
  expect(snapshot.run).toMatchObject({
    ipcCalls: 3,
    ipcDurationMs: 13,
    queueDurationMs: 25,
    workDurationMs: 5,
  });
  expect(snapshot.tasks.get(task)).toMatchObject({
    calls: 2,
    ipcDurationMs: 13,
    workDurationMs: 5,
  });
});
