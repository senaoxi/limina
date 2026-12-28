import assert from 'node:assert/strict';
import { compareRecordings } from './compare';
import { expectBehavior } from './expectations';
import { PerformanceGate, summarizePerformance } from './performance';
import { performanceMetrics } from './performance-metrics';
import type { Recording, StepRecord } from './record';
import { readIndex, readSuite } from './recording-files';
import { suites } from './replay';
import { events, TraceHistory } from './trace-contract';

// Inflate both the frame and its independent accounting. A broken sum
// exercises transport integrity, not the performance comparison.
function growTransport(step: StepRecord) {
  const { incremental, ipc } = step.profile;
  const summary = events(incremental.local.events, 'client-summary')[0];
  assert.ok(summary, 'missing transport summary');
  const request = ipc?.find((group) => group['bind-workspace.frames'] === 1);
  assert.ok(request, 'missing bind-workspace');
  const size = Math.max(1024 * 1024, summary.ipcBytes);
  request['bind-workspace.bytes'] = request['bind-workspace.bytes']! + size;
  summary.ipcBytes += size;
  const delay = Math.max(2_000_000, summary.workUs);
  for (const field of ['reply.work', 'server.work', 'roundtrip']) {
    const key = `bind-workspace.${field}`;
    assert.ok(request[key] !== undefined, key);
    request[key] += delay;
  }
  summary.bindUs += delay;
  summary.workUs += delay;
  return size;
}

function moveRequestToReply(step: StepRecord, size: number) {
  const group = step.profile.ipc!.find(
    (row) => row['bind-workspace.frames'] === 1,
  )!;
  const reply = Object.keys(group).find(
    (name) =>
      name.endsWith('.frames') &&
      name !== 'bind-workspace.frames' &&
      name !== 'response-timing.frames',
  );
  assert.ok(reply, 'missing bind reply');
  const bytes = reply.replace(/\.frames$/u, '.bytes');
  group['bind-workspace.bytes'] = group['bind-workspace.bytes']! - size;
  group[bytes] = group[bytes]! + size;
}

function extraDiscovery(step: StepRecord) {
  const local = step.profile.incremental.local;
  assert.ok(local.workCounts);
  local.events.push({
    seq: local.events.length + 1,
    atUs: local.events.at(-1)?.atUs ?? 0,
    event: {
      kind: 'workspace-discovery',
      candidates: 3,
      members: 2,
      outcome: 'completed',
      durationUs: 1,
    },
  });
  local.workCounts['workspace-discovery']++;
}

function shiftBytes(step: StepRecord) {
  const before = structuredClone(step);
  const after = structuredClone(step);
  const client = before.profile.incremental.local.usage!;
  const daemon = after.profile.incremental.daemon?.usage;
  const amount = Math.max(
    64 * 1024 * 1024,
    client.end.rssBytes,
    daemon?.residentCacheBytes ?? after.capture!.cacheBytes,
  );
  client.end.rssBytes += amount;
  if (daemon) daemon.residentCacheBytes = daemon.residentCacheBytes! + amount;
  else after.capture!.cacheBytes += amount;
  return {
    before: performanceMetrics(before),
    after: performanceMetrics(after),
    destination: daemon ? 'daemon.resource.resident-cache' : 'disk.cache.bytes',
    amount,
  };
}

