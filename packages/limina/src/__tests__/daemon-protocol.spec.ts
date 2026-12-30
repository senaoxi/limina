import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serialize } from 'node:v8';
import { expect, it, vi } from 'vitest';
import {
  ClientGovernanceCollector,
  createBoundedList,
  DaemonGovernanceCollector,
  type DaemonGovernanceProfile,
  runWithClientGovernanceCollector,
} from '../application/analysis/daemon-governance-profile';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import { DaemonComputeClient } from '../daemon/compute-client';
import type { VerifyExecutionInput } from '../daemon/compute-snapshot';
import {
  callerIdentity,
  clientRuntimeHello,
  daemonEntry,
  endpoint,
  newToken,
  protocol,
  readOwner,
} from '../daemon/endpoint';
import {
  frameMeasurement,
  maxFrameBytes,
  type Message,
  messages,
  send,
} from '../daemon/protocol';
import {
  DaemonComputeDisconnectedError,
  DaemonGovernanceAbortedError,
} from '../preflight/daemon-bridge';
import { createFixturePathResolver } from './helpers/path';

function frame(message: Message): Buffer {
  const bytes = serialize(message);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

async function* split(bytes: Buffer, sizes: number[]) {
  let offset = 0;
  for (const size of sizes) {
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
  yield bytes.subarray(offset);
}

it.each(['NODE_OPTIONS', 'NODE_ENV', 'LIMINA_WORKFLOW'])(
  'keeps semantic runtime variable %s in clientRuntimeHello while isolating unrelated session variables in callerIdentity',
  (key) => {
    try {
      vi.stubEnv('CODEX_TOOL_CALL_ID', 'first');
      vi.stubEnv('CODEX_TOOL_INPUT', 'first');
      vi.stubEnv('TERM_SESSION_ID', 'first');
      const initialRuntime = clientRuntimeHello();
      const initialCaller = callerIdentity(process.cwd());
      vi.stubEnv('CODEX_TOOL_CALL_ID', 'second');
      vi.stubEnv('CODEX_TOOL_INPUT', 'second');
      vi.stubEnv('TERM_SESSION_ID', 'second');
      vi.stubEnv(
        'PATH',
        [path.resolve('extra-bin'), process.env.PATH ?? ''].join(
          path.delimiter,
        ),
      );
      expect(clientRuntimeHello().envDigest).toBe(initialRuntime.envDigest);
      expect(callerIdentity(process.cwd()).resolution).toBe(
        initialCaller.resolution,
      );
      expect(callerIdentity(process.cwd()).environment).not.toBe(
        initialCaller.environment,
      );
      vi.stubEnv(key, `${process.env[key] ?? ''}-changed`);
      expect(clientRuntimeHello().envDigest).not.toBe(initialRuntime.envDigest);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it('decodes split headers, partial bodies and coalesced frames in order', async () => {
  const rows: Message[] = [
    { kind: 'ready' },
    { id: 'a', kind: 'admitted' },
    { kind: 'status', status: { data: 'x'.repeat(512 * 1024) } },
    { kind: 'stopped' },
  ];
  const wire = Buffer.concat(rows.map(frame));
  const fragments = split(wire, [
    1,
    2,
    1,
    3,
    19,
    ...Array.from({ length: 256 }, () => 1024),
  ]);
  const concat = vi.spyOn(Buffer, 'concat');
  try {
    const input = messages(fragments);
    const decoded: Message[] = [];
    for (const _row of rows) {
      const frame = await input.next();
      if (!frame.done) decoded.push(frame.value);
    }
    const end = await input.next();
    const prefixCopies = concat.mock.calls.length;
    expect(decoded).toEqual(rows);
    expect(decoded.map((row) => frameMeasurement(row)?.bytes)).toEqual(
      rows.map((row) => frame(row).length),
    );
    expect(end.done).toBe(true);
    expect(prefixCopies).toBe(0);
  } finally {
    concat.mockRestore();
  }
});

it.each([0, maxFrameBytes + 1])(
  'rejects invalid length %d before decoding a payload',
  async (length) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    const input = messages(split(header, [1]));
    await expect(input.next()).rejects.toThrow('Invalid daemon frame length');
  },
);

it.each([2, 5])('rejects a truncated frame after %d bytes', async (length) => {
  const partial = frame({ kind: 'ready' }).subarray(0, length);
  const input = messages(split(partial, [1]));
  await expect(input.next()).rejects.toThrow('Truncated daemon frame');
});

it('holds command admission until disconnect and skips a cancelled waiter', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-admit-'));
  const location = endpoint(root);
  const entry = daemonEntry()!;
  const runtime = clientRuntimeHello();
  const server = spawn(entry.command, [...entry.args, location.root], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(server, 'close');
  const sockets = new Set<Socket>();
  const open = async (
    operation: 'compute' | 'status' | 'stop',
    version = protocol,
    workspace = location.root,
  ) => {
    const socket = createConnection(
      location.address(readOwner(location)!.token),
    );
    sockets.add(socket);
    const input = messages(socket);
    send(socket, {
      kind: 'hello',
      operation,
      caller: callerIdentity(location.root),
      runtime,
      root: workspace,
      protocol: version,
    });
    const response = await input.next();
    return { socket, input, message: response.value as Message };
  };
  const request = async (id: string) => {
    const channel = await open('compute');
    expect(channel.message).toEqual({ kind: 'ready' });
    send(channel.socket, { kind: 'acquire', id });
    return channel;
  };
  const status = async () => {
    const channel = await open('status');
    channel.socket.destroy();
    if (channel.message.kind !== 'status')
      throw new Error('Missing queue status.');
    return channel.message.status;
  };
  try {
    const started = await Promise.race([once(server, 'message'), closed]);
    expect(started[0]).toBe('ready');
    expect((await open('compute', protocol - 1)).message.kind).toBe(
      'incompatible',
    );
    expect((await open('stop', protocol - 1)).message.kind).toBe(
      'incompatible',
    );
    expect(
      (await open('stop', protocol, path.dirname(location.root))).message.kind,
    ).toBe('incompatible');
    const first = await request('first');
    expect((await first.input.next()).value).toEqual({
      kind: 'admitted',
      id: 'first',
    });
    const cancelled = await request('cancelled');
    const last = await request('last');
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({
        active: true,
        queued: 2,
        requests: 1,
      });
    });
    cancelled.socket.destroy();
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({
        active: true,
        queued: 1,
        requests: 1,
      });
    });
    first.socket.end();
    expect((await last.input.next()).value).toEqual({
      kind: 'admitted',
      id: 'last',
    });
    expect(await status()).toMatchObject({
      active: true,
      queued: 0,
      requests: 2,
    });
    const stale = await request('stale');
    await vi.waitFor(async () => {
      expect(await status()).toMatchObject({ queued: 1 });
    });
    mkdirSync(path.join(location.root, 'node_modules', 'limina'), {
      recursive: true,
    });
    last.socket.end();
    expect((await stale.input.next()).value).toMatchObject({ kind: 'failed' });
    stale.socket.destroy();
    await closed;
  } finally {
    for (const socket of sockets) socket.destroy();
    server.kill();
    await closed;
    const owner = readOwner(location);
    if (owner !== undefined && owner.pid === server.pid) {
      if (process.platform !== 'win32')
        rmSync(location.address(owner.token), { force: true });
      rmSync(location.file, { force: true });
    }
    rmSync(`${location.file}.exit`, { force: true });
    rmSync(location.root, { recursive: true, force: true });
  }
});

