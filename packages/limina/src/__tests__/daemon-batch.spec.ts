import { readAnalysisFileDigest } from '#utils/analysis-input';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import {
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { observeBatch } from '../core/analysis-cache/batch-observation';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import { callerIdentity } from '../daemon/endpoint';
import { type BatchAttempt, BatchScheduler } from '../daemon/prewarm';
import { WorkspaceSession } from '../daemon/session';

const root = process.cwd();

function scheduler(
  run: (batch: BatchAttempt, signal: AbortSignal) => Promise<void>,
) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(0);
  const session = new WorkspaceSession(() => queue.invalidate());
  const queue = new BatchScheduler({
    session,
    root,
    run: (_binding, signal, batch) => run(batch, signal),
  });
  const binding = {
    caller: callerIdentity(root),
    needsCallerEnvironment: false,
    capabilities: ['graph:check'] as const,
    configBuffer: Buffer.from('binding'),
  };
  afterEachCleanup.push(() => {
    queue.close();
    session.close();
  });
  return {
    queue,
    session,
    start: () => queue.activate(binding, new AbortController().signal),
    edit: (file = 'input.ts') => {
      session.observePaths([file]);
      session.recordChange(file);
    },
  };
}

const afterEachCleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of afterEachCleanup.splice(0)) close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  [undefined, [0, 60, 140], 240],
  ['250', [0, 60], 310],
  ['800', [0], 500],
  ['0', [0], 0],
  ['-1', [0], 100],
  ['Infinity', [0], 100],
  ['no', [0], 100],
  ['', [0], 100],
  [undefined, [0, 80, 160, 240, 320, 400, 480], 500],
] as const)(
  'coalesces edits for %s at %j until %i ms',
  async (value, times, due) => {
    vi.stubEnv('LIMINA_DAEMON_PREWARM', 'true');
    vi.stubEnv('LIMINA_DAEMON_PREWARM_DEBOUNCE_MS', value);
    const starts: number[] = [];
    const { start, edit } = scheduler(async (batch) => {
      starts.push(Date.now());
      batch.commit();
    });
    await start();
    for (const time of times) {
      await vi.advanceTimersByTimeAsync(time - Date.now());
      edit();
    }
    if (due) await vi.advanceTimersByTimeAsync(due - 1 - Date.now());
    expect(starts).toEqual([0]);
    await vi.advanceTimersByTimeAsync(due - Date.now());
    expect(starts).toEqual([0, due]);
  },
);

