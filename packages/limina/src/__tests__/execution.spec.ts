import type { ResolvedLiminaConfig } from '#config/runner';
import { withRequestSignal } from '#utils/request-signal';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import {
  getSourceIssueSnapshotPath,
  readCheckIssueSnapshot,
  readSourceIssueSnapshot,
  writeCheckIssueSnapshotOnly,
  writeNotRunCheckIssueSnapshot,
  writeSourceIssueSnapshotOnly,
} from '../check-reporting/snapshot';
import { getCheckAttemptPaths } from '../check-reporting/snapshot/check-attempt-io';
import { queryLatestCheckAttempt } from '../check-reporting/snapshot/check-attempt-query';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import {
  resolveCheckerBuildConcurrency,
  resolveCheckerTypecheckConcurrency,
  resolvePackageEntryConcurrency,
  resolveReleaseEntryConcurrency,
  resolveTaskConcurrency,
} from '../execution/config';
import {
  createCompletedRunOutcome,
  resolveRootBlocker,
  runExecutionTasks,
  validateExecutionPlan,
} from '../execution/executor';
import { sortCollectedIssues } from '../execution/issues';
import { runPool } from '../execution/pool';
import {
  createInteractiveLivePhaseTracker,
  createTaskProgressReporter,
} from '../execution/progress';
import { ResourceLockSet, type ResourceRequest } from '../execution/resources';
import { createCheckRunRecorder } from '../execution/run-recorder';
import { transitionTask } from '../execution/state-store';
import {
  createCheckItemAccumulator,
  createCheckItemStats,
} from '../execution/stats';
import type {
  ExecutionTask,
  ExecutionTaskOutcome,
  TaskLifecycleEvent,
  TaskLifecycleState,
} from '../execution/tasks';
import { taskId } from '../execution/tasks';
import { LiminaFlowReporter } from '../flow';
import { LiminaPreflightManager } from '../preflight';
import { createSourceUnusedModuleFinding } from '../source-check/findings';
import {
  SOURCE_ISSUE_CODES,
  type SourceCheckIssue,
} from '../source-check/report';
import { createCheckerTargetId } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createPreflightGenerationController } from './helpers/preflight-generation';

const execFileAsync = promisify(execFile);
const green = (message: string): string => `\u{1B}[32m${message}\u{1B}[0m`;
const UNUSED_SOURCE_CHECK_ISSUE = expect.objectContaining({
  code: SOURCE_ISSUE_CODES.unusedModule,
  task: 'source:check',
});

interface TaskOptions {
  after?: readonly string[];
  delayMs?: number;
  failPolicy?: ExecutionTask['failPolicy'];
  generation?: number;
  invalidatesPreflight?: boolean;
  issueTask?: ExecutionTask['issueTask'];
  issues?: readonly LiminaCheckIssue[];
  kind?: ExecutionTask['kind'];
  label?: string;
  onRun?: () => void;
  order?: number;
  passed?: boolean;
  requiresSuccessOf?: readonly string[];
  resources?: ResourceRequest;
  run?: ExecutionTask['run'];
}

interface ExecuteOptions {
  checkRunRecorder?: ReturnType<typeof createCheckRunRecorder>;
  command?: string;
  flow?: LiminaFlowReporter;
  preflight?: LiminaPreflightManager;
  record?: boolean;
  snapshotWriters?: Parameters<typeof runExecutionTasks>[0]['snapshotWriters'];
}

interface RootContext {
  execute: (
    tasks: ExecutionTask[],
    options?: ExecuteOptions,
  ) => ReturnType<typeof runExecutionTasks>;
  preflight: () => LiminaPreflightManager;
  readCheck: () => ReturnType<typeof readCheckIssueSnapshot>;
  readSource: () => ReturnType<typeof readSourceIssueSnapshot>;
  record: (
    tasks: ExecutionTask[],
    command?: string,
  ) => ReturnType<typeof createCheckRunRecorder>;
  rootDirectory: string;
}

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const createIssue = (
  overrides: Partial<LiminaCheckIssue>,
): LiminaCheckIssue => ({
  code: 'TEST',
  reason: 'reason',
  task: 'graph:check',
  title: 'Issue',
  ...overrides,
});

function createConfig(
  execution: ResolvedLiminaConfig['concurrency'] = {},
  rootDirectory = '/workspace',
): ResolvedLiminaConfig {
  return {
    governanceRoot: {
      kind: 'single-package',
      rootDir: rootDirectory,
      manifestPath: path.join(rootDirectory, 'package.json'),
      manifest: {},
    },
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
    concurrency: execution,
  };
}

function createPreflight(rootDirectory: string): LiminaPreflightManager {
  return new LiminaPreflightManager({
    config: withFixtureGovernanceRoot(
      createConfig({ tasks: 4 }, rootDirectory),
    ),
    generatedGraphProvider: async () =>
      ({ artifactPlan: { changes: [] } }) as never,
  });
}

function createBufferedFlow(isInteractive = true): {
  chunks: string[];
  flow: LiminaFlowReporter;
} {
  const chunks: string[] = [];

  return {
    chunks,
    flow: new LiminaFlowReporter({
      env: isInteractive ? {} : { CI: 'true' },
      ...(isInteractive && { forceTty: true }),
      output: {
        write: (message) => {
          chunks.push(message);
        },
      },
      stdout: isInteractive ? { columns: 80, isTTY: true } : { isTTY: false },
    }),
  };
}

function createTask(id: string, options: TaskOptions = {}): ExecutionTask {
  return {
    after: options.after?.map(taskId),
    failPolicy: options.failPolicy ?? 'continue',
    generation: options.generation ?? 0,
    id: taskId(id),
    invalidatesPreflight: options.invalidatesPreflight,
    issueTask: options.issueTask ?? 'graph:check',
    kind: options.kind ?? 'task',
    label: options.label ?? id,
    order: options.order ?? 0,
    ...(options.requiresSuccessOf && {
      requiresSuccessOf: options.requiresSuccessOf.map(taskId),
    }),
    resources: options.resources ?? {},
    run:
      options.run ??
      (async () => {
        options.onRun?.();
        if (options.delayMs) await delay(options.delayMs);
        return {
          issues: options.issues ?? [],
          status: options.passed === false ? 'failed' : 'passed',
        };
      }),
  };
}

const ordered = (...tasks: ExecutionTask[]): ExecutionTask[] =>
  tasks.map((entry, order) => ({ ...entry, order }));

const commandTask = (id: string, options: TaskOptions = {}): ExecutionTask =>
  createTask(id, {
    failPolicy: 'stop-pipeline',
    issueTask: 'command',
    kind: 'command',
    ...options,
  });