// Synthetic copies deliberately share invocation IDs. Never pass them off
// as independent samples or turn a successful detection into a timing claim.
export function challengeRecording(data: Recording) {
  const gate = new PerformanceGate();
  const history = new TraceHistory();
  const clock = structuredClone(data);
  const work = structuredClone(data);
  const wire = structuredClone(data);
  const reversed = structuredClone(data);
  let transported = 0;
  for (const [index, step] of data.steps.entries()) {
    const { id, mode, lane } = step;
    const route = { mode, lane, suite: data.suite, step: id };
    expectBehavior(data.suite, history.check(step));
    const before = performanceMetrics(step);
    const judge = (changed: StepRecord) =>
      gate.judge(route, [{ before, after: performanceMetrics(changed) }]);
    const label = `${data.suite}/${id}`;
    assert.deepEqual(judge(step).changes, [], `${label} identical control`);
    const slower = clock.steps[index]!;
    const delay = Math.max(2_000_000, step.wallUs);
    slower.wallUs += delay;
    slower.profile.invocation.commandInvocationUs += delay;
    const timing = judge(slower);
    for (const key of ['command.wall', 'command.invocation'])
      assert.ok(
        timing.changes.some(
          (row) =>
            row.key === key &&
            row.delta === delay &&
            row.direction === 'increase',
        ),
        `${label} missed ${key}`,
      );
    const repeated = work.steps[index]!;
    extraDiscovery(repeated);
    assert.ok(
      judge(repeated).changes.some(
        (row) =>
          row.key === 'local.workspace.discovery.calls' &&
          row.delta === 1 &&
          row.direction === 'increase',
      ),
      `${label} missed discovery`,
    );
    if (step.profile.incremental.daemon) {
      const larger = wire.steps[index]!;
      const additional = growTransport(larger);
      const transport = judge(larger);
      for (const key of [
        'ipc.bytes',
        'ipc.bind-workspace.bytes',
        'ipc.bind-workspace.request.bytes',
        'ipc.bind-workspace.server.work',
        'ipc.work',
        'ipc.bind-workspace.work',
      ])
        assert.ok(
          transport.changes.some(
            (row) => row.key === key && row.direction === 'increase',
          ),
          `${label} missed ${key}`,
        );
      // Both variants have exactly the same total bytes, work and calls.
      const changed = reversed.steps[index]!;
      growTransport(changed);
      moveRequestToReply(changed, additional);
      const sameSize = gate.judge(route, [
        {
          before: performanceMetrics(larger),
          after: performanceMetrics(changed),
        },
      ]);
      assert.deepEqual(
        sameSize.changes.map(({ key, delta }) => [key, delta]),
        [
          ['ipc.bind-workspace.reply.bytes', additional],
          ['ipc.bind-workspace.request.bytes', -additional],
        ],
        `${label} masked an IPC direction change`,
      );
      assert.equal(summarizePerformance([sameSize]).opposingChanges.length, 1);
      transported++;
    }
    const transfer = shiftBytes(step);
    const moved = gate.judge(route, [transfer]);
    assert.ok(
      moved.changes.some(
        (row) =>
          row.key === 'local.resource.end.rss' &&
          row.delta === -transfer.amount,
      ),
    );
    assert.ok(
      moved.changes.some(
        (row) =>
          row.key === transfer.destination && row.delta === transfer.amount,
      ),
    );
    assert.equal(
      summarizePerformance([moved]).opposingChanges.length,
      1,
      `${label} missed cost shift`,
    );
  }
  // Revalidate ordering, receipts and transport from the mutated streams.
  // Structural equality must be able to coexist with higher cost.
  for (const modified of [clock, work, wire, reversed])
    assert.deepEqual(
      compareRecordings(data, modified),
      [],
      `${data.suite} changed behavior`,
    );
  return { suite: data.suite, steps: data.steps.length, transported };
}

export async function challenge(directory: string) {
  const manifest = await readIndex(directory);
  const results = [];
  for (const name of manifest.suites)
    results.push(
      challengeRecording(await readSuite(directory, name, manifest)),
    );
  const steps = results.reduce((total, row) => total + row.steps, 0);
  const transport = results.reduce((total, row) => total + row.transported, 0);
  return {
    version: 1,
    synthetic: true,
    mode: manifest.mode,
    cold: manifest.cold,
    allSuites: results.length === suites.length,
    controls: steps,
    timing: steps,
    discovery: steps,
    shift: steps,
    transport,
    transportShifts: transport,
    results,
  };
}
