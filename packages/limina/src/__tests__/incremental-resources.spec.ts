import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { IncrementalTrace } from '../application/analysis/incremental-trace';
import { incrementalReport } from '../profiling/incremental-report';

afterEach(() => {
  vi.restoreAllMocks();
});

it('reports local process memory at drain and accepts earlier profiles without usage', () => {
  const trace = new IncrementalTrace(randomUUID(), process.cwd());
  const report = incrementalReport.parse(trace.report());
  const { usage, ...prior } = report.local;
  expect(usage?.end.rssBytes).toBeGreaterThan(0);
  expect(usage?.end.heapUsedBytes).toBeGreaterThan(0);
  expect(usage?.end.externalBytes).toBeGreaterThan(0);
  expect(usage?.command.wallUs).toBeGreaterThanOrEqual(0);
  expect(usage?.background).toBeUndefined();
  expect(usage?.residentCacheBytes).toBeUndefined();
  expect(
    incrementalReport.parse({ ...report, local: prior }).local.usage,
  ).toBeUndefined();
  expect(
    incrementalReport.safeParse({
      ...report,
      local: { ...prior, usage: { ...usage, residentCacheBytes: -1 } },
    }).success,
  ).toBe(false);
});

it('charges a preempted background batch crossing admission once and resets on drain', () => {
  let now = 15;
  let user = 100;
  let system = 50;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(process, 'cpuUsage').mockImplementation((prior) => ({
    user: user - (prior?.user ?? 0),
    system: system - (prior?.system ?? 0),
  }));
  const trace = new IncrementalTrace(randomUUID(), process.cwd());
  const zero = { wallUs: 0, userUs: 0, systemUs: 0 };
  const state = { version: 1, generation: 1 };
  const admission = {
    kind: 'command-admitted',
    ...state,
    history: 'continuation',
    invocation: randomUUID(),
    queueUs: 0,
  } as const;
  [now, user, system] = [16, 110, 55];
  expect(trace.drain(0).usage).toMatchObject({
    command: { wallUs: 1000, userUs: 10, systemUs: 5 },
    background: zero,
    ambient: zero,
    residentCacheBytes: 0,
  });
  [now, user, system] = [26, 114, 57];
  trace.emit({
    kind: 'batch-start',
    ...state,
    trigger: 'background',
    from: 0,
    files: ['index.ts'],
    directories: [],
    overflow: false,
    contentOnly: true,
    baseline: false,
    capabilities: ['source:check'],
  });
  [now, user, system] = [31, 150, 60];
  trace.emit(admission);
  [now, user, system] = [35, 171, 73];
  trace.emit({
    kind: 'batch-end',
    ...state,
    status: 'preempted',
    consumedThrough: 0,
    preemptions: 1,
    durationUs: 9000,
  });
  [now, user, system] = [42, 201, 80];
  expect(trace.drain(768).usage).toMatchObject({
    command: { wallUs: 7000, userUs: 30, systemUs: 7 },
    background: { wallUs: 9000, userUs: 57, systemUs: 16 },
    ambient: { wallUs: 10_000, userUs: 4, systemUs: 2 },
    residentCacheBytes: 768,
  });
  [now, user, system] = [45, 202, 80];
  trace.emit({ ...admission, invocation: randomUUID() });
  expect(trace.drain(256).usage).toMatchObject({
    command: zero,
    background: zero,
    ambient: { wallUs: 3000, userUs: 1, systemUs: 0 },
    residentCacheBytes: 256,
  });
});

it.each(['cpuUsage', 'memoryUsage'] as const)(
  'preserves events on %s failure and resumes sampling on the next drain',
  (probe) => {
    const trace = new IncrementalTrace(randomUUID(), process.cwd());
    trace.emit({ kind: 'command-aborted', version: 1, files: ['input.ts'] });
    vi.spyOn(process, probe).mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    const failed = trace.drain(0);
    expect(failed.usage).toBeUndefined();
    expect(failed.events).toMatchObject([
      { event: { kind: 'command-aborted' } },
    ]);
    expect(trace.drain(0).usage?.end.rssBytes).toBeGreaterThan(0);
  },
);
