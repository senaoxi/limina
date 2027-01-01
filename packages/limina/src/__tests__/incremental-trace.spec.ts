import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  currentIncrementalTrace,
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { AnalysisObserver } from '../application/analysis/observability';
import { ChangeJournal } from '../daemon/change-journal';
import { replayDaemonProfileTelemetry } from '../daemon/compute-snapshot';
import { incrementalReport } from '../profiling/incremental-report';
import { emitAnalysisProfile } from '../profiling/report';
import {
  analysisProfileJsonSchema,
  encodeAnalysisProfile,
} from '../profiling/report-schema';
import { withTemporaryDirectory } from './helpers/fixture-files';

const root = process.cwd();

it('publishes numeric bounds with a local type for strict JSON Schema readers', () => {
  expect.hasAssertions();
  function visit(schema: unknown): void {
    if (typeof schema !== 'object' || schema === null) return;
    if ('exclusiveMinimum' in schema || 'minimum' in schema)
      expect(schema).toMatchObject({
        type: expect.stringMatching(/^(?:integer|number)$/u),
      });
    for (const child of Object.values(schema)) visit(child);
  }
  visit(analysisProfileJsonSchema());
});

it('isolates concurrent observers and never replays a producer cache decision as CLI work', async () => {
  const trace = new IncrementalTrace(randomUUID(), root);
  const observer = new AnalysisObserver('limina check', performance.now());
  const fact = { stage: 'lookup', outcome: 'found' } as const;
  await Promise.all(
    [1, 2].map((batch) =>
      runWithIncrementalTrace(
        trace,
        async () => {
          await Promise.resolve();
          expect(currentIncrementalTrace()).toBe(trace);
          observer.decision('native-context', fact);
          replayDaemonProfileTelemetry(observer, {
            decisions: [{ layer: 'native-context', fact }],
            metrics: [],
          });
          expect(currentIncrementalTrace()).toBe(trace);
        },
        batch,
      ),
    ),
  );
  expect(currentIncrementalTrace()).toBeUndefined();
  observer.stop(true);
  expect(observer.snapshot().decisions).toHaveLength(4);
  expect(
    trace.drain().events.map((row) => [row.batch, row.event.kind]),
  ).toEqual([
    [1, 'cache-decision'],
    [2, 'cache-decision'],
  ]);
});

it('projects only safe workspace paths and opaque queries into an opt-in profile', () => {
  const observer = new AnalysisObserver('limina check', performance.now());
  const trace = new IncrementalTrace(observer.invocationId, root);
  const journal = new ChangeJournal();
  journal.trace = trace;
  journal.record(path.join(root, 'src', 'a space', '配置.ts'), 'created', true);
  journal.record(
    path.resolve(root, '..', 'private-location', 'secret.json'),
    'deleted',
  );
  journal.record(
    path.join(root, 'tsconfig.json'),
    'updated',
    true,
    path.resolve(root, '..', 'private-location', 'secret.json'),
  );
  observer.stop(true);
  const profile = observer.snapshot();
  expect(encodeAnalysisProfile(profile)).not.toContain('"incremental":{');
  const report = trace.report();
  expect(report.local.events[0]?.event).toMatchObject({
    kind: 'journal',
    file: 'src/a space/配置.ts',
    event: 'created',
    effective: 'updated',
    version: 1,
  });
  expect(report.local.events[1]?.event).toMatchObject({ file: 'external-1' });
  expect(report.local.events[2]?.event).toMatchObject({
    file: 'tsconfig.json',
    viaExtends: 'external-1',
  });
  const query = 'private-module-name';
  expect(trace.key(query)).toMatch(/^[a-f0-9]{16}$/u);
  const payload = encodeAnalysisProfile({ ...profile, incremental: report });
  expect(payload).not.toContain('private-location');
  expect(payload).not.toContain('secret.json');
  expect(payload).not.toContain(root);
  const row = report.local.events[0]!;
  for (const file of [
    '../outside',
    'nested/../../outside',
    '/absolute',
    'C:/absolute',
    'dir\\file',
    'a\nb',
  ]) {
    const event = { ...row.event, file };
    expect(
      incrementalReport.safeParse({
        ...report,
        local: { ...report.local, events: [{ ...row, event }] },
      }).success,
    ).toBe(false);
  }
});

it('distinguishes disabled, missing, unrelated and truncated evidence across drains', () => {
  const local = new IncrementalTrace(randomUUID(), root);
  expect(local.report().daemonStatus).toBe('not-requested');
  local.expectDaemon();
  const remote = new IncrementalTrace(randomUUID(), root);
  remote.emit({
    kind: 'command-admitted',
    invocation: randomUUID(),
    version: 0,
    generation: 0,
    queueUs: 0,
    history: 'start',
  });
  local.receiveDaemon(remote.drain());
  expect(local.report().daemonStatus).toBe('missing');
  remote.emit({
    kind: 'command-admitted',
    invocation: local.id,
    version: 0,
    generation: 0,
    queueUs: 0,
    history: 'continuation',
  });
  const event = {
    kind: 'analysis-phase' as const,
    phase: 'workspace',
    durationUs: 0,
  };
  for (let index = 0; index < 33_000; index++) remote.emit(event);
  const full = remote.drain();
  expect(full.events.length + full.omitted).toBe(33_001);
  expect(full.omitted).toBeGreaterThan(0);
  local.receiveDaemon(full);
  expect(local.report().daemonStatus).toBe('received');
  remote.emit(event);
  const next = remote.drain();
  expect(next.omitted).toBe(0);
  expect(next.events[0]?.seq).toBe(full.events.at(-1)!.seq + 1);
  expect(next.events).toHaveLength(1);
});

it('preserves CLI evidence and rejects an incompatible Daemon stream', async () => {
  const observer = new AnalysisObserver('limina check', performance.now());
  const local = new IncrementalTrace(observer.invocationId, root);
  const remote = new IncrementalTrace(randomUUID(), root);
  local.expectDaemon();
  remote.emit({
    kind: 'command-admitted',
    invocation: local.id,
    history: 'start',
    version: 1,
    generation: 1,
    queueUs: 0,
  });
  remote.emit({
    kind: 'journal',
    file: '../sensitive',
    version: 1,
    event: 'unknown',
    effective: 'unknown',
    observed: false,
  });
  local.receiveDaemon(remote.drain());
  local.emit({
    kind: 'limina-config',
    outcome: 'loaded',
    config: 'limina.config.ts',
    durationUs: 1,
  });
  observer.stop(true);
  const profile = { ...observer.snapshot(), incremental: local.report() };
  expect(() => encodeAnalysisProfile(profile)).toThrow();
  await withTemporaryDirectory('limina-profile-', async (outputDirectory) => {
    await emitAnalysisProfile({
      cwd: root,
      namespace: undefined,
      outputDirectory,
      profile,
      stderr: 'silent',
    });
    const text = await readFile(
      path.join(outputDirectory, `${local.id}.json`),
      'utf8',
    );
    expect(text).not.toContain('sensitive');
    expect(JSON.parse(text)).toMatchObject({
      incremental: {
        daemonStatus: 'missing',
        local: { events: [{ event: { kind: 'limina-config' } }] },
      },
    });
  });
});