async function openComputeClient() {
  const root = mkdtempSync(path.join(tmpdir(), 'limina-validation-'));
  const address = endpoint(root).address(newToken());
  const server = createServer();
  const connected = Promise.withResolvers<Socket>();
  server.once('connection', connected.resolve);
  server.listen(address);
  await once(server, 'listening');
  const socket = createConnection(address);
  const peer = await connected.promise;
  const wire = messages(peer);
  const client = new DaemonComputeClient(
    socket,
    messages(socket),
    new AbortController().signal,
  );
  return {
    client,
    peer,
    wire,
    socket,
    close() {
      client.close();
      peer.destroy();
      server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it('preserves the closing reply when its optional governance profile cannot be encoded', async () => {
  const { wire, close, socket } = await openComputeClient();
  try {
    const profile = new DaemonGovernanceCollector(process.cwd()).snapshot();
    const uncloneable = { ...profile, callback: () => true };
    const serverTiming = { workUs: 42, decodeUs: 3 };
    const response = {
      kind: 'command-ended' as const,
      id: 'closing',
      serverTiming,
      daemonProfile: uncloneable,
    };
    send(socket, response);
    expect((await wire.next()).value).toEqual({
      kind: 'command-ended',
      id: 'closing',
      serverTiming,
    });
  } finally {
    close();
  }
});

it('pairs independent project verdicts by request ID and keeps paged reads separate from receipts', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  try {
    const request = {
      checkId: 'source',
      taskId: 'source:check',
      subtaskId: 'source:import-authority',
      dependencies: [
        'source-import-policy',
        'source-project-context',
        'source-project-facts',
      ],
      graphVersion: 1,
      cache: true,
    } as const;
    const file = createFixturePathResolver(tmpdir());
    const a = file('a', 'tsconfig.json');
    const b = file('b', 'tsconfig.json');
    const first = client.requestGovernanceTask({
      ...request,
      requestId: 'R6',
      target: a,
    });
    const second = client.requestGovernanceTask({
      ...request,
      requestId: 'R7',
      target: b,
    });
    for (const [id, target] of [
      ['R6', a],
      ['R7', b],
    ]) {
      const message = await wire.next();
      expect(message.value).toEqual({
        id,
        kind: 'request-governance-task',
        request: { ...request, requestId: id, target },
      });
    }
    const versions = (target: string) => [
      { kind: 'source-import-policy' as const, commitId: 2 },
      { kind: 'source-project-context' as const, target, commitId: 3 },
      { kind: 'source-project-facts' as const, target, commitId: 4 },
    ];
    const summary = { checks: 1, counts: { importFiles: 1 } };
    send(peer, {
      kind: 'governance-task-skip',
      id: 'R7',
      response: {
        kind: 'skip',
        dataVersion: 'b',
        versions: versions(b),
        summary,
      },
    });
    send(peer, {
      kind: 'governance-task-execute',
      id: 'R6',
      response: { kind: 'execute', dataVersion: 'a', versions: versions(a) },
    });
    expect(await first).toEqual({
      kind: 'execute',
      dataVersion: 'a',
      versions: versions(a),
    });
    expect(await second).toEqual({
      kind: 'skip',
      dataVersion: 'b',
      versions: versions(b),
      summary,
    });
    const data = client.readGovernanceData({
      kind: 'source-project-facts',
      checkId: 'source',
      graphVersion: 1,
      targets: [a],
      includeImports: true,
    });
    const read = await wire.next();
    if (read.done || read.value.kind !== 'read-governance-data')
      throw new Error('Missing project read.');
    expect(read.value.request).toMatchObject({ targets: [a] });
    const payload = { rows: [{ target: a, factsDigest: 'a', imports: [] }] };
    send(peer, {
      kind: 'governance-data',
      id: read.value.id,
      response: { payload },
    });
    expect(await data).toEqual({ payload });
    const receipt = {
      requestId: 'R6',
      taskId: request.taskId,
      subtaskId: request.subtaskId,
      target: a,
      status: 'ok' as const,
      summary,
      versions: versions(a),
    };
    const accepted = client.reportGovernanceTask(receipt);
    const report = await wire.next();
    if (report.done || report.value.kind !== 'report-governance-task')
      throw new Error('Missing project receipt.');
    expect(report.value.request).toEqual(receipt);
    send(peer, {
      kind: 'governance-task-reported',
      id: report.value.id,
      accepted: true,
    });
    expect(await accepted).toBe(true);
  } finally {
    close();
  }
});

it('cancels foreground requests on an unsolicited edit and ignores late replies until cleanup', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  try {
    const first = client.validateWorkspace();
    const second = client.beginFinish();
    const validation = await wire.next();
    const finishing = await wire.next();
    if (
      validation.done ||
      validation.value.kind !== 'validate-workspace' ||
      finishing.done ||
      finishing.value.kind !== 'begin-finish'
    )
      throw new Error('Missing foreground requests.');
    send(peer, { kind: 'workspace-changed', files: ['src/index.ts'] });
    send(peer, { kind: 'workspace-validated', id: validation.value.id });
    send(peer, { kind: 'finish-approved', id: finishing.value.id });
    const outcomes = await Promise.allSettled([first, second]);
    expect(client.governanceSignal.reason).toBeInstanceOf(
      DaemonGovernanceAbortedError,
    );
    expect(client.governanceSignal.reason).toMatchObject({
      reason: 'workspace-changed',
      files: ['src/index.ts'],
    });
    expect(outcomes).toEqual([
      { status: 'rejected', reason: client.governanceSignal.reason },
      { status: 'rejected', reason: client.governanceSignal.reason },
    ]);
    expect(client.isClosed).toBe(false);
    await expect(client.validateWorkspace()).rejects.toBe(
      client.governanceSignal.reason,
    );
    const ended = client.endCommand(false);
    const end = await wire.next();
    if (end.done || end.value.kind !== 'end-command')
      throw new Error('Only cleanup is allowed after cancellation.');
    expect(end.value.published).toBe(false);
    send(peer, { kind: 'command-ended', id: end.value.id });
    await ended;
  } finally {
    close();
  }
});

it('transfers an unchanged execution closure once and resends any changed selection', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  const invocation = {
    checkerName: 'tsc',
    configPath: 'build.json',
    args: ['-b'],
  };
  const project = { checkerName: 'tsc', sourceConfigPath: 'source.json' };
  const closure = {
    configs: ['source.json'],
    executedConfigs: ['build.json'],
    inputs: ['index.ts'],
    projects: [project],
    references: [{ from: project, to: { ...project } }],
  };
  const request = { snapshotId: 'one', invocation, closure };
  const trace = new IncrementalTrace('execution', process.cwd());
  async function exchange(input: typeof request, closureId?: string) {
    const pending = runWithIncrementalTrace(trace, () =>
      client.verifyExecution(input),
    );
    const frame = await wire.next();
    if (frame.done || frame.value.kind !== 'verify-execution')
      throw new Error('Missing execution verification.');
    send(peer, {
      id: frame.value.id,
      kind: 'verify-execution-result',
      response: {
        verified: true,
        closureId,
        observations: { conflicts: [], missing: [] },
      },
    });
    await pending;
    return frame.value.request;
  }
  try {
    const original = structuredClone(request);
    const first = exchange(request, 'issued');
    closure.inputs[0] = 'changed.ts';
    expect(await first).toEqual(original);
    expect(await exchange(request)).toEqual(request);
    closure.inputs[0] = 'index.ts';
    expect(await exchange(structuredClone(request))).toEqual({
      snapshotId: 'one',
      invocation,
      closureId: 'issued',
    });
    const loads = trace
      .report()
      .local.events.flatMap(({ event }) =>
        event.kind === 'execution-input-list'
          ? [[event.action, event.visited]]
          : [],
      );
    expect(loads).toEqual([
      ['closure', 1],
      ['changed', 1],
      ['closure', 1],
      ['reused', 1],
    ]);
    const other = { ...request, snapshotId: 'two' };
    expect(await exchange(other)).toEqual(other);
    closure.references[0]!.to.checkerName = 'tsgo';
    expect(await exchange(request)).toEqual(request);
    closure.references[0]!.to.checkerName = 'tsc';
    invocation.args.push('--watch');
    expect(await exchange(request)).toEqual(request);
    invocation.args.pop();
    client.releaseSnapshot(request.snapshotId);
    expect((await wire.next()).value).toMatchObject({
      kind: 'release-snapshot',
    });
    expect(await exchange(request)).toEqual(request);
  } finally {
    close();
  }
});