it.each([true, false])(
  'flushes immediately on a foreground request with background enabled=%s',
  async (enabled) => {
    vi.stubEnv('LIMINA_DAEMON_PREWARM', String(enabled));
    vi.stubEnv('LIMINA_DAEMON_PREWARM_DEBOUNCE_MS', enabled ? '100' : '0');
    const starts: number[] = [];
    const { start, edit, queue } = scheduler(async (batch) => {
      starts.push(Date.now());
      batch.commit();
    });
    await start();
    edit();
    const time = enabled ? 40 : 800;
    await vi.advanceTimersByTimeAsync(time);
    expect(starts).toEqual([0]);
    await queue.flush(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(starts).toEqual([0, time]);
  },
);

it('drops a superseded candidate, joins the newest batch and separates post-commit edits', async () => {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const paths: string[][] = [];
  const { start, edit, queue, session } = scheduler(async (batch, signal) => {
    paths.push(batch.changes.files.map((file) => file.split('/').at(-1)!));
    if (paths.length === 2) {
      paused.resolve();
      await resume.promise;
      signal.throwIfAborted();
    }
    batch.commit();
    if (paths.length === 3) edit('after.ts');
  });
  const trace = new IncrementalTrace(randomUUID(), root);
  session.changes.trace = trace;
  await runWithIncrementalTrace(trace, start);
  edit('a.ts');
  const first = queue.flush(new AbortController().signal);
  await paused.promise;
  const cancel = new AbortController();
  const other = queue.flush(cancel.signal);
  cancel.abort(new Error('cancel request'));
  await expect(other).rejects.toThrow('cancel request');
  edit('b.ts');
  resume.resolve();
  await first;
  expect(paths).toEqual([[], ['a.ts'], ['a.ts', 'b.ts'], ['after.ts']]);
  await runWithIncrementalTrace(trace, start);
  const events = trace.drain().events;
  expect(
    events.flatMap(({ event, batch }) =>
      event.kind === 'batch-end'
        ? [[batch, event.status, event.consumedThrough]]
        : [],
    ),
  ).toEqual([
    [1, 'committed', 0],
    [2, 'preempted', 0],
    [3, 'committed', 2],
    [4, 'committed', 3],
  ]);
  expect(
    events.flatMap(({ event }) =>
      event.kind === 'batch-consumed' ? [event.producer] : [],
    ),
  ).toEqual([1, 4]);
  expect(queue.status()).toMatchObject({
    preemptions: 1,
    completed: 3,
    consumedThrough: 3,
  });
});

it('returns an unsuperseded error once, waits for an explicit retry and consumes an overflow once', async () => {
  const attempts: BatchAttempt['changes'][] = [];
  const { start, edit, session, queue } = scheduler(async (batch) => {
    attempts.push(batch.changes);
    if (attempts.length === 2) throw new Error('broken config');
    batch.commit();
  });
  const trace = new IncrementalTrace(randomUUID(), root);
  session.changes.trace = trace;
  await start();
  edit('tsconfig.json');
  await expect(queue.flush(new AbortController().signal)).rejects.toThrow(
    'broken config',
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(attempts).toHaveLength(2);
  expect(queue.status()).toMatchObject({
    failed: 1,
    consumedThrough: 0,
    pending: true,
  });
  session.recordChange(undefined, 'unknown');
  edit('repair.ts');
  await queue.flush(new AbortController().signal);
  edit('later.ts');
  await queue.flush(new AbortController().signal);
  const events = trace.drain().events;
  expect(
    events.flatMap(({ event }) =>
      event.kind === 'batch-end' ? [[event.status, event.consumedThrough]] : [],
    ),
  ).toEqual([
    ['committed', 0],
    ['failed', 0],
    ['committed', 3],
    ['committed', 4],
  ]);
  expect(
    events.flatMap(({ event }) =>
      event.kind === 'batch-start' ? [event.overflow] : [],
    ),
  ).toEqual([false, false, true, false]);
  expect(attempts.map((attempt) => attempt.overflow)).toEqual([
    false,
    false,
    true,
    false,
  ]);
});

it('retries the same pending root on each new background observation and never consumes a failed version', async () => {
  vi.stubEnv('LIMINA_DAEMON_PREWARM', 'true');
  vi.stubEnv('LIMINA_DAEMON_PREWARM_DEBOUNCE_MS', '20');
  const versions: number[] = [];
  const { start, edit, queue } = scheduler(async (batch) => {
    versions.push(batch.changes.version);
    if (batch.changes.version === 1 || batch.changes.version === 2)
      throw new Error('Target still missing');
    batch.commit();
  });
  await start();
  for (const version of [1, 2]) {
    edit('src/alias.ts');
    await vi.advanceTimersByTimeAsync(3000);
    expect(queue.status()).toMatchObject({
      failed: version,
      consumedThrough: 0,
      pending: true,
      scheduled: false,
    });
  }
  edit('src/alias.ts');
  await vi.advanceTimersByTimeAsync(20);
  expect(versions).toEqual([0, 1, 2, 3]);
  expect(queue.status()).toMatchObject({
    completed: 2,
    consumedThrough: 3,
    pending: false,
  });
});

it('isolates new framework reads while preserving aliases inside a batch', () => {
  const committed = new EpochInputs();
  const first = fileURLToPath(import.meta.url);
  const second = fileURLToPath(
    new URL('daemon-prewarm.spec.ts', import.meta.url),
  );
  committed.run(() => readAnalysisFileDigest(first));
  const revision = committed.revision;
  observeBatch({ counts: { programs: 0, fallbacks: 0 } }, () => {
    const draft = committed.forCurrentBatch();
    expect(draft.forCurrentBatch()).toBe(draft);
    draft.run(() => readAnalysisFileDigest(second));
    expect(draft.paths).toEqual(new Set([first, second]));
  });
  expect(committed.paths).toEqual(new Set([first]));
  expect(committed.revision).toBe(revision);
});
