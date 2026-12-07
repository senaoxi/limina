import type { ResolvedLiminaConfig } from '#config/runner';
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
import { ResourceLockSet, type ResourceRequest } from '../execution/resources';
import { createCheckRunRecorder } from '../execution/run-recorder';
import { transitionTask } from '../execution/state-store';
import { createCheckItemStats } from '../execution/stats';
import type { ExecutionTask, ExecutionTaskOutcome } from '../execution/tasks';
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

function createIssue(overrides: Partial<LiminaCheckIssue>): LiminaCheckIssue {
  return {
    code: 'TEST',
    reason: 'reason',
    task: 'graph:check',
    title: 'Issue',
    ...overrides,
  };
}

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

async function withTemporaryRoot<T>(
  run: (rootDirectory: string) => Promise<T>,
): Promise<T> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), 'limina-execution-'));
  await writeFile(path.join(rootDirectory, 'package.json'), '{}\n');

  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, {
      force: true,
      recursive: true,
    });
  }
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

function createBufferedTtyFlow(): {
  chunks: string[];
  flow: LiminaFlowReporter;
} {
  const chunks: string[] = [];

  return {
    chunks,
    flow: new LiminaFlowReporter({
      env: {},
      forceTty: true,
      output: {
        write: (message) => {
          chunks.push(message);
        },
      },
      stdout: {
        columns: 80,
        isTTY: true,
      },
    }),
  };
}

function createTask(options: {
  after?: readonly string[];
  delayMs?: number;
  failPolicy?: ExecutionTask['failPolicy'];
  generation?: number;
  id: string;
  issues?: readonly LiminaCheckIssue[];
  onRun?: () => void;
  order: number;
  passed?: boolean;
  resources?: ResourceRequest;
  invalidatesPreflight?: boolean;
}): ExecutionTask {
  return {
    after: options.after?.map(taskId),
    failPolicy: options.failPolicy ?? 'continue',
    generation: options.generation ?? 0,
    id: taskId(options.id),
    invalidatesPreflight: options.invalidatesPreflight,
    issueTask: 'graph:check',
    kind: 'task',
    label: options.id,
    order: options.order,
    resources: options.resources ?? {},
    run: async () => {
      options.onRun?.();
      if (options.delayMs) {
        await new Promise((resolve) => {
          setTimeout(resolve, options.delayMs);
        });
      }

      return {
        issues: options.issues ?? [],
        status: options.passed === false ? 'failed' : 'passed',
      };
    },
  };
}

function asAdvancementCommand(task: ExecutionTask): ExecutionTask {
  task.failPolicy = 'stop-pipeline';
  task.invalidatesPreflight = true;
  task.issueTask = 'command';
  task.kind = 'command';
  return task;
}

describe('validateExecutionPlan', () => {
  function validate(tasks: ExecutionTask[]): void {
    validateExecutionPlan({ tasks, userTaskCount: tasks.length });
  }

  it('accepts generation zero and a valid continuous multi-generation plan', () => {
    expect(() =>
      validate([createTask({ id: 'only', order: 0 })]),
    ).not.toThrow();

    const first = createTask({ id: 'first', order: 0 });
    const command = asAdvancementCommand(
      createTask({ after: ['first'], id: 'command', order: 1 }),
    );
    const next = createTask({
      after: ['command'],
      generation: 1,
      id: 'next',
      order: 2,
    });
    expect(() => validate([first, command, next])).not.toThrow();
  });

  it.each([
    [
      'does not start at zero',
      [createTask({ generation: 1, id: 'a', order: 0 })],
      /start at 0/u,
    ],
    [
      'contains a generation gap',
      [
        asAdvancementCommand(createTask({ id: 'command', order: 0 })),
        createTask({ generation: 2, id: 'later', order: 1 }),
      ],
      /continuous/u,
    ],
    [
      'rolls generation backward by order',
      [
        createTask({ id: 'zero', order: 0 }),
        createTask({ generation: 1, id: 'one', order: 1 }),
        createTask({ generation: 0, id: 'back', order: 2 }),
      ],
      /must not decrease/u,
    ],
  ] as const)('rejects a plan that %s', (_name, tasks, problem) => {
    expect(() => validate([...tasks])).toThrow(problem);
  });

  it('rejects dependencies on a future generation', () => {
    const current = createTask({ id: 'current', order: 0 });
    const future = createTask({ generation: 1, id: 'future', order: 1 });
    current.requiresSuccessOf = [future.id];
    expect(() => validate([current, future])).toThrow('future generation');
  });

  it('rejects missing, duplicate, and malformed advancement boundaries', () => {
    const missing = [
      createTask({ id: 'zero', order: 0 }),
      createTask({ generation: 1, id: 'one', order: 1 }),
    ];
    expect(() => validate(missing)).toThrow('exactly one advancement');

    const firstCommand = asAdvancementCommand(
      createTask({ id: 'c1', order: 0 }),
    );
    const secondCommand = asAdvancementCommand(
      createTask({ id: 'c2', order: 1 }),
    );
    expect(() => validate([firstCommand, secondCommand])).toThrow(
      'multiple advancement commands',
    );

    const notCommand = createTask({
      id: 'not-command',
      invalidatesPreflight: true,
      order: 0,
    });
    expect(() => validate([notCommand])).toThrow('stop-pipeline command');

    const notStopping = createTask({
      id: 'not-stopping',
      invalidatesPreflight: true,
      order: 0,
    });
    notStopping.kind = 'command';
    notStopping.issueTask = 'command';
    expect(() => validate([notStopping])).toThrow('stop-pipeline command');

    const earlyCommand = asAdvancementCommand(
      createTask({ id: 'early', order: 0 }),
    );
    const sameGenerationTail = createTask({ id: 'tail', order: 1 });
    expect(() => validate([earlyCommand, sameGenerationTail])).toThrow(
      'final task in its generation',
    );
  });
});