it('reuses only an exact ordered input selection acknowledged for this snapshot', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  const snapshotId = 'snapshot';
  const invocation = { configPath: 'generated.json', checkerName: 'tsc' };
  const evidence = {
    references: [],
    projects: [{ sourceConfigPath: 'input.json' }],
  };
  const scope = {
    mode: 'scope' as const,
    snapshotId,
    configs: ['input.json', 'base.json'],
    executedConfigs: [invocation.configPath, 'additional.json'],
    paths: Array.from({ length: 300 }, (_, index) => `file-${index}.ts`),
  };
  const closure = {
    ...evidence,
    configs: scope.configs,
    executedConfigs: scope.executedConfigs,
    inputs: scope.paths,
  };
  const full = { snapshotId, invocation, closure };
  const compact = { snapshotId, invocation, evidence, scopeId: 'selected' };
  async function exchange(input: VerifyExecutionInput, closureId?: string) {
    const run = client.verifyExecution(input);
    const frame = await wire.next();
    if (frame.done || frame.value.kind !== 'verify-execution')
      throw new Error('Missing execution request.');
    send(peer, {
      kind: 'verify-execution-result',
      id: frame.value.id,
      response: closureId
        ? {
            verified: true,
            closureId,
            observations: { conflicts: [], missing: [] },
          }
        : { verified: false },
    });
    await run;
    return frame.value.request;
  }
  try {
    const replay = new EpochInputReplay();
    const first = client.validateInputs({ ...scope, paths: [] }, replay);
    const pending = structuredClone(scope);
    const second = client.validateInputs(pending, replay);
    pending.paths.reverse();
    const validation = await wire.next();
    if (validation.done || validation.value.kind !== 'validate-inputs')
      throw new Error('Missing selection.');
    expect(validation.value.peers).toEqual([scope]);
    send(peer, {
      kind: 'validate-inputs-result',
      id: validation.value.id,
      responses: [
        { ok: true, scopeId: 'another' },
        { ok: true, scopeId: 'selected' },
      ],
    });
    await Promise.all([first, second]);
    for (const request of [
      { ...full, snapshotId: 'other' },
      { ...full, closure: { ...closure, configs: scope.configs.toReversed() } },
      {
        ...full,
        closure: {
          ...closure,
          executedConfigs: scope.executedConfigs.toReversed(),
        },
      },
      { ...full, closure: { ...closure, inputs: scope.paths.toReversed() } },
      {
        ...full,
        closure: { ...closure, inputs: [...scope.paths, scope.paths[0]!] },
      },
    ])
      expect(await exchange(request)).toEqual(request);
    for (const metadata of [
      { references: [] },
      { references: [], projects: undefined },
    ]) {
      const { configs, executedConfigs, inputs } = closure;
      const request = {
        ...full,
        closure: { ...metadata, configs, executedConfigs, inputs },
      };
      expect(await exchange(request)).toStrictEqual({
        ...compact,
        evidence: metadata,
      });
    }
    expect(await exchange(full, 'proof')).toEqual(compact);
    expect(await exchange(full)).toEqual({
      snapshotId,
      invocation,
      closureId: 'proof',
    });
    const changed = structuredClone(full);
    changed.closure.inputs[299] = 'new-tail.ts';
    expect(await exchange(changed)).toEqual(changed);
    client.releaseSnapshot(snapshotId);
    expect((await wire.next()).value).toMatchObject({
      kind: 'release-snapshot',
    });
    expect(await exchange(full)).toEqual(full);
    const sparse = scope.paths.slice(0, 42);
    sparse.length++;
    sparse.push(...scope.paths.slice(43));
    const withGap = client.validateInputs({ ...scope, paths: sparse });
    const reply = await wire.next();
    if (reply.done || reply.value.kind !== 'validate-inputs')
      throw new Error('Missing sparse validation.');
    send(peer, {
      kind: 'validate-inputs-result',
      id: reply.value.id,
      responses: [{ ok: true, scopeId: 'gap' }],
    });
    await withGap;
    expect(await exchange(full)).toEqual(full);
  } finally {
    close();
  }
});