const advanceCommand = (id: string, options: TaskOptions = {}): ExecutionTask =>
  commandTask(id, { invalidatesPreflight: true, ...options });

function sourceTask(
  options: TaskOptions & {
    id?: string;
    sourceIssues?: readonly SourceCheckIssue[];
  } = {},
): ExecutionTask {
  const { id = 'source', sourceIssues, ...taskOptions } = options;

  return createTask(id, {
    issueTask: 'source:check',
    label: 'source:check',
    ...(sourceIssues !== undefined && {
      run: async () => ({
        issues: [],
        sourceSnapshot: { issues: sourceIssues, status: 'completed' },
        status: sourceIssues.length === 0 ? 'passed' : 'failed',
      }),
    }),
    ...taskOptions,
  });
}

function unusedSourceFinding(
  rootDirectory: string,
  relativeFilePath = 'src/unused.ts',
): SourceCheckIssue {
  const joinPath = rootDirectory === '/workspace' ? path.posix.join : path.join;

  return createSourceUnusedModuleFinding({
    externalCode: 'files',
    filePath: joinPath(rootDirectory, relativeFilePath),
    ownerDirectory: rootDirectory,
    ownerName: '@fixture/pkg',
    packageJsonPath: joinPath(rootDirectory, 'package.json'),
  });
}