describe('runPool', () => {
  it('returns an empty array for empty input', async () => {
    await expect(
      runPool({
        concurrency: 2,
        items: [],
        run: (item) => item,
      }),
    ).resolves.toEqual([]);
  });

  it('rejects invalid concurrency', async () => {
    await expect(
      runPool({
        concurrency: 0,
        items: [1],
        run: (item) => item,
      }),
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
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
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
          await new Promise((resolve) => {
            setTimeout(resolve, item);
          });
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
          if (item === 2) {
            throw new Error('failed');
          }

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
          if (item === 1) {
            throw new Error('failed');
          }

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
          createIssue({
            code: 'B',
            reason: 'z',
            title: 'late',
          }),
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
          createIssue({
            code: 'Z',
            reason: 'first task',
            title: 'early',
          }),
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
    const config = createConfig();
    const parallelism = () => 8;

    expect(
      resolveTaskConcurrency({
        availableParallelism: parallelism,
        config,
        itemCount: 10,
      }),
    ).toBe(4);
    expect(
      resolveCheckerBuildConcurrency({
        availableParallelism: parallelism,
        config,
        itemCount: 10,
      }),
    ).toBe(8);
    expect(
      resolvePackageEntryConcurrency({
        availableParallelism: parallelism,
        config,
        itemCount: 10,
      }),
    ).toBe(4);
  });

  it('clamps explicit concurrency to the item count', () => {
    const config = createConfig({
      checkerTypecheck: 7,
      releaseEntries: 5,
      tasks: 10,
    });

    expect(
      resolveTaskConcurrency({
        config,
        itemCount: 3,
      }),
    ).toBe(3);
    expect(
      resolveCheckerTypecheckConcurrency({
        config,
        itemCount: 2,
      }),
    ).toBe(2);
    expect(
      resolveReleaseEntryConcurrency({
        config,
        itemCount: 1,
      }),
    ).toBe(1);
  });
});

describe('runExecutionTasks', () => {
  it('does not publish an attempt when execution plan validation fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const task = createTask({ id: 'duplicate', order: 0 });

      await expect(
        runExecutionTasks({
          command: 'limina check',
          preflight: createPreflight(rootDirectory),
          rootDir: rootDirectory,
          tasks: [task, { ...task }],
        }),
      ).rejects.toThrow();
      await expect(
        access(getCheckAttemptPaths(rootDirectory).latestAttempt),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('does not create scheduler context or start tasks when attempt publication fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const paths = getCheckAttemptPaths(rootDirectory);
      await mkdir(paths.checkDir, { recursive: true });
      await writeFile(paths.latestAttempt, '{broken\n');
      let isRan = false;

      await expect(
        runExecutionTasks({
          command: 'limina check',
          preflight: createPreflight(rootDirectory),
          rootDir: rootDirectory,
          tasks: [
            createTask({
              id: 'must-not-run',
              onRun: () => {
                isRan = true;
              },
              order: 0,
            }),
          ],
        }),
      ).rejects.toThrow('cannot be allocated safely');
      expect(isRan).toBe(false);
    });
  });

  it('renders task tree progress without replaying completed stats items', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const { chunks, flow } = createBufferedTtyFlow();

      await runExecutionTasks({
        command: 'limina check',
        flow,
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          {
            failPolicy: 'continue',
            generation: 0,
            id: taskId('graph'),
            issueTask: 'graph:check',
            kind: 'task',
            label: 'graph check',
            order: 0,
            resources: {},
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
          },
          createTask({ id: 'source', order: 1 }),
        ],
      });

      const output = chunks.join('');

      expect(output).toContain('◇    graph check\n');
      expect(output).toContain('◇    source\n');
      expect(output).toContain(
        `${green('◆')}      source graph routes (5ms)\n`,
      );
      expect(output).toMatch(/graph check \((?:<?\d+ms|\d+\.\d+s) total\)/u);
      expect(output).not.toContain('stats replay should stay hidden');
    });
  });

  it('marks blocked tree tasks as skipped with blocked-by context', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const { chunks, flow } = createBufferedTtyFlow();

      await runExecutionTasks({
        command: 'limina check demo',
        flow,
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({
            failPolicy: 'stop-pipeline',
            id: 'a',
            order: 0,
            passed: false,
          }),
          createTask({ after: ['a'], id: 'b', order: 1 }),
        ],
      });

      expect(chunks.join('')).toContain('◇    b (skipped after "a" failed)\n');
    });
  });

  it('runs independent tasks concurrently', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let activeCount = 0;
      let maxActiveCount = 0;
      const onRun = () => {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        setTimeout(() => {
          activeCount -= 1;
        }, 15);
      };

      const result = await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({ delayMs: 20, id: 'a', onRun, order: 0 }),
          createTask({ delayMs: 20, id: 'b', onRun, order: 1 }),
        ],
      });

      expect(result.passed).toBe(true);
      expect(maxActiveCount).toBe(2);
    });
  });

  it('waits for dependencies', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const calls: string[] = [];

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({
            delayMs: 10,
            id: 'a',
            onRun: () => {
              calls.push('a');
            },
            order: 0,
          }),
          createTask({
            after: ['a'],
            id: 'b',
            onRun: () => {
              calls.push('b');
            },
            order: 1,
          }),
        ],
      });

      expect(calls).toEqual(['a', 'b']);
    });
  });

  it('waits for conflicting resources', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let activeCount = 0;
      let maxActiveCount = 0;
      const onRun = () => {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        setTimeout(() => {
          activeCount -= 1;
        }, 15);
      };

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({
            delayMs: 20,
            id: 'a',
            onRun,
            order: 0,
            resources: { write: ['graph'] },
          }),
          createTask({
            delayMs: 20,
            id: 'b',
            onRun,
            order: 1,
            resources: { read: ['graph'] },
          }),
        ],
      });

      expect(maxActiveCount).toBe(1);
    });
  });

  it('continues independent tasks after a continue-policy failure', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const result = await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({ id: 'a', order: 0, passed: false }),
          createTask({ id: 'b', order: 1 }),
        ],
      });

      expect(result.passed).toBe(false);
      expect(result.results.map((taskResult) => taskResult.status)).toEqual([
        'failed',
        'passed',
      ]);
    });
  });

  it('blocks only requiresSuccessOf consumers after dependency failure', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let isAfterRan = false;
      let isRequiredRan = false;
      const failed = createTask({ id: 'failed', order: 0, passed: false });
      const after = createTask({
        after: ['failed'],
        id: 'after',
        onRun: () => {
          isAfterRan = true;
        },
        order: 1,
      });
      const required = createTask({
        id: 'required',
        onRun: () => {
          isRequiredRan = true;
        },
        order: 2,
      });
      required.requiresSuccessOf = [failed.id];

      const result = await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [failed, after, required],
      });

      expect(isAfterRan).toBe(true);
      expect(isRequiredRan).toBe(false);
      expect(result.results.map((entry) => entry.status)).toEqual([
        'failed',
        'passed',
        'blocked',
      ]);
    });
  });

  it('preserves the original failed root through transitive dependency blocks', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const failed = createTask({ id: 'a', order: 0, passed: false });
      const blocked = createTask({ id: 'b', order: 1 });
      blocked.requiresSuccessOf = [failed.id];
      const transitive = createTask({ id: 'c', order: 2 });
      transitive.requiresSuccessOf = [blocked.id];
      const tasks = [failed, blocked, transitive];
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: tasks,
        rootDir: rootDirectory,
      });

      await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks,
      });
      const snapshot = await readCheckIssueSnapshot(rootDirectory);
      expect(
        snapshot?.run?.tasks.slice(1).map((task) => task.blockedBy),
      ).toEqual([
        { id: failed.id, label: failed.label },
        { id: failed.id, label: failed.label },
      ]);
      expect(snapshot?.run?.blockedBy).toEqual({
        id: failed.id,
        label: failed.label,
      });
    });
  });

  it('selects the first failed dependency in plan order regardless of timing', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const first = createTask({
        delayMs: 20,
        id: 'first',
        order: 0,
        passed: false,
      });
      const second = createTask({ id: 'second', order: 1, passed: false });
      const consumer = createTask({ id: 'consumer', order: 2 });
      consumer.requiresSuccessOf = [second.id, first.id];
      const tasks = [first, second, consumer];
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: tasks,
        rootDir: rootDirectory,
      });

      await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks,
      });
      expect(
        (await readCheckIssueSnapshot(rootDirectory))?.run?.tasks[2],
      ).toMatchObject({
        blockedBy: { id: first.id, label: first.label },
        state: 'blocked',
      });
    });
  });

  it('uses a skipped dependency root cause without parsing its reason', () => {
    const failedCommand = asAdvancementCommand(
      createTask({ id: 'command', order: 0 }),
    );
    const skipped = createTask({ id: 'skipped', order: 1 });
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

  it('classifies materializer rejection and blocks every segment consumer', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const materializer = createTask({ id: 'materializer', order: 0 });
      materializer.issueTask = 'graph:materialize';
      materializer.kind = 'preparation';
      materializer.label = 'graph:materialize';
      materializer.run = async () => {
        throw new Error('disk rejected generated artifacts');
      };
      const consumerNames = [
        'graph:check',
        'source:check',
        'proof:check',
        'graph:prepare',
        'checker:build',
        'checker:typecheck',
      ] as const;
      const consumerRuns = consumerNames.map(() => vi.fn());
      const consumers = consumerNames.map((issueTask, index) => {
        const consumer = createTask({
          id: `consumer-${index}`,
          onRun: consumerRuns[index],
          order: index + 1,
        });
        consumer.issueTask = issueTask;
        consumer.label = issueTask;
        consumer.requiresSuccessOf = [materializer.id];
        return consumer;
      });
      const tasks = [materializer, ...consumers];
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: tasks,
        rootDir: rootDirectory,
      });

      const result = await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks,
      });
      const snapshot = await readCheckIssueSnapshot(rootDirectory);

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
          blockedBy: {
            id: materializer.id,
            label: materializer.label,
          },
          state: 'blocked',
        });
      }
    });
  });

  it('keeps a workspace validation failure authoritative when its snapshot write fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const validation = createTask({
        id: 'workspace-validation',
        issues: [
          createIssue({
            code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
            task: 'workspace:validate',
          }),
        ],
        order: 0,
        passed: false,
      });
      validation.issueTask = 'workspace:validate';
      validation.kind = 'preparation';
      validation.label = 'workspace:validate';
      const { chunks, flow } = createBufferedTtyFlow();
      const writeCheck = vi.fn(async () => {
        throw new Error('snapshot storage unavailable');
      });
      const writeSource = vi.fn(async () => {});

      const result = await runExecutionTasks({
        command: 'limina check',
        flow,
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        snapshotWriters: { writeCheck, writeSource },
        tasks: [validation],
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
    });
  });

  it('joins already running work before returning a stop-policy result', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let isJoined = false;
      const longRunning = createTask({
        delayMs: 30,
        id: 'running',
        onRun: () => {
          setTimeout(() => {
            isJoined = true;
          }, 25);
        },
        order: 0,
      });
      const command = createTask({
        failPolicy: 'stop-pipeline',
        id: 'command',
        order: 1,
        passed: false,
      });
      command.kind = 'command';
      command.issueTask = 'command';

      await runExecutionTasks({
        command: 'limina check demo',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [longRunning, command],
      });
      expect(isJoined).toBe(true);
    });
  });

  it('keeps a runner behind the start gate until projections succeed', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let isRunnerStarted = false;
      const task = createTask({
        id: 'gated',
        onRun: () => {
          isRunnerStarted = true;
        },
        order: 0,
      });
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: [task],
        rootDir: rootDirectory,
      });
      const originalProject = recorder.project;
      recorder.project = (identity, event) => {
        if (event.type === 'start') expect(isRunnerStarted).toBe(false);
        originalProject(identity, event);
      };

      await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [task],
      });
      expect(isRunnerStarted).toBe(true);
    });
  });

  it('aborts an unstarted runner and joins existing work on recorder projection failure', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let isFirstJoined = false;
      let isSecondStarted = false;
      const first = createTask({
        delayMs: 30,
        id: 'first',
        onRun: () => {
          setTimeout(() => {
            isFirstJoined = true;
          }, 25);
        },
        order: 0,
      });
      const second = createTask({
        id: 'second',
        onRun: () => {
          isSecondStarted = true;
        },
        order: 1,
      });
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: [first, second],
        rootDir: rootDirectory,
      });
      const originalProject = recorder.project;
      recorder.project = (identity, event) => {
        if (identity.id === second.id && event.type === 'start') {
          throw new Error('recorder start projection failed');
        }
        originalProject(identity, event);
      };

      await expect(
        runExecutionTasks({
          checkRunRecorder: recorder,
          command: 'limina check',
          preflight: createPreflight(rootDirectory),
          rootDir: rootDirectory,
          tasks: [first, second],
        }),
      ).rejects.toThrow('recorder start projection failed');
      expect(isFirstJoined).toBe(true);
      expect(isSecondStarted).toBe(false);
      expect(await readCheckIssueSnapshot(rootDirectory)).toBeNull();
      expect(
        recorder
          .getRunSummary()
          .tasks.some((entry) => entry.state === 'running'),
      ).toBe(false);
    });
  });

  it('does not lose or start a runner when flow start projection fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      let isRunnerStarted = false;
      let isCleanupFailed = false;
      const task = createTask({
        id: 'flow-failure',
        onRun: () => {
          isRunnerStarted = true;
        },
        order: 0,
      });
      const node = {
        block() {},
        child() {
          return node;
        },
        children() {
          return [];
        },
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

      await expect(
        runExecutionTasks({
          command: 'limina check',
          flow,
          preflight: createPreflight(rootDirectory),
          rootDir: rootDirectory,
          tasks: [task],
        }),
      ).rejects.toThrow('flow start projection failed');
      expect(isRunnerStarted).toBe(false);
      expect(isCleanupFailed).toBe(true);
      expect(await readCheckIssueSnapshot(rootDirectory)).toBeNull();
    });
  });

  it('blocks remaining ordered work after a block-policy failure', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const tasks = [
        createTask({
          failPolicy: 'stop-pipeline',
          id: 'a',
          order: 0,
          passed: false,
        }),
        createTask({ after: ['a'], id: 'b', order: 1 }),
      ];
      const recorder = createCheckRunRecorder({
        command: 'limina check demo',
        plannedTasks: tasks,
        rootDir: rootDirectory,
      });
      const result = await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check demo',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks,
      });
      const snapshot = await readCheckIssueSnapshot(rootDirectory);

      expect(result.results.map((taskResult) => taskResult.status)).toEqual([
        'failed',
        'skipped',
      ]);
      expect(snapshot?.run?.result).toBe('blocked');
      expect(snapshot?.run?.tasks.map((task) => task.state)).toEqual([
        'failed',
        'skipped',
      ]);
    });
  });

  it('starts a new generation after repository-mutating tasks finish', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const preflight = createPreflight(rootDirectory);
      const command = createTask({
        id: 'a',
        invalidatesPreflight: true,
        order: 0,
      });
      command.failPolicy = 'stop-pipeline';
      command.kind = 'command';
      await runExecutionTasks({
        command: 'limina check',
        preflight,
        rootDir: rootDirectory,
        tasks: [command],
      });

      expect(preflight.run.generation).toBe('1');
    });
  });

  it('rejects runtime generation drift before lock acquisition or runner start', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const preflight = createPreflight(rootDirectory);
      createPreflightGenerationController(preflight).startNextGeneration();
      let isRunnerStarted = false;
      const task = createTask({
        id: 'stale',
        onRun: () => {
          isRunnerStarted = true;
        },
        order: 0,
        resources: { write: ['repository'] },
      });
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: [task],
        rootDir: rootDirectory,
      });
      const acquire = vi.spyOn(ResourceLockSet.prototype, 'acquire');

      try {
        await expect(
          runExecutionTasks({
            checkRunRecorder: recorder,
            command: 'limina check',
            preflight,
            rootDir: rootDirectory,
            tasks: [task],
          }),
        ).rejects.toThrow('active repository generation is 1');
        expect(isRunnerStarted).toBe(false);
        expect(acquire).not.toHaveBeenCalled();
        expect(recorder.getRunSummary().tasks[0]?.state).toBe('planned');
        expect(preflight.run.generation).toBe('1');
        expect(await readCheckIssueSnapshot(rootDirectory)).toBeNull();
      } finally {
        acquire.mockRestore();
      }
    });
  });

  it('writes deterministic issue order by task order', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          createTask({
            id: 'a',
            issues: [
              createIssue({
                code: LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
              }),
            ],
            order: 0,
            passed: false,
          }),
          createTask({
            id: 'b',
            issues: [
              createIssue({
                code: LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
              }),
            ],
            order: 1,
            passed: false,
          }),
        ],
      });
      const snapshot = await readCheckIssueSnapshot(rootDirectory);

      expect(snapshot?.issues.map((issue) => issue.code)).toEqual([
        LIMINA_CHECK_ISSUE_CODES.graphWorkspaceImportUnresolved,
        LIMINA_CHECK_ISSUE_CODES.graphReferenceMissing,
      ]);
    });
  });

  it.each([
    { issues: [] as SourceCheckIssue[], label: 'empty' },
    {
      issues: [
        createSourceUnusedModuleFinding({
          externalCode: 'files',
          filePath: '/workspace/src/unused.ts',
          ownerDirectory: '/workspace',
          ownerName: '@fixture/pkg',
          packageJsonPath: '/workspace/package.json',
        }),
      ],
      label: 'non-empty',
    },
  ])('writes an authoritative $label source snapshot', async ({ issues }) => {
    await withTemporaryRoot(async (rootDirectory) => {
      const source = createTask({ id: 'source', order: 0 });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      source.run = async () => ({
        issues: [],
        sourceSnapshot: { issues, status: 'completed' },
        status: issues.length === 0 ? 'passed' : 'failed',
      });

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [source],
      });
      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        issues: issues.map((issue) => ({
          code: issue.code,
          ownerName: issue.ownerName,
        })),
        status: 'completed',
      });
      expect(
        (await readCheckIssueSnapshot(rootDirectory))?.issues,
      ).toHaveLength(issues.length);
    });
  });

  it.each([
    { commandPassed: true, label: 'successful' },
    { commandPassed: false, label: 'failed' },
  ])(
    'invalidates source inventory after a $label terminal command while preserving issues',
    async ({ commandPassed }) => {
      await withTemporaryRoot(async (rootDirectory) => {
        const sourceIssue: SourceCheckIssue = createSourceUnusedModuleFinding({
          externalCode: 'files',
          filePath: path.join(rootDirectory, 'src/old-generation.ts'),
          ownerDirectory: rootDirectory,
          ownerName: '@fixture/pkg',
          packageJsonPath: path.join(rootDirectory, 'package.json'),
        });
        const source = createTask({ id: 'source', order: 0 });
        source.issueTask = 'source:check';
        source.label = 'source:check';
        source.run = async () => ({
          issues: [],
          sourceSnapshot: { issues: [sourceIssue], status: 'completed' },
          status: 'failed',
        });
        const command = asAdvancementCommand(
          createTask({
            after: ['source'],
            id: 'command',
            order: 1,
            passed: commandPassed,
          }),
        );
        const preflight = createPreflight(rootDirectory);

        await runExecutionTasks({
          command: 'limina check',
          preflight,
          rootDir: rootDirectory,
          tasks: [source, command],
        });

        expect(preflight.run.generation).toBe('1');
        expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
          issues: [],
          status: 'not-run',
        });
        expect((await readCheckIssueSnapshot(rootDirectory))?.issues).toEqual([
          expect.objectContaining({
            code: SOURCE_ISSUE_CODES.unusedModule,
            task: 'source:check',
          }),
        ]);
      });
    },
  );

  it('commits only the last source occurrence when it matches final generation', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const oldIssue: SourceCheckIssue = createSourceUnusedModuleFinding({
        externalCode: 'files',
        filePath: path.join(rootDirectory, 'src/old-generation.ts'),
        ownerDirectory: rootDirectory,
        ownerName: '@fixture/pkg',
        packageJsonPath: path.join(rootDirectory, 'package.json'),
      });
      const firstSource = createTask({ id: 'source-0', order: 0 });
      firstSource.issueTask = 'source:check';
      firstSource.label = 'source:check';
      firstSource.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [oldIssue], status: 'completed' },
        status: 'failed',
      });
      const command = asAdvancementCommand(
        createTask({ after: ['source-0'], id: 'command', order: 1 }),
      );
      const finalSource = createTask({
        after: ['command'],
        generation: 1,
        id: 'source-1',
        order: 2,
      });
      finalSource.issueTask = 'source:check';
      finalSource.label = 'source:check';
      finalSource.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [], status: 'completed' },
        status: 'passed',
      });
      const preflight = createPreflight(rootDirectory);

      await runExecutionTasks({
        command: 'limina check',
        preflight,
        rootDir: rootDirectory,
        tasks: [firstSource, command, finalSource],
      });

      expect(preflight.run.generation).toBe('1');
      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        issues: [],
        status: 'completed',
      });
      expect((await readCheckIssueSnapshot(rootDirectory))?.issues).toEqual([
        expect.objectContaining({
          code: SOURCE_ISSUE_CODES.unusedModule,
          task: 'source:check',
        }),
      ]);
    });
  });

  it('keeps final-generation source authority across non-invalidating work', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const source = createTask({ id: 'source', order: 0 });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      source.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [], status: 'completed' },
        status: 'passed',
      });

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [
          source,
          createTask({ after: ['source'], id: 'proof', order: 1 }),
        ],
      });

      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        status: 'completed',
      });
    });
  });

  it('writes not-run when source analysis fails before producing authority', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const source = createTask({ id: 'source', order: 0, passed: false });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [source],
      });
      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        issues: [],
        status: 'not-run',
      });
    });
  });

  it('writes not-run when a source task is skipped by stop policy', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const command = createTask({
        failPolicy: 'stop-pipeline',
        id: 'command',
        order: 0,
        passed: false,
      });
      command.kind = 'command';
      command.issueTask = 'command';
      const source = createTask({ after: ['command'], id: 'source', order: 1 });
      source.issueTask = 'source:check';
      source.label = 'source:check';

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [command, source],
      });
      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        status: 'not-run',
      });
    });
  });

  it('does not touch an existing source snapshot when the plan has no source task', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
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
      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [createTask({ id: 'graph', order: 0 })],
      });
      expect(await readSourceIssueSnapshot(rootDirectory)).toMatchObject({
        command: 'previous',
        issues: [{ ownerName: '@fixture/old' }],
      });
    });
  });

  it('does not commit completed check state when the source writer fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const source = createTask({ id: 'source', order: 0 });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      source.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [], status: 'completed' },
        status: 'passed',
      });
      await writeNotRunCheckIssueSnapshot({
        artifactNamespace: createLiminaArtifactNamespace({
          generation: 0,
          rootDir: rootDirectory,
        }),
        command: 'limina check',
        rootDir: rootDirectory,
      });
      await rm(getSourceIssueSnapshotPath(rootDirectory), {
        force: true,
        recursive: true,
      });
      await mkdir(getSourceIssueSnapshotPath(rootDirectory), {
        recursive: true,
      });

      await expect(
        runExecutionTasks({
          command: 'limina check',
          preflight: createPreflight(rootDirectory),
          rootDir: rootDirectory,
          tasks: [source],
        }),
      ).rejects.toBeDefined();
      expect(await readCheckIssueSnapshot(rootDirectory)).toMatchObject({
        status: 'not-run',
      });
    });
  });

  it('keeps the source snapshot when the following check write fails', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const sourceIssue: SourceCheckIssue = createSourceUnusedModuleFinding({
        externalCode: 'files',
        filePath: path.join(rootDirectory, 'src/unused.ts'),
        ownerDirectory: rootDirectory,
        ownerName: '@fixture/pkg',
        packageJsonPath: path.join(rootDirectory, 'package.json'),
      });
      const source = createTask({ id: 'source', order: 0 });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      source.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [sourceIssue], status: 'completed' },
        status: 'failed',
      });
      const writeCheck = vi.fn(async () => {
        throw new Error('injected check snapshot write failure');
      });

      const executionResult = await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        snapshotWriters: {
          writeCheck,
          writeSource: writeSourceIssueSnapshotOnly,
        },
        tasks: [source],
      });

      expect(executionResult.passed).toBe(false);
      expect(writeCheck).toHaveBeenCalledOnce();
      await expect(
        access(getSourceIssueSnapshotPath(rootDirectory)),
      ).resolves.toBe(undefined);
      await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'persistence-failed',
      });

      await writeFile(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default {};
`,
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
          {
            cwd: rootDirectory,
            env: { ...process.env, CI: 'true' },
          },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stdout: expect.stringContaining(
          'latest check attempt could not persist',
        ),
      });
      await expect(
        readSourceIssueSnapshot(rootDirectory),
      ).resolves.toMatchObject({
        issues: [
          {
            code: SOURCE_ISSUE_CODES.unusedModule,
            ownerName: '@fixture/pkg',
          },
        ],
        status: 'completed',
        version: 2,
      });
    });
  }, 40_000);

  it('keeps check not-run until the authoritative source write settles', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const source = createTask({ id: 'source', order: 0 });
      source.issueTask = 'source:check';
      source.label = 'source:check';
      source.run = async () => ({
        issues: [],
        sourceSnapshot: { issues: [], status: 'completed' },
        status: 'passed',
      });
      await writeNotRunCheckIssueSnapshot({
        artifactNamespace: createLiminaArtifactNamespace({
          generation: 0,
          rootDir: rootDirectory,
        }),
        command: 'limina check',
        rootDir: rootDirectory,
      });
      const writes: string[] = [];

      await runExecutionTasks({
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        snapshotWriters: {
          async writeCheck(namespace, snapshot) {
            writes.push(`check:${snapshot.status}`);
            await writeCheckIssueSnapshotOnly(namespace, snapshot);
          },
          async writeSource(namespace, snapshot) {
            writes.push(`source:${snapshot.status}`);
            await writeSourceIssueSnapshotOnly(namespace, snapshot);
            expect(await readCheckIssueSnapshot(rootDirectory)).toMatchObject({
              status: 'not-run',
            });
          },
        },
        tasks: [source],
      });

      expect(writes).toEqual(['source:completed', 'check:completed']);
      expect(await readCheckIssueSnapshot(rootDirectory)).toMatchObject({
        status: 'completed',
      });
    });
  });
});

describe('checker target snapshot projection', () => {
  it('preserves CheckerTargetId and root blocker identity inside one execution task', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const providerId = createCheckerTargetId(['test', 'provider']);
      const consumerId = createCheckerTargetId(['test', 'consumer']);
      const task: ExecutionTask = {
        failPolicy: 'continue',
        generation: 0,
        id: taskId('execution:checker-build'),
        issueTask: 'checker:build',
        kind: 'task',
        label: 'checker:build',
        order: 0,
        resources: {},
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
      };
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: [task],
        rootDir: rootDirectory,
      });

      await runExecutionTasks({
        checkRunRecorder: recorder,
        command: 'limina check',
        preflight: createPreflight(rootDirectory),
        rootDir: rootDirectory,
        tasks: [task],
      });

      const snapshot = await readCheckIssueSnapshot(rootDirectory);
      expect(snapshot?.run?.tasks).toHaveLength(1);
      expect(snapshot?.run?.tasks[0]?.id).toBe(task.id);
      expect(snapshot?.run?.tasks[0]?.checkItems?.[1]).toMatchObject({
        blockedBy: [{ id: providerId, name: 'provider' }],
        id: consumerId,
        status: 'blocked',
      });
    });
  });

  it('emits a live flow node and records cachePublishDurationMs when analysis cache is enabled', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const config = withFixtureGovernanceRoot(
        createConfig({ tasks: 4 }, rootDirectory),
      );
      const preflight = LiminaPreflightManager.forCliCheck({
        analysisCache: true,
        config,
      });
      const output: string[] = [];
      const flow = new LiminaFlowReporter({
        env: { CI: 'true' },
        output: {
          write: (chunk) => {
            output.push(chunk);
          },
        },
        stdout: { isTTY: false },
      });
      const task: ExecutionTask = {
        failPolicy: 'continue',
        generation: 0,
        id: taskId('execution:noop'),
        issueTask: 'graph:check',
        kind: 'task',
        label: 'graph:check',
        order: 0,
        resources: {},
        run: async () => ({ issues: [], status: 'passed' }),
      };
      const recorder = createCheckRunRecorder({
        command: 'limina check',
        plannedTasks: [task],
        rootDir: rootDirectory,
      });

      try {
        await runExecutionTasks({
          checkRunRecorder: recorder,
          command: 'limina check',
          flow,
          preflight,
          rootDir: rootDirectory,
          tasks: [task],
        });
        await flow.close();

        const snapshot = await readCheckIssueSnapshot(rootDirectory);
        expect(snapshot?.run?.cachePublishDurationMs).toBeGreaterThanOrEqual(0);
        expect(output.join('')).toMatch(
          /\[pass\] publish analysis cache \((?:<\d+ms|\d+ms|\d+\.\d+s)\)/u,
        );
      } finally {
        preflight.dispose();
      }
    });
  });
});

describe('execution task lifecycle guard', () => {
  it('accepts only the declared planned/running terminal transitions', () => {
    expect(
      transitionTask('planned', {
        startedAt: '2026-07-14T00:00:00.000Z',
        type: 'start',
      }),
    ).toBe('running');
    expect(
      transitionTask('running', {
        completedAt: '2026-07-14T00:00:01.000Z',
        durationMs: 1000,
        type: 'pass',
      }),
    ).toBe('passed');
    expect(
      transitionTask('running', {
        completedAt: '2026-07-14T00:00:01.000Z',
        durationMs: 1000,
        type: 'fail',
      }),
    ).toBe('failed');
    expect(
      transitionTask('planned', {
        blockedBy: { id: taskId('provider'), label: 'provider' },
        type: 'block',
      }),
    ).toBe('blocked');
    expect(
      transitionTask('planned', { reason: 'stop policy', type: 'skip' }),
    ).toBe('skipped');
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
});