it('batches only strict execution checks queued together in the same read phase', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  const snapshotId = 'snapshot';
  try {
    const replay = new EpochInputReplay();
    const scope = {
      mode: 'scope' as const,
      snapshotId,
      configs: ['config'],
      executedConfigs: [],
      paths: ['source'],
    };
    const selected = { mode: 'selected' as const, snapshotId, scopeId: 'a' };
    const initial = client.validateInputs(scope, replay);
    const known = client.validateInputs(selected, replay);
    const batch = await wire.next();
    if (batch.done || batch.value.kind !== 'validate-inputs')
      throw new Error('Missing execution input batch.');
    expect(batch.value.request).toEqual(scope);
    expect(batch.value.peers).toEqual([selected]);
    const late = client.validateInputs(selected, replay);
    const fresh = client.validateInputs(selected, new EpochInputReplay());
    const excepted = { ...selected, except: ['output'] };
    const managed = client.validateInputs(excepted, replay);
    send(peer, {
      id: batch.value.id,
      kind: 'validate-inputs-result',
      responses: [
        { ok: true, scopeId: 'b' },
        { ok: false, driftPath: 'source' },
      ],
    });
    await expect(Promise.all([initial, known])).resolves.toEqual([
      { ok: true, scopeId: 'b' },
      { ok: false, driftPath: 'source' },
    ]);
    for (const expected of [selected, selected, excepted]) {
      const single = await wire.next();
      if (single.done || single.value.kind !== 'validate-inputs')
        throw new Error('Missing isolated execution input check.');
      expect(single.value.request).toEqual(expected);
      expect(single.value.peers ?? []).toEqual([]);
      send(peer, {
        id: single.value.id,
        kind: 'validate-inputs-result',
        responses: [{ ok: true }],
      });
    }
    await Promise.all([late, fresh, managed]);
  } finally {
    close();
  }
});