async function runInTemporaryRoot<T>(
  run: (context: RootContext) => Promise<T>,
): Promise<T> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), 'limina-execution-'));
  await writeFile(path.join(rootDirectory, 'package.json'), '{}\n');

  const record = (tasks: ExecutionTask[], command = 'limina check') =>
    createCheckRunRecorder({
      command,
      plannedTasks: tasks,
      rootDir: rootDirectory,
    });
  const execute = (tasks: ExecutionTask[], options: ExecuteOptions = {}) => {
    const command = options.command ?? 'limina check';
    const checkRunRecorder =
      options.checkRunRecorder ??
      (options.record ? record(tasks, command) : undefined);

    return runExecutionTasks({
      ...(checkRunRecorder && { checkRunRecorder }),
      command,
      ...(options.flow && { flow: options.flow }),
      preflight: options.preflight ?? createPreflight(rootDirectory),
      rootDir: rootDirectory,
      ...(options.snapshotWriters && {
        snapshotWriters: options.snapshotWriters,
      }),
      tasks,
    });
  };

  try {
    return await run({
      execute,
      preflight: () => createPreflight(rootDirectory),
      readCheck: () => readCheckIssueSnapshot(rootDirectory),
      readSource: () => readSourceIssueSnapshot(rootDirectory),
      record,
      rootDirectory,
    });
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

const withRoot = (run: (context: RootContext) => Promise<void>) => () =>
  runInTemporaryRoot(run);

async function seedNotRunCheckSnapshot(rootDirectory: string): Promise<void> {
  await writeNotRunCheckIssueSnapshot({
    artifactNamespace: createLiminaArtifactNamespace({
      generation: 0,
      rootDir: rootDirectory,
    }),
    command: 'limina check',
    rootDir: rootDirectory,
  });
}

function interceptProject(
  recorder: ReturnType<typeof createCheckRunRecorder>,
  beforeProject: ReturnType<typeof createCheckRunRecorder>['project'],
): void {
  const originalProject = recorder.project;
  recorder.project = (identity, event) => {
    beforeProject(identity, event);
    originalProject(identity, event);
  };
}

it('reports buffered check durations in display order without timing the replay', () => {
  const items = createCheckItemAccumulator(
    () => 0,
    () => 1,
  );
  items.start('knip source usage');
  items.record('knip source usage', { durationMs: 137.25 });
  items.start('source import authority');
  items.record('source import authority', { durationMs: 0 });
  expect(items.getItems()).toMatchObject([
    { name: 'knip source usage', durationMs: 137.25 },
    { name: 'source import authority', durationMs: 0 },
  ]);
});

describe('validateExecutionPlan', () => {
  const validate = (tasks: ExecutionTask[]): void =>
    validateExecutionPlan({ tasks, userTaskCount: tasks.length });

  it('accepts generation zero and a valid continuous multi-generation plan', () => {
    expect(() => validate([createTask('only')])).not.toThrow();

    const plan = ordered(
      createTask('first'),
      advanceCommand('command', { after: ['first'] }),
      createTask('next', { after: ['command'], generation: 1 }),
    );
    expect(() => validate(plan)).not.toThrow();
  });

  it.each([
    [
      'does not start at zero',
      ordered(createTask('a', { generation: 1 })),
      /start at 0/u,
    ],
    [
      'contains a generation gap',
      ordered(
        advanceCommand('command'),
        createTask('later', { generation: 2 }),
      ),
      /continuous/u,
    ],
    [
      'rolls generation backward by order',
      ordered(
        createTask('zero'),
        createTask('one', { generation: 1 }),
        createTask('back', { generation: 0 }),
      ),
      /must not decrease/u,
    ],
  ] as const)('rejects a plan that %s', (_name, tasks, problem) => {
    expect(() => validate([...tasks])).toThrow(problem);
  });

  it('rejects dependencies on a future generation', () => {
    const plan = ordered(
      createTask('current', { requiresSuccessOf: ['future'] }),
      createTask('future', { generation: 1 }),
    );
    expect(() => validate(plan)).toThrow('future generation');
  });

  it('rejects missing, duplicate, and malformed advancement boundaries', () => {
    const cases: [ExecutionTask[], string][] = [
      [
        ordered(createTask('zero'), createTask('one', { generation: 1 })),
        'exactly one advancement',
      ],
      [
        ordered(advanceCommand('c1'), advanceCommand('c2')),
        'multiple advancement commands',
      ],
      [
        [createTask('not-command', { invalidatesPreflight: true })],
        'stop-pipeline command',
      ],
      [
        [
          commandTask('not-stopping', {
            failPolicy: 'continue',
            invalidatesPreflight: true,
          }),
        ],
        'stop-pipeline command',
      ],
      [
        ordered(advanceCommand('early'), createTask('tail')),
        'final task in its generation',
      ],
    ];

    for (const [tasks, expectedMessage] of cases) {
      expect(() => validate(tasks)).toThrow(expectedMessage);
    }
  });
});

describe('runPool', () => {
  it('returns an empty array for empty input', async () => {
    await expect(
      runPool({ concurrency: 2, items: [], run: (item) => item }),
    ).resolves.toEqual([]);
  });

  it('rejects invalid concurrency', async () => {
    await expect(
      runPool({ concurrency: 0, items: [1], run: (item) => item }),
    ).rejects.toThrow(/concurrency/u);
  });

  it('does not exceed max active workers', async () => {
    let activeCount = 0;
    let maxActiveCount = 0;

    await runPool({
      concurrency: 2,
      items: [1, 2, 3, 4],
      run: async (item) => {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        await delay(10);
        activeCount -= 1;
        return item;
      },
    });

    expect(maxActiveCount).toBe(2);
  });

  it('preserves result order', async () => {
    await expect(
      runPool({
        concurrency: 3,
        items: [30, 10, 20],
        run: async (item, index) => {
          await delay(item);
          return index;
        },
      }),
    ).resolves.toEqual([0, 1, 2]);
  });

  it('propagates errors without onError', async () => {
    await expect(
      runPool({
        concurrency: 2,
        items: [1],
        run: () => {
          throw new Error('failed');
        },
      }),
    ).rejects.toThrow('failed');
  });

  it('converts errors with onError', async () => {
    await expect(
      runPool({
        concurrency: 2,
        items: [1, 2],
        onError: (item) => item * 10,
        run: (item) => {
          if (item === 2) throw new Error('failed');
          return item;
        },
      }),
    ).resolves.toEqual([1, 20]);
  });

  it('settles each worker result before advancing to its next item', async () => {
    const events: string[] = [];

    await expect(
      runPool({
        concurrency: 2,
        items: [0, 1, 2, 3],
        onError: (item) => {
          events.push(`error:${item}`);
          return -1;
        },
        onResult: (item, result) => {
          events.push(`result:${item}:${result}`);
        },
        onStart: (item) => {
          events.push(`start:${item}`);
        },
        run: async (item) => {
          if (item === 1) throw new Error('failed');
          return item * 2;
        },
      }),
    ).resolves.toEqual([0, -1, 4, 6]);
    expect(events).toEqual([
      'start:0',
      'start:1',
      'result:0:0',
      'start:2',
      'error:1',
      'result:2:4',
      'start:3',
      'result:1:-1',
      'result:3:6',
    ]);
  });
});

describe('runPool fatal lifetime', () => {
  it.each(['runner', 'start', 'result', 'recovery'] as const)(
    'drains owned work and stops assignment after a fatal %s error',
    async (trigger) => {
      const events: string[] = [];
      const failure = new Error(trigger);
      const { promise: held, resolve: release } = Promise.withResolvers<void>();
      const recover = vi.fn(() => {
        if (trigger === 'recovery') throw failure;
        return -1;
      });
      const run = runPool({
        concurrency: 2,
        items: [0, 1, 2, 3],
        onStart: (item) => {
          events.push(`start:${item}`);
          if (trigger === 'start' && item === 1) throw failure;
        },
        onResult: (item) => {
          events.push(`result:${item}`);
          if (trigger === 'result' && item === 1) throw failure;
        },
        ...(trigger !== 'runner' && { onError: recover }),
        run: async (item) => {
          if (item === 0) await held;
          if (item === 1 && (trigger === 'runner' || trigger === 'recovery'))
            throw failure;
          events.push(`end:${item}`);
          return item;
        },
      });
      const outcome = (async () => {
        try {
          await run;
          return 'passed';
        } catch (error) {
          events.push('rejected');
          return error;
        }
      })();
      try {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(events).not.toContain('rejected');
        expect(events).not.toContain('start:2');
      } finally {
        release();
      }
      expect(await outcome).toBe(failure);
      expect(events.indexOf('end:0')).toBeLessThan(events.indexOf('rejected'));
      expect(events).not.toContain('start:2');
      expect(events.filter((event) => event === 'result:1')).toHaveLength(
        trigger === 'result' ? 1 : 0,
      );
      expect(recover).toHaveBeenCalledTimes(trigger === 'recovery' ? 1 : 0);
    },
  );

  it.each([undefined, null, 0, false])(
    'preserves a falsy fatal rejection (%s)',
    async (failure) => {
      await expect(
        runPool({
          concurrency: 1,
          items: [1, 2],
          run: () => {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
    },
  );
});

describe('ResourceLockSet', () => {
  it('allows read/read sharing', () => {
    const locks = new ResourceLockSet();
    locks.acquire('a', { read: ['graph'] });
    expect(locks.canAcquire({ read: ['graph'] })).toBe(true);
  });

  it('conflicts read/write and write/write', () => {
    const locks = new ResourceLockSet();
    locks.acquire('a', { read: ['graph'] });
    expect(locks.canAcquire({ write: ['graph'] })).toBe(false);

    locks.release('a');
    locks.acquire('b', { write: ['graph'] });
    expect(locks.canAcquire({ write: ['graph'] })).toBe(false);
  });

  it('conflicts exclusive resources with all access kinds', () => {
    const locks = new ResourceLockSet();
    locks.acquire('a', { exclusive: ['workspace'] });
    expect(locks.canAcquire({ read: ['workspace'] })).toBe(false);
    expect(locks.canAcquire({ write: ['workspace'] })).toBe(false);
    expect(locks.canAcquire({ exclusive: ['workspace'] })).toBe(false);
  });

  it('release removes locks', () => {
    const locks = new ResourceLockSet();
    locks.acquire('a', { write: ['graph'] });
    locks.release('a');
    expect(locks.canAcquire({ read: ['graph'] })).toBe(true);
  });
});

describe('sortCollectedIssues', () => {
  it('sorts by task order and stable issue fields', () => {
    const sorted = sortCollectedIssues([
      {
        issues: [
          createIssue({ code: 'B', reason: 'z', title: 'late' }),
          createIssue({
            code: 'A',
            filePath: 'b.ts',
            reason: 'z',
            title: 'late',
          }),
          createIssue({
            code: 'A',
            filePath: 'a.ts',
            reason: 'z',
            title: 'late',
          }),
        ],
        taskId: 'second',
        taskOrder: 1,
      },
      {
        issues: [
          createIssue({ code: 'Z', reason: 'first task', title: 'early' }),
        ],
        taskId: 'first',
        taskOrder: 0,
      },
    ]);

    expect(
      sorted.map((issue) => `${issue.code}:${issue.filePath ?? ''}`),
    ).toEqual(['Z:', 'A:a.ts', 'A:b.ts', 'B:']);
  });

  it('keeps canonical non-ASCII ordering independent of localeCompare', () => {
    const input = [
      {
        issues: [
          createIssue({ filePath: 'ä.ts', id: 'umlaut' }),
          createIssue({ filePath: 'z.ts', id: 'ascii' }),
        ],
        taskId: 'source',
        taskOrder: 0,
      },
    ];
    const baseline = sortCollectedIssues(input).map((issue) => issue.id);
    const localeCompare = vi
      .spyOn(String.prototype, 'localeCompare')
      .mockImplementation(function invertedLocaleCompare(
        this: string,
        other: string,
      ) {
        return this < other ? 1 : this > other ? -1 : 0;
      });

    try {
      expect(sortCollectedIssues(input).map((issue) => issue.id)).toEqual(
        baseline,
      );
      expect(baseline).toEqual(['ascii', 'umlaut']);
      expect(localeCompare).not.toHaveBeenCalled();
    } finally {
      localeCompare.mockRestore();
    }
  });
});

describe('execution concurrency resolution', () => {
  it('resolves conservative auto defaults', () => {
    const shared = {
      availableParallelism: () => 8,
      config: createConfig(),
      itemCount: 10,
    };

    expect(resolveTaskConcurrency(shared)).toBe(4);
    expect(resolveCheckerBuildConcurrency(shared)).toBe(8);
    expect(resolvePackageEntryConcurrency(shared)).toBe(4);
  });

  it('clamps explicit concurrency to the item count', () => {
    const config = createConfig({
      checkerTypecheck: 7,
      releaseEntries: 5,
      tasks: 10,
    });

    expect(resolveTaskConcurrency({ config, itemCount: 3 })).toBe(3);
    expect(resolveCheckerTypecheckConcurrency({ config, itemCount: 2 })).toBe(
      2,
    );
    expect(resolveReleaseEntryConcurrency({ config, itemCount: 1 })).toBe(1);
  });
});

describe('runExecutionTasks', () => {
  it(
    'does not publish an attempt when execution plan validation fails',
    withRoot(async ({ execute, rootDirectory }) => {
      const duplicate = createTask('duplicate');
      await expect(execute([duplicate, { ...duplicate }])).rejects.toThrow();
      await expect(
        access(getCheckAttemptPaths(rootDirectory).latestAttempt),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }),
  );

  it(
    'does not create scheduler context or start tasks when attempt publication fails',
    withRoot(async ({ execute, rootDirectory }) => {
      const paths = getCheckAttemptPaths(rootDirectory);
      await mkdir(paths.checkDir, { recursive: true });
      await writeFile(paths.latestAttempt, '{broken\n');
      let isRan = false;
      const tasks = [
        createTask('must-not-run', {
          onRun: () => {
            isRan = true;
          },
        }),
      ];

      await expect(execute(tasks)).rejects.toThrow(
        'cannot be allocated safely',
      );
      expect(isRan).toBe(false);
    }),
  );

  it(
    'renders task tree progress without replaying completed stats items',
    withRoot(async ({ execute }) => {
      const { chunks, flow } = createBufferedFlow();
      const tasks = ordered(
        createTask('graph', {
          label: 'graph check',
          run: async (context) => {
            const item = context.progress?.startItem('source graph routes');
            item?.pass(undefined, { elapsedTimeMs: 5 });

            return {
              issues: [],
              stats: {
                items: [
                  createCheckItemStats({
                    name: 'stats replay should stay hidden',
                    total: 1,
                  }),
                ],
                passed: 1,
                total: 1,
              },
              status: 'passed',
            };
          },
        }),
        createTask('source'),
      );

      await execute(tasks, { flow });

      const output = chunks.join('');
      expect(output).toContain('◇    graph check\n');
      expect(output).toContain('◇    source\n');
      expect(output).toContain(
        `${green('◆')}      source graph routes (5ms)\n`,
      );
      expect(output).toMatch(/graph check \((?:<?\d+ms|\d+\.\d+s) total\)/u);
      expect(output).not.toContain('stats replay should stay hidden');
    }),
  );

  it(
    'marks blocked tree tasks as skipped with blocked-by context',
    withRoot(async ({ execute }) => {
      const { chunks, flow } = createBufferedFlow();
      const tasks = ordered(
        createTask('a', { failPolicy: 'stop-pipeline', passed: false }),
        createTask('b', { after: ['a'] }),
      );

      await execute(tasks, { command: 'limina check demo', flow });
      expect(chunks.join('')).toContain('◇    b (skipped after "a" failed)\n');
    }),
  );

  it.each<
    readonly [
      string,
      {
        assertPassed?: boolean;
        expectedMaxActive: number;
        resources?: [ResourceRequest, ResourceRequest];
      },
    ]
  >([
    [
      'runs independent tasks concurrently',
      { assertPassed: true, expectedMaxActive: 2 },
    ],
    [
      'waits for conflicting resources',
      {
        expectedMaxActive: 1,
        resources: [{ write: ['graph'] }, { read: ['graph'] }],
      },
    ],
  ])('%s', async (_name, { assertPassed, expectedMaxActive, resources }) => {
    await runInTemporaryRoot(async ({ execute }) => {
      let activeCount = 0;
      let maxActiveCount = 0;
      const onRun = () => {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        setTimeout(() => {
          activeCount -= 1;
        }, 15);
      };
      const tasks = ordered(
        createTask('a', {
          delayMs: 20,
          onRun,
          ...(resources && { resources: resources[0] }),
        }),
        createTask('b', {
          delayMs: 20,
          onRun,
          ...(resources && { resources: resources[1] }),
        }),
      );
      const result = await execute(tasks);

      if (assertPassed) expect(result.passed).toBe(true);
      expect(maxActiveCount).toBe(expectedMaxActive);
    });
  });

  it(
    'waits for dependencies',
    withRoot(async ({ execute }) => {
      const calls: string[] = [];
      const tasks = ordered(
        createTask('a', {
          delayMs: 10,
          onRun: () => {
            calls.push('a');
          },
        }),
        createTask('b', {
          after: ['a'],
          onRun: () => {
            calls.push('b');
          },
        }),
      );

      await execute(tasks);
      expect(calls).toEqual(['a', 'b']);
    }),
  );

  it(
    'continues independent tasks after a continue-policy failure',
    withRoot(async ({ execute }) => {
      const result = await execute(
        ordered(createTask('a', { passed: false }), createTask('b')),
      );

      expect(result.passed).toBe(false);
      expect(result.results.map((entry) => entry.status)).toEqual([
        'failed',
        'passed',
      ]);
    }),
  );

  it(
    'blocks only requiresSuccessOf consumers after dependency failure',
    withRoot(async ({ execute }) => {
      let isAfterRan = false;
      let isRequiredRan = false;
      const tasks = ordered(
        createTask('failed', { passed: false }),
        createTask('after', {
          after: ['failed'],
          onRun: () => {
            isAfterRan = true;
          },
        }),
        createTask('required', {
          onRun: () => {
            isRequiredRan = true;
          },
          requiresSuccessOf: ['failed'],
        }),
      );
      const result = await execute(tasks);

      expect(isAfterRan).toBe(true);
      expect(isRequiredRan).toBe(false);
      expect(result.results.map((entry) => entry.status)).toEqual([
        'failed',
        'passed',
        'blocked',
      ]);
    }),
  );

  it(
    'preserves the original failed root through transitive dependency blocks',
    withRoot(async ({ execute, readCheck }) => {
      const failed = createTask('a', { passed: false });
      const tasks = ordered(
        failed,
        createTask('b', { requiresSuccessOf: ['a'] }),
        createTask('c', { requiresSuccessOf: ['b'] }),
      );

      await execute(tasks, { record: true });
      const snapshot = await readCheck();
      const expectedBlocker = { id: failed.id, label: failed.label };

      expect(
        snapshot?.run?.tasks.slice(1).map((task) => task.blockedBy),
      ).toEqual([expectedBlocker, expectedBlocker]);
      expect(snapshot?.run?.blockedBy).toEqual(expectedBlocker);
    }),
  );

  it(
    'selects the first failed dependency in plan order regardless of timing',
    withRoot(async ({ execute, readCheck }) => {
      const first = createTask('first', { delayMs: 20, passed: false });
      const tasks = ordered(
        first,
        createTask('second', { passed: false }),
        createTask('consumer', { requiresSuccessOf: ['second', 'first'] }),
      );

      await execute(tasks, { record: true });
      expect((await readCheck())?.run?.tasks[2]).toMatchObject({
        blockedBy: { id: first.id, label: first.label },
        state: 'blocked',
      });
    }),
  );

  it('uses a skipped dependency root cause without parsing its reason', () => {
    const failedCommand = advanceCommand('command');
    const skipped = createTask('skipped', { order: 1 });
    const outcome: ExecutionTaskOutcome = {
      causedBy: { id: failedCommand.id, label: failedCommand.label },
      reason: 'arbitrary localized text',
      status: 'skipped',
    };

    expect(resolveRootBlocker(skipped, outcome)).toEqual(outcome.causedBy);
    expect(() =>
      createCompletedRunOutcome(
        [skipped],
        new Map([
          [
            skipped.id,
            {
              reason: 'missing root',
              status: 'skipped',
            } as ExecutionTaskOutcome,
          ],
        ]),
      ),
    ).toThrow('missing its root cause');
  });

  it(
    'classifies materializer rejection and blocks every segment consumer',
    withRoot(async ({ execute, readCheck }) => {
      const materializer = createTask('materializer', {
        issueTask: 'graph:materialize',
        kind: 'preparation',
        label: 'graph:materialize',
        run: async () => {
          throw new Error('disk rejected generated artifacts');
        },
      });
      const consumerNames = [
        'graph:check',
        'source:check',
        'proof:check',
        'graph:prepare',
        'checker:build',
        'checker:typecheck',
      ] as const;
      const consumerRuns = consumerNames.map(() => vi.fn());
      const tasks = ordered(
        materializer,
        ...consumerNames.map((issueTask, index) =>
          createTask(`consumer-${index}`, {
            issueTask,
            label: issueTask,
            onRun: consumerRuns[index],
            requiresSuccessOf: ['materializer'],
          }),
        ),
      );
      const result = await execute(tasks, { record: true });
      const snapshot = await readCheck();

      expect(result.results.map((entry) => entry.status)).toEqual([
        'failed',
        ...consumerNames.map(() => 'blocked' as const),
      ]);
      for (const run of consumerRuns) expect(run).not.toHaveBeenCalled();
      expect(snapshot?.issues[0]).toMatchObject({
        code: 'LIMINA_GRAPH_MATERIALIZE_FAILED',
        domain: 'graph',
        id: expect.any(String),
        severity: 'error',
        task: 'graph:materialize',
      });
      const blockedTasks = snapshot?.run?.tasks.slice(1) ?? [];
      for (const task of blockedTasks) {
        expect(task).toMatchObject({
          blockedBy: { id: materializer.id, label: materializer.label },
          state: 'blocked',
        });
      }
    }),
  );

  it(
    'keeps a workspace validation failure authoritative when its snapshot write fails',
    withRoot(async ({ execute }) => {
      const validation = createTask('workspace-validation', {
        issueTask: 'workspace:validate',
        issues: [
          createIssue({
            code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
            task: 'workspace:validate',
          }),
        ],
        kind: 'preparation',
        label: 'workspace:validate',
        passed: false,
      });
      const { chunks, flow } = createBufferedFlow();
      const writeCheck = vi.fn(async () => {
        throw new Error('snapshot storage unavailable');
      });
      const writeSource = vi.fn(async () => {});
      const result = await execute([validation], {
        flow,
        snapshotWriters: { writeCheck, writeSource },
      });

      expect(result.passed).toBe(false);
      expect(result.issues).toEqual([
        expect.objectContaining({
          code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
          task: 'workspace:validate',
        }),
      ]);
      expect(writeCheck).toHaveBeenCalledOnce();
      expect(writeSource).not.toHaveBeenCalled();
      expect(chunks.join('')).toContain(
        'the original check failure remains authoritative',
      );
    }),
  );

  it(
    'joins already running work before returning a stop-policy result',
    withRoot(async ({ execute }) => {
      let isJoined = false;
      const tasks = ordered(
        createTask('running', {
          delayMs: 30,
          onRun: () => {
            setTimeout(() => {
              isJoined = true;
            }, 25);
          },
        }),
        commandTask('command', { passed: false }),
      );

      await execute(tasks, { command: 'limina check demo' });
      expect(isJoined).toBe(true);
    }),
  );

  it(
    'keeps a runner behind the start gate until projections succeed',
    withRoot(async ({ execute, record }) => {
      let isRunnerStarted = false;
      const task = createTask('gated', {
        onRun: () => {
          isRunnerStarted = true;
        },
      });
      const recorder = record([task]);
      interceptProject(recorder, (_identity, event) => {
        if (event.type === 'start') expect(isRunnerStarted).toBe(false);
      });

      await execute([task], { checkRunRecorder: recorder });
      expect(isRunnerStarted).toBe(true);
    }),
  );

  it(
    'joins running work and leaves dependent tasks unstarted when governance is cancelled',
    withRoot(async ({ execute, readCheck, rootDirectory }) => {
      const controller = new AbortController();
      const error = new Error('Workspace changed');
      const cancelled = Promise.withResolvers<void>();
      const running = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const events: string[] = [];
      const tasks = ordered(
        createTask('running', {
          run: async () => {
            running.resolve();
            await release.promise;
            events.push('joined');
            return { status: 'passed', issues: [] };
          },
        }),
        createTask('cancel', {
          run: async () => {
            await running.promise;
            controller.abort(error);
            cancelled.resolve();
            return { status: 'passed', issues: [] };
          },
        }),
        createTask('pending', {
          after: ['cancel'],
          onRun: () => {
            events.push('unexpected');
          },
        }),
      );
      const settled = withRequestSignal(controller.signal, async () => {
        try {
          await execute(tasks);
        } finally {
          events.push('settled');
        }
      });
      await cancelled.promise;
      expect(events).toEqual([]);
      release.resolve();
      await expect(settled).rejects.toBe(error);
      expect(events).toEqual(['joined', 'settled']);
      expect(await readCheck()).toBeNull();
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({ state: 'aborted' });
    }),
  );

  it(
    'aborts an unstarted runner and joins existing work on recorder projection failure',
    withRoot(async ({ execute, readCheck, record }) => {
      let isFirstJoined = false;
      let isSecondStarted = false;
      const second = createTask('second', {
        onRun: () => {
          isSecondStarted = true;
        },
      });
      const tasks = ordered(
        createTask('first', {
          delayMs: 30,
          onRun: () => {
            setTimeout(() => {
              isFirstJoined = true;
            }, 25);
          },
        }),
        second,
      );
      const recorder = record(tasks);
      interceptProject(recorder, (identity, event) => {
        if (identity.id === second.id && event.type === 'start') {
          throw new Error('recorder start projection failed');
        }
      });

      await expect(
        execute(tasks, { checkRunRecorder: recorder }),
      ).rejects.toThrow('recorder start projection failed');
      expect(isFirstJoined).toBe(true);
      expect(isSecondStarted).toBe(false);
      expect(await readCheck()).toBeNull();
      expect(
        recorder
          .getRunSummary()
          .tasks.some((entry) => entry.state === 'running'),
      ).toBe(false);
    }),
  );

  it(
    'does not lose or start a runner when flow start projection fails',
    withRoot(async ({ execute, readCheck }) => {
      let isRunnerStarted = false;
      let isCleanupFailed = false;
      const task = createTask('flow-failure', {
        onRun: () => {
          isRunnerStarted = true;
        },
      });
      const node = {
        block() {},
        child: () => node,
        children: () => [],
        fail() {
          isCleanupFailed = true;
        },
        pass() {},
        skip() {},
        start() {
          throw new Error('flow start projection failed');
        },
      };
      const flow = { tree: () => node } as unknown as LiminaFlowReporter;

      await expect(execute([task], { flow })).rejects.toThrow(
        'flow start projection failed',
      );
      expect(isRunnerStarted).toBe(false);
      expect(isCleanupFailed).toBe(true);
      expect(await readCheck()).toBeNull();
    }),
  );

  it(
    'blocks remaining ordered work after a block-policy failure',
    withRoot(async ({ execute, readCheck }) => {
      const tasks = ordered(
        createTask('a', { failPolicy: 'stop-pipeline', passed: false }),
        createTask('b', { after: ['a'] }),
      );
      const result = await execute(tasks, {
        command: 'limina check demo',
        record: true,
      });
      const snapshot = await readCheck();

      expect(result.results.map((entry) => entry.status)).toEqual([
        'failed',
        'skipped',
      ]);
      expect(snapshot?.run?.result).toBe('blocked');
      expect(snapshot?.run?.tasks.map((task) => task.state)).toEqual([
        'failed',
        'skipped',
      ]);
    }),
  );

  it(
    'starts a new generation after repository-mutating tasks finish',
    withRoot(async ({ execute, preflight: buildPreflight }) => {
      const preflight = buildPreflight();
      await execute([advanceCommand('a', { issueTask: 'graph:check' })], {
        preflight,
      });
      expect(preflight.run.generation).toBe('1');
    }),
  );

  it(
    'rejects runtime generation drift before lock acquisition or runner start',
    withRoot(
      async ({ execute, preflight: buildPreflight, readCheck, record }) => {
        const preflight = buildPreflight();
        createPreflightGenerationController(preflight).startNextGeneration();
        let isRunnerStarted = false;
        const task = createTask('stale', {
          onRun: () => {
            isRunnerStarted = true;
          },
          resources: { write: ['repository'] },
        });
        const recorder = record([task]);
        const acquire = vi.spyOn(ResourceLockSet.prototype, 'acquire');

        try {
          await expect(
            execute([task], { checkRunRecorder: recorder, preflight }),
          ).rejects.toThrow('active repository generation is 1');
          expect(isRunnerStarted).toBe(false);
          expect(acquire).not.toHaveBeenCalled();
          expect(recorder.getRunSummary().tasks[0]?.state).toBe('planned');
          expect(preflight.run.generation).toBe('1');
          expect(await readCheck()).toBeNull();
        } finally {
          acquire.mockRestore();
        }
      },
    ),
  );

  it(
    'writes deterministic issue order by task order',
    withRoot(async ({ execute, readCheck }) => {
      const tasks = ordered(
        createTask('a', {
          issues: [
            createIssue({
              code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
            }),
          ],
          passed: false,
        }),
        createTask('b', {
          issues: [
            createIssue({
              code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
            }),
          ],
          passed: false,
        }),
      );
      await execute(tasks);
      expect((await readCheck())?.issues.map((issue) => issue.code)).toEqual([
        LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
        LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
      ]);
    }),
  );

  it.each([
    { issues: [] as SourceCheckIssue[], label: 'empty' },
    { issues: [unusedSourceFinding('/workspace')], label: 'non-empty' },
  ])('writes an authoritative $label source snapshot', async ({ issues }) => {
    await runInTemporaryRoot(async ({ execute, readCheck, readSource }) => {
      await execute([sourceTask({ sourceIssues: issues })]);
      expect(await readSource()).toMatchObject({
        issues: issues.map(({ code, ownerName }) => ({ code, ownerName })),
        status: 'completed',
      });
      expect((await readCheck())?.issues).toHaveLength(issues.length);
    });
  });

  it.each([
    { commandPassed: true, label: 'successful' },
    { commandPassed: false, label: 'failed' },
  ])(
    'invalidates source inventory after a $label terminal command while preserving issues',
    async ({ commandPassed }) => {
      await runInTemporaryRoot(
        async ({
          execute,
          preflight: buildPreflight,
          readCheck,
          readSource,
          rootDirectory,
        }) => {
          const preflight = buildPreflight();
          const sourceIssue = unusedSourceFinding(
            rootDirectory,
            'src/old-generation.ts',
          );
          await execute(
            ordered(
              sourceTask({ sourceIssues: [sourceIssue] }),
              advanceCommand('command', {
                after: ['source'],
                passed: commandPassed,
              }),
            ),
            { preflight },
          );

          expect(preflight.run.generation).toBe('1');
          expect(await readSource()).toMatchObject({
            issues: [],
            status: 'not-run',
          });
          expect((await readCheck())?.issues).toEqual([
            UNUSED_SOURCE_CHECK_ISSUE,
          ]);
        },
      );
    },
  );

  it(
    'commits only the last source occurrence when it matches final generation',
    withRoot(
      async ({
        execute,
        preflight: buildPreflight,
        readCheck,
        readSource,
        rootDirectory,
      }) => {
        const preflight = buildPreflight();
        const oldIssue = unusedSourceFinding(
          rootDirectory,
          'src/old-generation.ts',
        );
        await execute(
          ordered(
            sourceTask({ id: 'source-0', sourceIssues: [oldIssue] }),
            advanceCommand('command', { after: ['source-0'] }),
            sourceTask({
              after: ['command'],
              generation: 1,
              id: 'source-1',
              sourceIssues: [],
            }),
          ),
          { preflight },
        );

        expect(preflight.run.generation).toBe('1');
        expect(await readSource()).toMatchObject({
          issues: [],
          status: 'completed',
        });
        expect((await readCheck())?.issues).toEqual([
          UNUSED_SOURCE_CHECK_ISSUE,
        ]);
      },
    ),
  );

  it(
    'keeps final-generation source authority across non-invalidating work',
    withRoot(async ({ execute, readSource }) => {
      await execute(
        ordered(
          sourceTask({ sourceIssues: [] }),
          createTask('proof', { after: ['source'] }),
        ),
      );
      expect(await readSource()).toMatchObject({ status: 'completed' });
    }),
  );

  it.each<
    readonly [string, () => ExecutionTask[], { checkEmptyIssues?: boolean }]
  >([
    [
      'writes not-run when source analysis fails before producing authority',
      () => [sourceTask({ passed: false })],
      { checkEmptyIssues: true },
    ],
    [
      'writes not-run when a source task is skipped by stop policy',
      () =>
        ordered(
          commandTask('command', { passed: false }),
          sourceTask({ after: ['command'] }),
        ),
      {},
    ],
  ])('%s', async (_name, createTasks, { checkEmptyIssues }) => {
    await runInTemporaryRoot(async ({ execute, readSource }) => {
      await execute(createTasks());
      expect(await readSource()).toMatchObject({
        ...(checkEmptyIssues && { issues: [] }),
        status: 'not-run',
      });
    });
  });

  it(
    'does not touch an existing source snapshot when the plan has no source task',
    withRoot(async ({ execute, readSource, rootDirectory }) => {
      await writeSourceIssueSnapshotOnly(
        createLiminaArtifactNamespace({
          generation: 0,
          rootDir: rootDirectory,
        }),
        {
          command: 'previous',
          createdAt: '2026-07-14T00:00:00.000Z',
          issues: [
            {
              code: SOURCE_ISSUE_CODES.unusedModule,
              ownerName: '@fixture/old',
            },
          ],
          status: 'completed',
          version: 2,
        },
      );
      await execute([createTask('graph')]);
      expect(await readSource()).toMatchObject({
        command: 'previous',
        issues: [{ ownerName: '@fixture/old' }],
      });
    }),
  );

  it(
    'does not commit completed check state when the source writer fails',
    withRoot(async ({ execute, readCheck, rootDirectory }) => {
      await seedNotRunCheckSnapshot(rootDirectory);
      const sourcePath = getSourceIssueSnapshotPath(rootDirectory);
      await rm(sourcePath, { force: true, recursive: true });
      await mkdir(sourcePath, { recursive: true });

      const tasks = [sourceTask({ sourceIssues: [] })];
      await expect(execute(tasks)).rejects.toBeDefined();
      expect(await readCheck()).toMatchObject({ status: 'not-run' });
    }),
  );

  it(
    'keeps the source snapshot when the following check write fails',
    withRoot(async ({ execute, readCheck, readSource, rootDirectory }) => {
      const source = sourceTask({
        sourceIssues: [unusedSourceFinding(rootDirectory)],
      });
      const writeCheck = vi.fn(async () => {
        throw new Error('injected check snapshot write failure');
      });
      const executionResult = await execute([source], {
        snapshotWriters: {
          writeCheck,
          writeSource: writeSourceIssueSnapshotOnly,
        },
      });

      expect(executionResult.passed).toBe(false);
      expect(writeCheck).toHaveBeenCalledOnce();
      await expect(
        access(getSourceIssueSnapshotPath(rootDirectory)),
      ).resolves.toBe(undefined);
      await expect(readCheck()).resolves.toBeNull();
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({ snapshot: null, state: 'persistence-failed' });

      await writeFile(
        path.join(rootDirectory, 'limina.config.mjs'),
        'export default {};\n',
      );
      await writeFile(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages: []\n',
      );
      const cliPath = fileURLToPath(
        new URL('../../bin/limina.js', import.meta.url),
      );
      await expect(
        execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'check',
            '--issues',
          ],
          { cwd: rootDirectory, env: { ...process.env, CI: 'true' } },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stdout: expect.stringContaining(
          'latest check attempt could not persist',
        ),
      });
      await expect(readSource()).resolves.toMatchObject({
        issues: [
          { code: SOURCE_ISSUE_CODES.unusedModule, ownerName: '@fixture/pkg' },
        ],
        status: 'completed',
        version: 2,
      });
    }),
  );

  it(
    'keeps check not-run until the authoritative source write settles',
    withRoot(async ({ execute, readCheck, rootDirectory }) => {
      await seedNotRunCheckSnapshot(rootDirectory);
      const writes: string[] = [];

      await execute([sourceTask({ sourceIssues: [] })], {
        snapshotWriters: {
          async writeCheck(namespace, snapshot) {
            writes.push(`check:${snapshot.status}`);
            await writeCheckIssueSnapshotOnly(namespace, snapshot);
          },
          async writeSource(namespace, snapshot) {
            writes.push(`source:${snapshot.status}`);
            await writeSourceIssueSnapshotOnly(namespace, snapshot);
            expect(await readCheck()).toMatchObject({ status: 'not-run' });
          },
        },
      });

      expect(writes).toEqual(['source:completed', 'check:completed']);
      expect(await readCheck()).toMatchObject({ status: 'completed' });
    }),
  );
});

describe('checker target snapshot projection', () => {
  it(
    'preserves CheckerTargetId and root blocker identity inside one execution task',
    withRoot(async ({ execute, readCheck }) => {
      const providerId = createCheckerTargetId(['test', 'provider']);
      const consumerId = createCheckerTargetId(['test', 'consumer']);
      const task = createTask('execution:checker-build', {
        issueTask: 'checker:build',
        label: 'checker:build',
        run: async () => ({
          issues: [],
          stats: {
            items: [
              {
                ...createCheckItemStats({
                  issues: 1,
                  name: 'provider',
                  total: 1,
                }),
                id: providerId,
                itemKind: 'checker-target',
                status: 'failed',
              },
              {
                ...createCheckItemStats({
                  issues: 1,
                  name: 'consumer',
                  total: 1,
                }),
                blockedBy: [{ id: providerId, name: 'provider' }],
                id: consumerId,
                itemKind: 'checker-target',
                status: 'blocked',
              },
            ],
            passed: 0,
            total: 2,
          },
          status: 'failed',
        }),
      });

      await execute([task], { record: true });

      const snapshot = await readCheck();
      expect(snapshot?.run?.tasks).toHaveLength(1);
      expect(snapshot?.run?.tasks[0]?.id).toBe(task.id);
      expect(snapshot?.run?.tasks[0]?.checkItems?.[1]).toMatchObject({
        blockedBy: [{ id: providerId, name: 'provider' }],
        id: consumerId,
        status: 'blocked',
      });
    }),
  );

  it(
    'emits a live flow node and records cachePublishDurationMs when analysis cache is enabled',
    withRoot(async ({ execute, readCheck, rootDirectory }) => {
      const config = withFixtureGovernanceRoot(
        createConfig({ tasks: 4 }, rootDirectory),
      );
      const preflight = LiminaPreflightManager.forCliCheck({
        analysisCache: true,
        config,
      });
      const { chunks, flow } = createBufferedFlow(false);
      const task = createTask('execution:noop', { label: 'graph:check' });

      try {
        await execute([task], { flow, preflight, record: true });
        await flow.close();

        const snapshot = await readCheck();
        expect(snapshot?.run?.cachePublishDurationMs).toBeGreaterThanOrEqual(0);
        expect(chunks.join('')).toMatch(
          /\[pass\] publish analysis cache \((?:<\d+ms|\d+ms|\d+\.\d+s)\)/u,
        );
      } finally {
        preflight.dispose();
      }
    }),
  );
});

describe('execution task lifecycle guard', () => {
  it('accepts only the declared planned/running terminal transitions', () => {
    const validTransitions: [
      TaskLifecycleState,
      TaskLifecycleEvent,
      TaskLifecycleState,
    ][] = [
      [
        'planned',
        { startedAt: '2026-07-14T00:00:00.000Z', type: 'start' },
        'running',
      ],
      [
        'running',
        {
          completedAt: '2026-07-14T00:00:01.000Z',
          durationMs: 1000,
          type: 'pass',
        },
        'passed',
      ],
      [
        'running',
        {
          completedAt: '2026-07-14T00:00:01.000Z',
          durationMs: 1000,
          type: 'fail',
        },
        'failed',
      ],
      [
        'planned',
        {
          blockedBy: { id: taskId('provider'), label: 'provider' },
          type: 'block',
        },
        'blocked',
      ],
      ['planned', { reason: 'stop policy', type: 'skip' }, 'skipped'],
    ];

    for (const [from, event, expected] of validTransitions) {
      expect(transitionTask(from, event)).toBe(expected);
    }
  });

  it('rejects running to blocked and every terminal restart', () => {
    expect(() =>
      transitionTask('running', {
        blockedBy: { id: taskId('provider'), label: 'provider' },
        type: 'block',
      }),
    ).toThrow(/Invalid execution task transition/u);
    for (const terminal of [
      'passed',
      'failed',
      'blocked',
      'skipped',
    ] as const) {
      expect(() =>
        transitionTask(terminal, {
          startedAt: '2026-07-14T00:00:00.000Z',
          type: 'start',
        }),
      ).toThrow(/Invalid execution task transition/u);
    }
  });

  it('streams interactive live governance phases with fallback reset and keeps non-TTY buffered', async () => {
    const interactiveChunks: string[] = [];
    const interactiveFlow = new LiminaFlowReporter({
      env: {},
      forceTty: true,
      stdout: {
        columns: 120,
        isTTY: true,
        write: (message: string | Uint8Array) => {
          interactiveChunks.push(
            message instanceof Uint8Array
              ? Buffer.from(message).toString()
              : message,
          );
          return true;
        },
      },
    });
    const node = interactiveFlow.tree('source check', {
      collapseChildrenOnPass: true,
    });
    node.start();
    const progress = createTaskProgressReporter(node);
    const live = createInteractiveLivePhaseTracker(progress, [
      'prepare source check inputs',
      'source graph routes',
      'knip source usage',
    ]);
    expect(live).toBeDefined();

    live!.start('prepare source check inputs');
    live!.finish('prepare source check inputs', true, { durationMs: 12 });
    live!.start('source graph routes');
    live!.finish('source graph routes', true, {
      isCacheHit: true,
      durationMs: 0.5,
    });
    expect(interactiveChunks.join('')).toContain(
      'source graph routes (cached)',
    );
    live!.start('knip source usage');
    expect(interactiveChunks.join('')).toContain('knip source usage');

    // Simulating daemon fallback clears partial children so local execution re-plans cleanly.
    live!.reset();
    const fallbackItems = createCheckItemAccumulator(
      () => 0,
      () => 0,
      { plannedItems: ['source graph routes'], progress },
    );
    await fallbackItems.observe('prepare proof inputs', () =>
      Promise.resolve(),
    );
    const afterReset = interactiveChunks.at(-1) ?? '';
    expect(afterReset).toContain('prepare proof inputs');
    expect(afterReset).not.toContain('knip source usage');

    const nonTtyChunks: string[] = [];
    const nonTtyFlow = new LiminaFlowReporter({
      env: { CI: 'true' },
      forceTty: false,
      output: {
        write: (message) => {
          nonTtyChunks.push(message);
        },
      },
      stdout: { isTTY: false },
    });
    const nonTtyNode = nonTtyFlow.tree('source check');
    expect(
      createInteractiveLivePhaseTracker(
        createTaskProgressReporter(nonTtyNode),
        ['source graph routes'],
      ),
    ).toBeUndefined();
    expect(nonTtyChunks).toEqual([]);
    const buffered = createCheckItemAccumulator(
      () => 0,
      () => 0,
      { progress: createTaskProgressReporter(nonTtyNode) },
    );
    buffered.record('source graph routes', { durationMs: 0.1 });
    buffered.record('tsconfig governance', { isCacheHit: true, durationMs: 0 });
    buffered.record('source project ownership', {
      isCacheHit: true,
      durationMs: 1,
    });
    expect(nonTtyChunks.join('')).toContain('source graph routes (<1ms)');
    expect(nonTtyChunks.join('')).toContain('tsconfig governance (cached)');
    expect(nonTtyChunks.join('')).toContain('source project ownership (1ms)');
  });
});