it('batches only unread plan checks and rejects queued work on disconnect', async () => {
  const { client, peer, wire, close } = await openComputeClient();
  const snapshotId = 'snapshot';
  const request = (domain: 'graph' | 'proof') =>
    client.validateInputs({
      mode: 'governance',
      snapshotId,
      facts: { domain, snapshotId, generation: 1, factId: domain },
    });
  try {
    const barrier = client.acquire();
    const start = await wire.next();
    if (start.done || start.value.kind !== 'acquire')
      throw new Error('Missing acquire.');
    const active = client.validateInputs({ mode: 'graph', snapshotId });
    const activeFrame = await wire.next();
    if (activeFrame.done || activeFrame.value.kind !== 'validate-inputs')
      throw new Error('Missing active validation.');
    const graph = request('graph');
    send(peer, { kind: 'admitted', id: start.value.id });
    await barrier;
    // A second plan can become ready between two outstanding responses.
    const proof = request('proof');
    send(peer, {
      id: activeFrame.value.id,
      kind: 'validate-inputs-result',
      responses: [{ ok: true }],
    });
    await active;
    const next = await wire.next();
    if (next.done || next.value.kind !== 'validate-inputs')
      throw new Error('Missing batch.');
    expect(next.value).toMatchObject({
      request: { facts: { domain: 'graph' } },
      peers: [{ mode: 'governance', facts: { domain: 'proof' } }],
    });
    send(peer, {
      id: next.value.id,
      kind: 'validate-inputs-result',
      responses: [{ ok: true }, { ok: false, driftPath: 'changed' }],
    });
    await expect(Promise.all([graph, proof])).resolves.toEqual([
      { ok: true },
      { ok: false, driftPath: 'changed' },
    ]);
    const outstanding = client.validateInputs({ mode: 'graph', snapshotId });
    const previous = request('graph');
    client.releaseSnapshot('prior');
    expect((await wire.next()).value).toMatchObject({
      request: { mode: 'graph' },
    });
    expect((await wire.next()).value).toMatchObject({
      request: { mode: 'governance', facts: { domain: 'graph' } },
    });
    expect((await wire.next()).value).toMatchObject({
      kind: 'release-snapshot',
      snapshotId: 'prior',
    });
    const queued = request('proof');
    const disconnected = [outstanding, previous, queued].map(async (work) =>
      expect(work).rejects.toThrow(DaemonComputeDisconnectedError),
    );
    client.close();
    await Promise.all(disconnected);
  } finally {
    close();
  }
});

it('keeps acquire and end-command main frames byte-identical when governance profiling is enabled, delivers daemonProfile on command-ended, and degrades on dropped reply', async () => {
  async function measureAcquireAndEnd(hasCollector: boolean) {
    const { client, peer, wire, close } = await openComputeClient();
    const collector = hasCollector
      ? new ClientGovernanceCollector()
      : undefined;
    try {
      let acquireBytes = 0;
      let endCommandBytes = 0;
      const sampleProfile: DaemonGovernanceProfile = {
        version: 1,
        batch: {
          bindMode: 'warm',
          batchAnalysisRequested: true,
          batchConsumed: true,
          cacheEnabled: true,
          forced: false,
          reset: false,
          priorBackground: { kind: 'none' },
          foreground: {
            batchesRun: 0,
            isBaseline: false,
            overflow: false,
            contentOnly: false,
            durationUs: 0,
            files: createBoundedList([]),
            directories: createBoundedList([]),
          },
        },
        sourceConfigs: {
          liveParses: createBoundedList([]),
          liveParseTotalUs: 0,
          projectionHits: 1,
          batchProjects: {
            mode: 'reused-snapshot',
            reusedCount: 1,
            totalProjects: 1,
            affected: createBoundedList([]),
          },
          sharedWork: [],
        },
        dataStructures: [],
      };
      await runWithClientGovernanceCollector(collector, async () => {
        const pendingAcquire = client.acquire();
        const acquireFrame = await wire.next();
        if (acquireFrame.done || acquireFrame.value.kind !== 'acquire') {
          throw new Error('Expected acquire frame.');
        }
        acquireBytes = frameMeasurement(acquireFrame.value)?.bytes ?? 0;
        send(peer, { kind: 'admitted', id: acquireFrame.value.id });
        await pendingAcquire;
        collector?.expectDaemonProfile();

        const pendingEnd = client.endCommand(true);
        const endFrame = await wire.next();
        if (endFrame.done || endFrame.value.kind !== 'end-command') {
          throw new Error('Expected end-command frame.');
        }
        endCommandBytes = frameMeasurement(endFrame.value)?.bytes ?? 0;
        send(peer, {
          kind: 'command-ended',
          id: endFrame.value.id,
          ...(hasCollector && { daemonProfile: sampleProfile }),
        });
        await pendingEnd;
      });
      return {
        acquireBytes,
        endCommandBytes,
        snapshot: collector?.snapshot(),
      };
    } finally {
      close();
    }
  }

  const baseline = await measureAcquireAndEnd(false);
  const profiled = await measureAcquireAndEnd(true);
  expect(profiled.acquireBytes).toBe(baseline.acquireBytes);
  expect(profiled.endCommandBytes).toBe(baseline.endCommandBytes);
  expect(profiled.snapshot?.daemonProfileStatus).toBe('received');
  expect(profiled.snapshot?.daemonProfile?.batch.bindMode).toBe('warm');

  // Dropped command-ended leaves status as missing rather than throwing an unhandled state.
  const { client, peer, wire, close } = await openComputeClient();
  const droppedCollector = new ClientGovernanceCollector();
  try {
    await runWithClientGovernanceCollector(droppedCollector, async () => {
      const pendingAcquire = client.acquire();
      const acquireFrame = await wire.next();
      if (acquireFrame.done || acquireFrame.value.kind !== 'acquire') {
        throw new Error('Expected acquire frame.');
      }
      send(peer, { kind: 'admitted', id: acquireFrame.value.id });
      await pendingAcquire;
      droppedCollector.expectDaemonProfile();

      const pendingEnd = client.endCommand(true);
      const endFrame = await wire.next();
      if (endFrame.done || endFrame.value.kind !== 'end-command') {
        throw new Error('Expected end-command frame.');
      }
      peer.destroy();
      await expect(pendingEnd).rejects.toThrow(DaemonComputeDisconnectedError);
    });
    expect(droppedCollector.snapshot().daemonProfileStatus).toBe('missing');
  } finally {
    close();
  }
});
