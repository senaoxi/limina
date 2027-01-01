import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'pathe';
import { describe, expect, it, vi } from 'vitest';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import {
  type CheckIssueInventoryView,
  DEFAULT_PRIMARY_BLOCKER_LIMIT,
  DEFAULT_VISIBLE_ISSUE_LIMIT,
} from '../check-reporting/inventory-presentation';
import {
  appendCheckIssues,
  CHECK_ISSUE_SNAPSHOT_VERSION,
  type CheckIssueInventoryFilters,
  type CheckIssueSnapshot,
  completeCheckIssueSnapshot,
  formatCheckIssueSnapshotInventory,
  getCheckIssueSnapshotPath,
  type LiminaCheckRunSummary,
  readCheckIssueSnapshot,
  readSourceIssueSnapshot,
  SOURCE_ISSUE_SNAPSHOT_VERSION,
  type SourceIssueSnapshot,
  writeCheckIssueSnapshotOnly,
  writeNotRunCheckIssueSnapshot,
  writeSourceIssueSnapshotOnly,
} from '../check-reporting/snapshot';
import { createLiminaCheckIssue } from '../check-reporting/structured';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { sortCollectedIssues } from '../execution/issues';
import { SOURCE_ISSUE_CODES } from '../source-check/report';
import { createCheckerTargetId } from '../typecheck/targets';
import { ANSI_ESCAPE, ANSI_PATTERN, stripAnsi } from './helpers/terminal';

type CheckRunTask = LiminaCheckRunSummary['tasks'][number];
type CheckerTargetItem = Extract<
  NonNullable<CheckRunTask['checkItems']>[number],
  { itemKind: 'checker-target' }
>;

function normalizeBoxOutput(value: string): string {
  return value.replaceAll(/\s*│\s*/gu, ' ').replaceAll(/\s+/gu, ' ');
}

function artifactNamespace(rootDirectory: string) {
  return createLiminaArtifactNamespace({
    generation: 0,
    rootDir: rootDirectory,
  });
}

async function withTemporaryDirectory<T>(
  run: (rootDirectory: string) => Promise<T>,
  prefix = 'limina-snapshot-',
): Promise<T> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

function createSnapshot(
  issues: SourceIssueSnapshot['issues'],
): SourceIssueSnapshot {
  return {
    command: 'limina check',
    createdAt: '2026-06-19T00:00:00.000Z',
    issues,
    status: 'completed',
    version: SOURCE_ISSUE_SNAPSHOT_VERSION,
  };
}

function createCheckSnapshot(
  issues: CheckIssueSnapshot['issues'] = [],
  overrides: Partial<CheckIssueSnapshot> = {},
): CheckIssueSnapshot {
  return {
    command: 'limina check',
    createdAt: '2026-06-19T00:00:00.000Z',
    issues,
    status: 'completed',
    version: CHECK_ISSUE_SNAPSHOT_VERSION,
    ...overrides,
  };
}

function writeCheckSnapshot(
  rootDirectory: string,
  snapshot: CheckIssueSnapshot,
): Promise<void> {
  return writeCheckIssueSnapshotOnly(
    artifactNamespace(rootDirectory),
    snapshot,
  );
}

async function writeRawCheckSnapshot(
  rootDirectory: string,
  snapshot: unknown,
): Promise<void> {
  const snapshotPath = getCheckIssueSnapshotPath(rootDirectory);
  await mkdir(path.dirname(snapshotPath), { recursive: true });
  await writeFile(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
}

async function expectRawCheckSnapshotRejected(
  rootDirectory: string,
  snapshot: unknown,
): Promise<void> {
  await writeRawCheckSnapshot(rootDirectory, snapshot);
  await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();
}

async function expectRejectedRawSnapshot(
  createSnapshotInput: (rootDirectory: string) => unknown,
): Promise<void> {
  await withTemporaryDirectory(async (rootDirectory) => {
    await expectRawCheckSnapshotRejected(
      rootDirectory,
      createSnapshotInput(rootDirectory),
    );
  });
}

async function expectRejectedWriterSnapshot(
  createSnapshotInput: (rootDirectory: string) => CheckIssueSnapshot,
  expectedError?: string,
): Promise<void> {
  await withTemporaryDirectory(async (rootDirectory) => {
    const assertion = expect(
      writeCheckSnapshot(rootDirectory, createSnapshotInput(rootDirectory)),
    ).rejects;
    await (expectedError
      ? assertion.toThrow(expectedError)
      : assertion.toThrow());
    await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();
  });
}

function createOverriddenSourceIssueSnapshot(
  rootDirectory: string,
  code: string,
  task: string,
): CheckIssueSnapshot {
  const issue = createLiminaCheckIssue({
    code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
    rootDir: rootDirectory,
    task: 'source:check',
  });
  return {
    ...createCheckSnapshot([issue]),
    issues: [{ ...issue, code, task }],
  } as unknown as CheckIssueSnapshot;
}

function expectContainsAll(
  output: string,
  expectedSnippets: readonly string[],
): void {
  for (const snippet of expectedSnippets) {
    expect(output).toContain(snippet);
  }
}

function parseJsonInventory<T>(snapshot: CheckIssueSnapshot): T {
  return JSON.parse(
    formatCheckIssueSnapshotInventory({ format: 'json', snapshot }),
  ) as T;
}

function parseNdjsonInventory(
  snapshot: CheckIssueSnapshot,
): CheckIssueSnapshot['issues'] {
  return formatCheckIssueSnapshotInventory({ format: 'ndjson', snapshot })
    .split('\n')
    .map((line) => JSON.parse(line) as CheckIssueSnapshot['issues'][number]);
}

function formatHumanInventory(options: {
  color?: boolean;
  filters?: CheckIssueInventoryFilters;
  limit?: number | null;
  limitExplicit?: boolean;
  rootDir?: string;
  snapshot: CheckIssueSnapshot | null;
  verbose?: boolean;
  view?: CheckIssueInventoryView;
}): string {
  const filters = options.filters ?? {};
  const limit =
    options.limit === undefined ? DEFAULT_VISIBLE_ISSUE_LIMIT : options.limit;
  const isVerbose = options.verbose ?? false;
  const hasFilters = Object.values(filters).some((values) => values?.length);

  return formatCheckIssueSnapshotInventory({
    color: options.color ?? true,
    format: 'human',
    presentation: {
      maxIssues: limit,
      maxPrimaryBlockers: DEFAULT_PRIMARY_BLOCKER_LIMIT,
      view:
        options.view ??
        (isVerbose ? 'detailed' : hasFilters ? 'compact' : 'summary'),
    },
    queryContext: {
      effectiveFormat: 'human',
      filters,
      global: {},
      limit,
      limitExplicit: options.limitExplicit ?? false,
      verbose: isVerbose,
    },
    ...(options.rootDir && { rootDir: options.rootDir }),
    snapshot: options.snapshot,
  });
}

function formatPlainHumanInventory(
  options: Parameters<typeof formatHumanInventory>[0],
): string {
  return stripAnsi(formatHumanInventory(options));
}

function createCompletedTask(
  overrides: Partial<CheckRunTask> = {},
): CheckRunTask {
  return {
    completedAt: '2026-06-20T00:00:01.000Z',
    durationMs: 1000,
    generation: 0,
    id: 'task:proof',
    issueTask: 'proof:check',
    kind: 'task',
    label: 'proof:check',
    startedAt: '2026-06-20T00:00:00.000Z',
    state: 'passed',
    ...overrides,
  };
}

function createPlannedTask(
  id: string,
  issueTask: CheckRunTask['issueTask'],
): CheckRunTask {
  return {
    generation: 0,
    id,
    issueTask,
    kind: 'task',
    label: issueTask,
    state: 'planned',
  };
}

function createCompletedRun(
  tasks: LiminaCheckRunSummary['tasks'] = [createCompletedTask()],
  result: LiminaCheckRunSummary['result'] = 'passed',
): LiminaCheckRunSummary {
  return {
    command: 'limina check',
    completedAt: '2026-06-20T00:00:01.000Z',
    createdAt: '2026-06-20T00:00:00.000Z',
    durationMs: 1000,
    result,
    startedAt: '2026-06-20T00:00:00.000Z',
    tasks,
  };
}

function buildRun(
  base: LiminaCheckRunSummary,
  mutate: (run: LiminaCheckRunSummary) => void,
): LiminaCheckRunSummary {
  mutate(base);
  return base;
}

function createCheckerCompletedRun(): {
  ids: { consumer: string; rootA: string; rootB: string };
  run: LiminaCheckRunSummary;
} {
  const ids = {
    consumer: createCheckerTargetId(['consumer']),
    rootA: createCheckerTargetId(['root-a']),
    rootB: createCheckerTargetId(['root-b']),
  };
  return {
    ids,
    run: createCompletedRun(
      [
        createCompletedTask({
          checkItems: [
            {
              id: ids.rootA,
              itemKind: 'checker-target',
              name: 'root A',
              status: 'failed',
            },
            {
              id: ids.rootB,
              itemKind: 'checker-target',
              name: 'root B',
              status: 'failed',
            },
            {
              blockedBy: [
                { id: ids.rootA, name: 'root A' },
                { id: ids.rootB, name: 'root B' },
              ],
              id: ids.consumer,
              itemKind: 'checker-target',
              name: 'consumer',
              status: 'blocked',
            },
          ],
          id: 'task:checker-build',
          issueTask: 'checker:build',
          label: 'checker:build',
          state: 'failed',
        }),
      ],
      'failed',
    ),
  };
}

function getCheckerTargetItems(
  run: LiminaCheckRunSummary,
): CheckerTargetItem[] {
  return (run.tasks[0]!.checkItems ?? []).filter(
    (item): item is CheckerTargetItem => item.itemKind === 'checker-target',
  );
}

function createBlockedRun(
  syntheticState: 'blocked' | 'skipped' = 'blocked',
): LiminaCheckRunSummary {
  const failedTask = createCompletedTask({
    id: 'task:command',
    issueTask: 'command',
    kind: 'command',
    label: 'failed command',
    state: 'failed',
  });
  return {
    ...createCompletedRun(
      [
        failedTask,
        {
          ...(syntheticState === 'blocked'
            ? { blockedBy: { id: failedTask.id, label: failedTask.label } }
            : { reason: 'skipped by stop policy' }),
          generation: 0,
          id: 'task:synthetic',
          issueTask: 'proof:check',
          kind: 'task',
          label: 'synthetic task',
          state: syntheticState,
        },
      ],
      'blocked',
    ),
    blockedBy: { id: failedTask.id, label: failedTask.label },
  };
}

describe('source issue snapshots', () => {
  it('keeps version 1 readable without promoting it to a check snapshot', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      await writeSourceIssueSnapshotOnly(
        artifactNamespace(rootDirectory),
        createSnapshot([
          {
            code: SOURCE_ISSUE_CODES.unusedModule,
            filePath: 'packages/app/src/unused.ts',
            ownerName: '@example/app',
          },
        ]),
      );

      await expect(
        readSourceIssueSnapshot(rootDirectory),
      ).resolves.toMatchObject({
        issues: [
          {
            code: SOURCE_ISSUE_CODES.unusedModule,
            ownerName: '@example/app',
          },
        ],
        version: SOURCE_ISSUE_SNAPSHOT_VERSION,
      });
      await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();
    });
  });
});

describe('check issue snapshots', () => {
  it('writes and reads canonical codes while preserving external rule codes', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const issue = createLiminaCheckIssue({
        code: LIMINA_CHECK_ISSUE_CODES.packagePublint,
        external: {
          code: 'EXPORT_MISSING',
          message: 'Package export is missing.',
          tool: 'publint',
        },
        reason: 'Publint reported a package export problem.',
        rootDir: rootDirectory,
        task: 'package:check',
        title: 'Publint package issue',
      });

      await writeCheckSnapshot(rootDirectory, createCheckSnapshot([issue]));

      await expect(
        readCheckIssueSnapshot(rootDirectory),
      ).resolves.toMatchObject({
        issues: [
          {
            code: 'LIMINA_PACKAGE_PUBLINT',
            external: { code: 'EXPORT_MISSING', tool: 'publint' },
            task: 'package:check',
          },
        ],
      });
    });
  });

  it.each([
    {
      activeCode: LIMINA_CHECK_ISSUE_CODES.commandFailed,
      retiredCode: LIMINA_CHECK_ISSUE_CODES.pipelineCommandFailed,
      task: 'command',
    },
  ] as const)(
    'keeps the retired $retiredCode readable',
    async ({ activeCode, retiredCode, task }) => {
      await withTemporaryDirectory(async (rootDirectory) => {
        const issue = createLiminaCheckIssue({
          code: activeCode,
          rootDir: rootDirectory,
          task,
        });

        await writeRawCheckSnapshot(
          rootDirectory,
          createCheckSnapshot([{ ...issue, code: retiredCode }]),
        );

        await expect(
          readCheckIssueSnapshot(rootDirectory),
        ).resolves.toMatchObject({
          issues: [{ code: retiredCode, task }],
        });
      });
    },
  );

  it.each([
    ['unknown', 'LIMINA_HISTORICAL_EXTENSION_CODE', 'source:check'],
    ['planned', LIMINA_CHECK_ISSUE_CODES.releaseConsistency, 'release:check'],
    [
      'task-mismatched',
      LIMINA_CHECK_ISSUE_CODES.workspaceRegionOverlap,
      'source:check',
    ],
  ] as const)(
    'rejects %s codes from the current reader',
    async (_name, code, task) => {
      await expectRejectedRawSnapshot((rootDirectory) =>
        createOverriddenSourceIssueSnapshot(rootDirectory, code, task),
      );
    },
  );

  it.each([
    ['unknown', 'LIMINA_NOT_REGISTERED', 'source:check'],
    ['planned', LIMINA_CHECK_ISSUE_CODES.releaseConsistency, 'release:check'],
    ['retired', LIMINA_CHECK_ISSUE_CODES.pipelineCommandFailed, 'command'],
    [
      'task-mismatched',
      LIMINA_CHECK_ISSUE_CODES.workspaceRegionOverlap,
      'source:check',
    ],
  ] as const)(
    'rejects %s codes from the current writer',
    async (_name, code, task) => {
      await expectRejectedWriterSnapshot((rootDirectory) =>
        createOverriddenSourceIssueSnapshot(rootDirectory, code, task),
      );
    },
  );

  it('names the supported version when the writer rejects an old wire model', async () => {
    await expectRejectedWriterSnapshot(
      () =>
        ({
          ...createCheckSnapshot(),
          version: CHECK_ISSUE_SNAPSHOT_VERSION - 1,
        }) as unknown as CheckIssueSnapshot,
      `Invalid v${CHECK_ISSUE_SNAPSHOT_VERSION} check snapshot wire model.`,
    );
  });

  it.each([
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    CHECK_ISSUE_SNAPSHOT_VERSION + 1,
  ])('returns null for check snapshot version %i', async (version) => {
    await expectRejectedRawSnapshot(() => ({
      ...createCheckSnapshot(),
      version,
    }));
  });

  it.each([
    [
      'result disagrees with task state',
      (run: LiminaCheckRunSummary) => {
        run.result = 'passed';
        run.tasks[0]!.state = 'failed';
      },
    ],
    [
      'run timing is incomplete',
      (run: LiminaCheckRunSummary) => {
        delete run.completedAt;
      },
    ],
    [
      'a task remains planned',
      (run: LiminaCheckRunSummary) => {
        run.tasks[0]!.state = 'planned';
        delete run.tasks[0]!.startedAt;
        delete run.tasks[0]!.completedAt;
        delete run.tasks[0]!.durationMs;
      },
    ],
  ] as const)('rejects current v7 completed when %s', async (_name, mutate) => {
    const run = buildRun(createCompletedRun(), mutate);
    await expectRejectedRawSnapshot(() => createCheckSnapshot([], { run }));
  });

  it('accepts check-owned snapshots and rejects standalone completed snapshots', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      await writeRawCheckSnapshot(
        rootDirectory,
        createCheckSnapshot([], {
          run: {
            command: 'limina check',
            createdAt: '2026-06-20T00:00:00.000Z',
            result: 'not-run',
            tasks: [createPlannedTask('task:proof', 'proof:check')],
          },
          status: 'not-run',
        }),
      );
      await expect(
        readCheckIssueSnapshot(rootDirectory),
      ).resolves.toMatchObject({
        run: { result: 'not-run', tasks: [{ state: 'planned' }] },
      });

      await expectRawCheckSnapshotRejected(
        rootDirectory,
        createCheckSnapshot([], { command: 'limina source check' }),
      );
      await expectRawCheckSnapshotRejected(
        rootDirectory,
        createCheckSnapshot([], {
          run: {
            command: 'limina check',
            createdAt: '2026-06-20T00:00:00.000Z',
            result: 'failed',
            tasks: [
              {
                generation: 0,
                id: 'legacy-v5:forged',
                issueTask: 'proof:check',
                kind: 'task',
                label: 'proof:check',
                state: 'failed',
              },
            ],
          },
        }),
      );
    });
  });

  it('rejects invalid current writer models before replacing the snapshot', async () => {
    const invalidRun = buildRun(createCompletedRun(), (run) => {
      delete run.tasks[0]!.completedAt;
    });
    await expectRejectedWriterSnapshot(
      () => createCheckSnapshot([], { run: invalidRun }),
      'Invalid completed check run summary',
    );
  });

  it.each([
    [
      'passed run carries a blocker',
      () =>
        buildRun(createCompletedRun(), (run) => {
          run.blockedBy = { id: run.tasks[0]!.id, label: run.tasks[0]!.label };
        }),
    ],
    [
      'failed run has no failed task',
      () =>
        buildRun(createCompletedRun(), (run) => {
          run.result = 'failed';
        }),
    ],
    [
      'failed run contains a blocked task',
      () =>
        buildRun(createBlockedRun(), (run) => {
          run.result = 'failed';
          delete run.blockedBy;
        }),
    ],
    [
      'failed run carries a blocker',
      () =>
        buildRun(createCompletedRun(), (run) => {
          run.tasks[0]!.state = 'failed';
          run.result = 'failed';
          run.blockedBy = { id: run.tasks[0]!.id, label: run.tasks[0]!.label };
        }),
    ],
    [
      'blocked run has no synthetic task',
      () =>
        buildRun(createCompletedRun(), (run) => {
          run.tasks[0]!.state = 'failed';
          run.result = 'blocked';
          run.blockedBy = { id: run.tasks[0]!.id, label: run.tasks[0]!.label };
        }),
    ],
    [
      'blocked run is missing run blocker',
      () =>
        buildRun(createBlockedRun('skipped'), (run) => {
          delete run.blockedBy;
        }),
    ],
    [
      'run blocker is unknown',
      () =>
        buildRun(createBlockedRun(), (run) => {
          run.blockedBy = { id: 'task:missing', label: 'missing' };
        }),
    ],
    [
      'run blocker label is stale',
      () =>
        buildRun(createBlockedRun(), (run) => {
          run.blockedBy = { ...run.blockedBy!, label: 'wrong label' };
        }),
    ],
    [
      'task ids are duplicated',
      () =>
        buildRun(createBlockedRun(), (run) => {
          run.tasks[1]!.id = run.tasks[0]!.id;
        }),
    ],
    [
      'task generation is invalid',
      () =>
        buildRun(createCompletedRun(), (run) => {
          run.tasks[0]!.generation = -1;
        }),
    ],
  ] as const)(
    'rejects completed run semantics when %s',
    async (_name, createRun) => {
      const run = createRun();
      await expectRejectedRawSnapshot(() => createCheckSnapshot([], { run }));
    },
  );

  it.each([
    ['passed', createCompletedRun()],
    [
      'failed',
      createCompletedRun([createCompletedTask({ state: 'failed' })], 'failed'),
    ],
    ['blocked', createBlockedRun()],
    ['skipped', createBlockedRun('skipped')],
  ] as const)('accepts a valid %s completed model', async (_name, run) => {
    await withTemporaryDirectory(async (rootDirectory) => {
      await writeCheckSnapshot(rootDirectory, createCheckSnapshot([], { run }));
      await expect(
        readCheckIssueSnapshot(rootDirectory),
      ).resolves.not.toBeNull();
    });
  });

  it('accepts canonical checker target roots within one task occurrence', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const { run } = createCheckerCompletedRun();

      await writeCheckSnapshot(rootDirectory, createCheckSnapshot([], { run }));
      await expect(
        readCheckIssueSnapshot(rootDirectory),
      ).resolves.toMatchObject({
        run: {
          result: 'failed',
          tasks: [
            {
              checkItems: [
                { name: 'root A', status: 'failed' },
                { name: 'root B', status: 'failed' },
                {
                  blockedBy: [{ name: 'root A' }, { name: 'root B' }],
                  name: 'consumer',
                  status: 'blocked',
                },
              ],
            },
          ],
        },
      });
    });
  });

  it.each<
    readonly [
      string,
      (items: {
        consumer: CheckerTargetItem;
        rootA: CheckerTargetItem;
        rootB: CheckerTargetItem;
      }) => void,
    ]
  >([
    [
      'duplicate target id',
      ({ rootA, rootB }) => {
        rootB.id = rootA.id;
      },
    ],
    [
      'malformed target id',
      ({ rootA }) => {
        rootA.id = 'task:not-a-checker-id';
      },
    ],
    [
      'unknown blocker',
      ({ consumer }) => {
        consumer.blockedBy = [
          { id: createCheckerTargetId(['missing']), name: 'missing' },
        ];
      },
    ],
    [
      'self blocker',
      ({ consumer }) => {
        consumer.blockedBy = [{ id: consumer.id, name: consumer.name }];
      },
    ],
    [
      'passed root',
      ({ rootA }) => {
        rootA.status = 'passed';
      },
    ],
    [
      'blocked root',
      ({ rootA, rootB }) => {
        rootA.status = 'blocked';
        rootA.blockedBy = [{ id: rootB.id, name: rootB.name }];
      },
    ],
    [
      'skipped root',
      ({ rootA }) => {
        rootA.status = 'skipped';
      },
    ],
    [
      'blocker name mismatch',
      ({ consumer }) => {
        consumer.blockedBy = [
          { ...consumer.blockedBy![0]!, name: 'wrong name' },
          consumer.blockedBy![1]!,
        ];
      },
    ],
    [
      'duplicate blocker root',
      ({ consumer }) => {
        consumer.blockedBy = [consumer.blockedBy![0]!, consumer.blockedBy![0]!];
      },
    ],
    [
      'noncanonical blocker order',
      ({ consumer }) => {
        consumer.blockedBy = consumer.blockedBy!.toReversed();
      },
    ],
  ])('rejects checker target relation with %s', async (_name, mutate) => {
    const { run } = createCheckerCompletedRun();
    const [rootA, rootB, consumer] = getCheckerTargetItems(run);
    mutate({ consumer: consumer!, rootA: rootA!, rootB: rootB! });

    await expectRejectedRawSnapshot(() => createCheckSnapshot([], { run }));
  });

  it.each([45, undefined, -1, NaN, Infinity])(
    'validates optional command timing %s in the persisted checker target',
    async (commandDurationMs) => {
      await withTemporaryDirectory(async (rootDirectory) => {
        const { run } = createCheckerCompletedRun();
        const item = getCheckerTargetItems(run)[0];
        if (!item) throw new Error('Expected checker item.');
        item.durationMs = 123;
        item.commandDurationMs = commandDurationMs;

        const snapshotInput = createCheckSnapshot([], { run });
        if (commandDurationMs === undefined || commandDurationMs === 45) {
          await writeCheckSnapshot(rootDirectory, snapshotInput);
          const snapshot = await readCheckIssueSnapshot(rootDirectory);
          expect(snapshot?.run?.tasks[0]?.checkItems?.[0]).toMatchObject({
            durationMs: 123,
            ...(commandDurationMs !== undefined && { commandDurationMs }),
          });
        } else {
          await expect(
            writeCheckSnapshot(rootDirectory, snapshotInput),
          ).rejects.toThrow();
        }
      }, 'limina-command-timing-');
    },
  );

  it('allows the same checker target id in different execution task occurrences', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const repeatedId = createCheckerTargetId(['repeated']);
      const tasks = ['task:first', 'task:second'].map((id, index) =>
        createCompletedTask({
          checkItems: [
            {
              id: repeatedId,
              itemKind: 'checker-target',
              name: 'repeated target',
              status: 'passed',
            },
          ],
          completedAt: `2026-06-20T00:00:0${index + 1}.000Z`,
          id,
          issueTask: 'checker:build',
          label: `checker build ${index + 1}`,
          startedAt: `2026-06-20T00:00:0${index}.000Z`,
        }),
      );

      await writeCheckSnapshot(
        rootDirectory,
        createCheckSnapshot([], { run: createCompletedRun(tasks) }),
      );
      await expect(
        readCheckIssueSnapshot(rootDirectory),
      ).resolves.not.toBeNull();
    });
  });

  it('validates v11 phase items, reused checker targets, domain units, and cache publish duration', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const reusedId = createCheckerTargetId(['reused-producer']);
      const baseTask = createCompletedTask({
        checkItems: [
          {
            durationMs: 120,
            itemKind: 'phase',
            name: 'prepare graph check inputs',
            status: 'passed',
          },
          {
            checksPassed: 1,
            checksTotal: 1,
            durationMs: 1,
            issues: 0,
            itemKind: 'check',
            name: 'source graph routes',
            status: 'passed',
            unit: 'projects',
          },
          {
            checksPassed: 0,
            checksTotal: 0,
            id: reusedId,
            issues: 0,
            itemKind: 'checker-target',
            name: 'reused tsc checker entry',
            status: 'reused',
            unit: 'entries',
          },
        ],
        checksPassed: 1,
        checksTotal: 1,
        id: 'task:v11',
        issueTask: 'graph:check',
        label: 'graph:check',
      });
      const validRun = {
        ...createCompletedRun([baseTask]),
        cachePublishDurationMs: 42.5,
      };

      await writeCheckSnapshot(
        rootDirectory,
        createCheckSnapshot([], { run: validRun }),
      );
      const restored = await readCheckIssueSnapshot(rootDirectory);
      expect(restored?.run?.cachePublishDurationMs).toBe(42.5);
      expect(restored?.run?.tasks[0]?.checkItems).toMatchObject([
        {
          durationMs: 120,
          itemKind: 'phase',
          name: 'prepare graph check inputs',
          status: 'passed',
        },
        {
          itemKind: 'check',
          name: 'source graph routes',
          unit: 'projects',
        },
        {
          id: reusedId,
          itemKind: 'checker-target',
          status: 'reused',
          unit: 'entries',
        },
      ]);

      const invalidRuns = [
        {
          ...validRun,
          tasks: [
            {
              ...baseTask,
              checkItems: [
                {
                  checksTotal: 1,
                  durationMs: 10,
                  itemKind: 'phase',
                  name: 'invalid phase with checksTotal',
                  status: 'passed',
                },
              ],
            },
          ],
        },
        {
          ...validRun,
          tasks: [
            {
              ...baseTask,
              checkItems: [
                {
                  checksPassed: 1,
                  checksTotal: 1,
                  issues: 0,
                  itemKind: 'check',
                  name: 'bad unit',
                  status: 'passed',
                  unit: 'widgets',
                },
              ],
            },
          ],
        },
        { ...validRun, cachePublishDurationMs: -1 },
      ];

      for (const invalidRun of invalidRuns) {
        await expect(
          writeCheckSnapshot(rootDirectory, {
            ...createCheckSnapshot(),
            run: invalidRun,
          } as unknown as CheckIssueSnapshot),
        ).rejects.toThrow();
      }
    }, 'limina-snapshot-v11-');
  });

  it('validates v12 daemon telemetry on run and task summaries and rejects malformed shapes', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const validTask = {
        ...createCompletedTask({
          checksPassed: 3,
          checksTotal: 3,
          id: 'task:graph',
          issueTask: 'graph:check',
          label: 'graph:check',
        }),
        daemon: {
          bytes: 49_152,
          cachedRules: 2,
          calls: 3,
          codecDurationMs: 1.5,
          ipcDurationMs: 2.8,
          totalRules: 3,
          workDurationMs: 4.2,
        },
      };
      const validRun = {
        ...createCompletedRun([validTask]),
        daemon: {
          analysisDurationMs: 42.5,
          analysisMode: 'incremental' as const,
          bindDurationMs: 44,
          changedFiles: 2,
          connectDurationMs: 1.2,
          consumerPrepareDurationMs: 120,
          ipcBytes: 128_000,
          ipcCalls: 9,
          ipcCodecDurationMs: 3.1,
          ipcDurationMs: 6.4,
          queueDurationMs: 0.5,
          rebuiltProjects: 2,
          reusedProjects: 16,
          spawnDurationMs: 48,
          spawned: true,
          totalProjects: 18,
          workDurationMs: 55.2,
        },
      };

      await writeCheckSnapshot(
        rootDirectory,
        createCheckSnapshot([], { run: validRun }),
      );
      const restored = await readCheckIssueSnapshot(rootDirectory);
      expect(restored?.version).toBe(CHECK_ISSUE_SNAPSHOT_VERSION);
      expect(restored?.run?.daemon).toEqual(validRun.daemon);
      expect(restored?.run?.tasks[0]?.daemon).toEqual(validTask.daemon);

      const invalidRuns = [
        {
          ...validRun,
          daemon: { ...validRun.daemon, spawned: false },
        },
        {
          ...validRun,
          daemon: { ...validRun.daemon, analysisMode: 'unknown' },
        },
        {
          ...validRun,
          daemon: { ...validRun.daemon, extraField: 1 },
        },
        {
          ...validRun,
          tasks: [
            {
              ...validTask,
              daemon: { ...validTask.daemon, cachedRules: 5, totalRules: 3 },
            },
          ],
        },
        {
          ...validRun,
          result: 'blocked',
          blockedBy: { id: 'task:root', label: 'workspace:validate' },
          tasks: [
            createCompletedTask({
              id: 'task:root',
              issueTask: 'workspace:validate',
              kind: 'preparation',
              label: 'workspace:validate',
              reason: 'failed',
              state: 'failed',
            }),
            {
              daemon: validTask.daemon,
              generation: 0,
              id: 'task:blocked',
              issueTask: 'graph:check',
              kind: 'task',
              label: 'graph:check',
              state: 'blocked',
              blockedBy: { id: 'task:root', label: 'workspace:validate' },
            },
          ],
        },
      ];

      for (const invalidRun of invalidRuns) {
        await expect(
          writeCheckSnapshot(rootDirectory, {
            ...createCheckSnapshot(),
            run: invalidRun,
          } as unknown as CheckIssueSnapshot),
        ).rejects.toThrow();
      }

      await expect(
        writeCheckSnapshot(rootDirectory, {
          command: 'limina check',
          createdAt: '2026-07-17T00:00:00.000Z',
          issues: [],
          run: {
            command: 'limina check',
            createdAt: '2026-07-17T00:00:00.000Z',
            daemon: validRun.daemon,
            result: 'not-run',
            tasks: [],
          },
          status: 'not-run',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        } as unknown as CheckIssueSnapshot),
      ).rejects.toThrow();
    }, 'limina-snapshot-v12-');
  });

  it('keeps task ids and checker target ids in separate identity spaces', async () => {
    const { ids, run } = createCheckerCompletedRun();
    run.tasks[0]!.id = ids.rootA;

    await expectRejectedRawSnapshot(() => createCheckSnapshot([], { run }));
  });

  it('normalizes builder paths, derives scope, and creates stable ids', () => {
    const issueInput = {
      code: 'LIMINA_GRAPH_REFERENCE_MISSING',
      filePath: '/repo/packages/app/src/index.ts:12:3',
      reason: 'missing ref',
      rootDir: '/repo',
      task: 'graph:check',
      title: 'Missing project reference',
    } as const;
    const issue = createLiminaCheckIssue(issueInput);
    const sameIssue = createLiminaCheckIssue(issueInput);

    expect(issue.filePath).toBe('packages/app/src/index.ts');
    expect(issue.scope).toBe('packages/app/src');
    expect(issue.domain).toBe('graph');
    expect(issue.id).toBe(sameIssue.id);
  });

  it('returns null for missing and corrupt check snapshots', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();

      const snapshotPath = getCheckIssueSnapshotPath(rootDirectory);
      await mkdir(path.dirname(snapshotPath), { recursive: true });
      await writeFile(snapshotPath, '{not valid json\n');
      await expect(readCheckIssueSnapshot(rootDirectory)).resolves.toBeNull();
    });
  });

  it('preserves run metadata and existing issues across append and complete writes', async () => {
    await withTemporaryDirectory(async (rootDirectory) => {
      const namespace = artifactNamespace(rootDirectory);
      const firstIssue = createLiminaCheckIssue({
        code: 'LIMINA_GRAPH_REFERENCE_MISSING',
        filePath: 'packages/app/src/index.ts',
        reason: 'missing ref',
        rootDir: rootDirectory,
        task: 'graph:check',
        title: 'Missing project reference',
      });
      const secondIssue = createLiminaCheckIssue({
        code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
        filePath: 'packages/app/src/internal.ts',
        reason: 'not covered',
        rootDir: rootDirectory,
        task: 'proof:check',
        title: 'Uncovered source file',
      });

      await writeNotRunCheckIssueSnapshot({
        artifactNamespace: namespace,
        command: 'limina check',
        rootDir: rootDirectory,
        run: {
          command: 'limina check',
          createdAt: '2026-06-20T00:00:00.000Z',
          result: 'not-run',
          tasks: [
            createPlannedTask('graph', 'graph:check'),
            createPlannedTask('proof', 'proof:check'),
          ],
        },
      });

      await appendCheckIssues({
        artifactNamespace: namespace,
        issues: [firstIssue],
        rootDir: rootDirectory,
      });

      expect(await readCheckIssueSnapshot(rootDirectory)).toMatchObject({
        issues: [{ code: 'LIMINA_GRAPH_REFERENCE_MISSING' }],
        run: {
          result: 'not-run',
          tasks: [
            { kind: 'task', label: 'graph:check', state: 'planned' },
            { kind: 'task', label: 'proof:check', state: 'planned' },
          ],
        },
      });

      await completeCheckIssueSnapshot({
        artifactNamespace: namespace,
        rootDir: rootDirectory,
        run: {
          blockedBy: { id: 'graph', label: 'graph:check' },
          command: 'limina check',
          completedAt: '2026-06-20T00:00:02.000Z',
          createdAt: '2026-06-20T00:00:00.000Z',
          durationMs: 2000,
          result: 'blocked',
          startedAt: '2026-06-20T00:00:00.000Z',
          tasks: [
            createCompletedTask({
              id: 'graph',
              issueTask: 'graph:check',
              label: 'graph:check',
              state: 'failed',
            }),
            {
              generation: 0,
              id: 'proof',
              issueTask: 'proof:check',
              kind: 'task',
              label: 'proof:check',
              reason: 'skipped after "graph:check" failed',
              state: 'skipped',
            },
          ],
        },
      });
      await appendCheckIssues({
        artifactNamespace: namespace,
        issues: [secondIssue],
        rootDir: rootDirectory,
      });

      expect(await readCheckIssueSnapshot(rootDirectory)).toMatchObject({
        issues: [
          { code: 'LIMINA_GRAPH_REFERENCE_MISSING' },
          { code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE' },
        ],
        run: {
          result: 'blocked',
          tasks: [
            { label: 'graph:check', state: 'failed' },
            { label: 'proof:check', state: 'skipped' },
          ],
        },
      });
    });
  });

  it('formats the default run summary across tasks', () => {
    const plainOutput = formatPlainHumanInventory({
      snapshot: createCheckSnapshot([
        {
          code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
          filePath: 'packages/app/src/internal.ts',
          reason: 'not covered',
          scope: 'packages/app/src',
          task: 'proof:check',
          title: 'Uncovered source file',
        },
        {
          checkerName: 'tsc',
          code: 'LIMINA_CHECKER_BUILD_FAILED',
          filePath: '.limina/checkers/tsc/tsconfig.json',
          reason: 'build failed',
          task: 'checker:build',
          title: 'Checker build failed',
        },
        {
          code: 'LIMINA_PACKAGE_CHECK_FAILED',
          detailLines: ['[publint] package export is invalid'],
          packageManifestPath: 'packages/app/dist/package.json',
          packageName: '@example/app',
          reason: 'package failed',
          task: 'package:check',
          title: 'Package check failed',
          tool: 'publint',
        },
        {
          code: 'LIMINA_PACKAGE_CHECK_FAILED',
          packageName: '@example/app',
          reason: 'package failed',
          task: 'package:check',
          title: 'Package check failed',
          tool: 'attw',
        },
      ]),
    });

    expectContainsAll(plainOutput, [
      'Limina check issue summary',
      'Status: completed',
      'Matched: 4 / 4 issues',
      'Issue overview:',
      'Tasks: package:check (2)',
      'Packages: @example/app (2)',
      'Top rules:',
      '2  LIMINA_PACKAGE_CHECK_FAILED',
      'Next commands:',
      'limina check --issues --limit 20',
      'limina check --issues --task package:check',
      'LIMINA_PACKAGE_CHECK_FAILED',
    ]);
  });

  it('formats empty and filtered unified snapshots', () => {
    expect(formatHumanInventory({ snapshot: null })).toContain(
      'No check issue snapshot found.',
    );
    expect(
      formatHumanInventory({
        snapshot: createCheckSnapshot([], { status: 'not-run' }),
      }),
    ).toContain('No completed check issue snapshot is available');

    const plainEmptyOutput = formatPlainHumanInventory({
      snapshot: createCheckSnapshot(),
    });
    expectContainsAll(plainEmptyOutput, [
      'Limina check issue summary',
      'Matched: 0 / 0 issues',
      'Tasks: (none)',
      'Packages: (none)',
      'Top rules:',
      '(none)',
    ]);

    const plainFilteredOutput = formatPlainHumanInventory({
      filters: { tasks: ['proof:check'] },
      snapshot: createCheckSnapshot([
        {
          code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
          filePath: 'packages/app/src/internal.ts',
          reason: 'not covered',
          task: 'proof:check',
          title: 'Uncovered source file',
        },
        {
          code: 'LIMINA_PACKAGE_CHECK_FAILED',
          packageName: '@example/app',
          reason: 'package failed',
          task: 'package:check',
          title: 'Package check failed',
          tool: 'publint',
        },
      ]),
    });

    expectContainsAll(plainFilteredOutput, [
      'Limina check issue summary',
      'Filters:',
      'task: proof:check',
      'Matched: 1 / 2 issues',
      'Tasks: proof:check (1)',
    ]);
    expect(plainFilteredOutput).not.toContain('package:check');
  });

  it('colors issue inventory summary titles like live check summaries', () => {
    const passedOutput = formatHumanInventory({
      snapshot: createCheckSnapshot([], { run: createCompletedRun() }),
    });
    const failedOutput = formatHumanInventory({
      snapshot: createCheckSnapshot(
        [
          {
            code: 'LIMINA_SOURCE_UNCOVERED_FILE',
            reason: 'source file is not covered',
            task: 'source:check',
            title: 'Uncovered source file',
          },
        ],
        { run: createCompletedRun([], 'failed') },
      ),
    });

    expect(passedOutput).toContain(
      `${ANSI_ESCAPE}[32m╭ Limina check issue summary`,
    );
    expectContainsAll(failedOutput, [
      `${ANSI_ESCAPE}[31m╭ Limina check issue summary`,
      `${ANSI_ESCAPE}[35mIssue overview:${ANSI_ESCAPE}[0m`,
      `${ANSI_ESCAPE}[34mTop rules:${ANSI_ESCAPE}[0m`,
      `${ANSI_ESCAPE}[36mPrimary blockers:${ANSI_ESCAPE}[0m`,
      `${ANSI_ESCAPE}[36mNext commands:${ANSI_ESCAPE}[0m`,
    ]);
  });

  it('omits ANSI from detailed issue inventory output when color is disabled', () => {
    const output = formatHumanInventory({
      color: false,
      snapshot: createCheckSnapshot(
        [
          {
            code: 'LIMINA_SOURCE_UNCOVERED_FILE',
            reason: 'source file is not covered',
            task: 'source:check',
            title: 'Uncovered source file',
          },
        ],
        { run: createCompletedRun([], 'failed') },
      ),
      view: 'detailed',
    });

    expect(output).not.toMatch(ANSI_PATTERN);
    expectContainsAll(output, [
      'Limina check issue summary',
      'Uncovered source file',
    ]);
  });

  it('filters internal preparation failures by graph:materialize issue task', () => {
    const snapshot = createCheckSnapshot([
      createLiminaCheckIssue({
        code: 'LIMINA_GRAPH_MATERIALIZE_FAILED',
        reason: 'generated artifacts could not be written',
        rootDir: '/repo',
        task: 'graph:materialize',
        title: 'Graph materialization failed',
      }),
      createLiminaCheckIssue({
        code: 'LIMINA_GRAPH_PREPARE_FAILED',
        reason: 'explicit graph prepare failed',
        rootDir: '/repo',
        task: 'graph:prepare',
        title: 'Graph prepare failed',
      }),
    ]);
    const plainOutput = formatPlainHumanInventory({
      filters: { tasks: ['graph:materialize'] },
      snapshot,
    });

    expectContainsAll(plainOutput, [
      'task: graph:materialize',
      'Matched: 1 / 2 issues',
      'LIMINA_GRAPH_MATERIALIZE_FAILED',
    ]);
    expect(plainOutput).not.toContain('LIMINA_GRAPH_PREPARE_FAILED');
  });

  it('formats detailed, json, and ndjson issue inventory output', () => {
    const issue = createLiminaCheckIssue({
      code: 'LIMINA_PACKAGE_PUBLINT',
      evidence: [{ label: 'publint', value: 'export is invalid' }],
      external: {
        code: 'EXPORT_MISSING',
        message: 'export is invalid',
        tool: 'publint',
      },
      filePath: 'packages/app/dist/index.js',
      fixSteps: ['Fix package exports.', 'Rebuild package output.'],
      packageManifestPath: 'packages/app/dist/package.json',
      packageName: '@example/app',
      reason: 'publint reported an invalid export.',
      rootDir: '/repo',
      summary: 'Package export is invalid.',
      task: 'package:check',
      title: 'Publint package issue',
      tool: 'publint',
      verifyCommands: ['limina package check'],
    });
    const snapshot = createCheckSnapshot([issue]);
    const plainDetails = formatPlainHumanInventory({ snapshot, verbose: true });
    const json = parseJsonInventory<{
      issueCount: number;
      issues: CheckIssueSnapshot['issues'];
      overview: { issueCount: number };
      run?: CheckIssueSnapshot['run'];
      topBlockers: { code: string }[];
    }>(snapshot);
    const ndjson = formatCheckIssueSnapshotInventory({
      format: 'ndjson',
      snapshot,
    });

    expectContainsAll(plainDetails, [
      'Package export is invalid.',
      'external:',
      'code: EXPORT_MISSING',
      'fix steps:',
      'verify:',
      'Fix package exports.',
      'limina package check',
    ]);
    expect(json.issueCount).toBe(1);
    expect(json.overview.issueCount).toBe(1);
    expect(json.issues[0]?.id).toBe(issue.id);
    expect(json.topBlockers[0]?.code).toBe('LIMINA_PACKAGE_PUBLINT');
    expect(JSON.parse(ndjson)).toMatchObject({
      code: 'LIMINA_PACKAGE_PUBLINT',
      id: issue.id,
    });
  });

  it('keeps completed, JSON, NDJSON, and human issue order independent of localeCompare', () => {
    const issues = ['ä.ts', 'z.ts'].map((filePath) =>
      createLiminaCheckIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        filePath,
        reason: `${filePath} failed.`,
        rootDir: '/repo',
        task: 'source:check',
        title: 'Source issue',
      }),
    );
    const render = (): {
      completed: string;
      human: string;
      ids: string[];
      json: string;
      ndjson: string;
    } => {
      const ordered = sortCollectedIssues([
        { issues, taskId: 'source', taskOrder: 0 },
      ]);
      const snapshot = createCheckSnapshot(ordered);
      return {
        completed: JSON.stringify(snapshot),
        human: formatHumanInventory({
          color: false,
          limit: null,
          snapshot,
          verbose: true,
        }),
        ids: ordered
          .map((issue) => issue.id)
          .filter((id): id is string => id !== undefined),
        json: formatCheckIssueSnapshotInventory({ format: 'json', snapshot }),
        ndjson: formatCheckIssueSnapshotInventory({
          format: 'ndjson',
          snapshot,
        }),
      };
    };
    const baseline = render();
    const localeCompare = vi
      .spyOn(String.prototype, 'localeCompare')
      .mockImplementation(function invertedLocaleCompare(
        this: string,
        other: string,
      ) {
        return this < other ? 1 : this > other ? -1 : 0;
      });

    try {
      const inverted = render();
      expect(inverted).toEqual(baseline);
      expect(localeCompare).not.toHaveBeenCalled();
      expect(baseline.ids).toEqual(
        issues.toReversed().map((issue) => issue.id),
      );
      expect(baseline.human.indexOf('z.ts')).toBeLessThan(
        baseline.human.indexOf('ä.ts'),
      );
      const parsedJson = JSON.parse(baseline.json) as {
        issues: CheckIssueSnapshot['issues'];
      };
      expect(parsedJson.issues.map((issue) => issue.id)).toEqual(baseline.ids);
      const ndjsonIds = baseline.ndjson
        .split('\n')
        .map(
          (line) =>
            (JSON.parse(line) as CheckIssueSnapshot['issues'][number]).id,
        );
      expect(ndjsonIds).toEqual(baseline.ids);
    } finally {
      localeCompare.mockRestore();
    }
  });

  it('preserves resource module source codes in JSON and NDJSON inventories', () => {
    const issues = [
      createLiminaCheckIssue({
        checkerName: 'tsc',
        code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
        filePath: 'packages/app/src/index.ts',
        reason: 'The physical resource is missing.',
        rootDir: '/repo',
        task: 'source:check',
        title: 'Resource module was not found',
      }),
    ];
    const snapshot = createCheckSnapshot(issues);
    const json = parseJsonInventory<{ issues: CheckIssueSnapshot['issues'] }>(
      snapshot,
    );
    const ndjson = parseNdjsonInventory(snapshot);

    expect(json.issues.map((issue) => issue.code)).toEqual(
      issues.map((issue) => issue.code),
    );
    expect(ndjson).toEqual([
      expect.objectContaining({
        checkerName: 'tsc',
        code: LIMINA_CHECK_ISSUE_CODES.sourceResourceModuleNotFound,
        task: 'source:check',
      }),
    ]);
  });

  it('preserves the frozen machine inventory payload and issue order', () => {
    const issues: CheckIssueSnapshot['issues'] = [
      {
        code: 'RULE_B',
        filePath: 'packages/b/src/b.ts',
        packageName: '@example/b',
        reason: 'Rule B failed.',
        severity: 'warning',
        task: 'proof:check',
        title: 'Rule B',
      },
      {
        code: 'RULE_A',
        filePath: 'packages/a/src/a.ts',
        packageName: '@example/a',
        reason: 'Rule A failed.',
        task: 'source:check',
        title: 'Rule A',
      },
      {
        code: 'RULE_A',
        filePath: 'packages/b/src/a.ts',
        packageName: '@example/b',
        reason: 'Rule A failed.',
        task: 'source:check',
        title: 'Rule A',
      },
    ];
    const run = createCompletedRun([], 'failed');
    const snapshot = createCheckSnapshot(issues, {
      createdAt: '2026-07-17T00:00:00.000Z',
      run,
    });

    expect(parseJsonInventory(snapshot)).toEqual({
      command: 'limina check',
      createdAt: '2026-07-17T00:00:00.000Z',
      filters: {},
      issueCount: 3,
      issues,
      overview: {
        affectedFiles: 3,
        affectedPackages: 2,
        affectedScopes: 2,
        checkers: [],
        issueCount: 3,
        packages: [
          { count: 2, name: '@example/b' },
          { count: 1, name: '@example/a' },
        ],
        rules: [
          { count: 2, name: 'RULE_A' },
          { count: 1, name: 'RULE_B' },
        ],
        scopes: [
          { count: 2, name: 'packages/b/src' },
          { count: 1, name: 'packages/a/src' },
        ],
        severities: [
          { count: 2, name: 'error' },
          { count: 1, name: 'warning' },
        ],
        tasks: [
          { count: 2, name: 'source:check' },
          { count: 1, name: 'proof:check' },
        ],
      },
      run,
      status: 'completed',
      topBlockers: [
        {
          affectedFiles: 2,
          affectedPackages: 2,
          code: 'RULE_A',
          count: 2,
          packages: [
            { count: 1, name: '@example/a' },
            { count: 1, name: '@example/b' },
          ],
          summary: 'Rule A failed.',
          task: 'source:check',
          title: 'Rule A',
        },
        {
          affectedFiles: 1,
          affectedPackages: 1,
          code: 'RULE_B',
          count: 1,
          packages: [{ count: 1, name: '@example/b' }],
          severity: 'warning',
          summary: 'Rule B failed.',
          task: 'proof:check',
          title: 'Rule B',
        },
      ],
      version: CHECK_ISSUE_SNAPSHOT_VERSION,
    });
    expect(parseNdjsonInventory(snapshot)).toEqual(issues);
  });

  it('does not mutate snapshots or issue ids across human inventory views', () => {
    const snapshot = createCheckSnapshot([
      createLiminaCheckIssue({
        code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
        evidence: [{ label: 'details', lines: ['one', 'two'] }],
        filePath: '/repo/packages/app/src/index.ts',
        packageName: '@example/app',
        reason: 'Root A failed.',
        rootDir: '/repo',
        task: 'source:check',
        title: 'Root A',
      }),
      createLiminaCheckIssue({
        code: LIMINA_CHECK_ISSUE_CODES.proofCheckFailed,
        filePath: '/repo/packages/lib/src/index.ts',
        packageName: '@example/lib',
        reason: 'Root B failed.',
        rootDir: '/repo',
        task: 'proof:check',
        title: 'Root B',
      }),
    ]);
    const before = JSON.stringify(snapshot);
    const ids = snapshot.issues.map((issue) => issue.id);

    formatHumanInventory({ snapshot, view: 'summary' });
    formatHumanInventory({ snapshot, view: 'compact' });
    formatHumanInventory({ snapshot, verbose: true, view: 'detailed' });
    formatHumanInventory({ limit: null, snapshot, view: 'compact' });

    expect(JSON.stringify(snapshot)).toBe(before);
    expect(snapshot.issues.map((issue) => issue.id)).toEqual(ids);
  });

  it('keeps invocation identity in every generated query command', () => {
    const invocationId = '00000000-0000-4000-8000-000000000000';
    const issue = createLiminaCheckIssue({
      code: LIMINA_CHECK_ISSUE_CODES.sourceCheckFailed,
      filePath: '/repo/packages/app/src/index.ts',
      reason: 'Root A failed.',
      rootDir: '/repo',
      task: 'source:check',
      title: 'Root A',
    });
    const output = stripAnsi(
      formatCheckIssueSnapshotInventory({
        color: false,
        format: 'human',
        invocation: {
          completedAt: '2026-07-17T00:00:01.000Z',
          invocationId,
          kind: 'standalone-invocation',
          result: 'failed',
          version: 1,
        },
        presentation: {
          maxIssues: 20,
          maxPrimaryBlockers: DEFAULT_PRIMARY_BLOCKER_LIMIT,
          view: 'compact',
        },
        queryContext: {
          effectiveFormat: 'human',
          filters: {},
          global: {},
          invocationId,
          limit: 20,
          limitExplicit: false,
          verbose: false,
        },
        snapshot: createCheckSnapshot([issue], {
          command: 'recorded command --must-not-be-used-for-query-building',
        }),
      }),
    );
    const normalized = normalizeBoxOutput(output);

    expectContainsAll(output, [
      `Invocation: ${invocationId}`,
      'Kind: standalone-invocation',
      'Result: failed',
      'Completed: 2026-07-17T00:00:01.000Z',
    ]);
    expect(normalized).toContain(
      `limina check --issues --invocation ${invocationId}`,
    );
    expect(normalized).not.toContain(
      'recorded command --must-not-be-used-for-query-building --',
    );
  });

  it('filters unified inventory by rule, file, scope, package, task, and checker', () => {
    const snapshot = createCheckSnapshot([
      createLiminaCheckIssue({
        checkerName: 'tsc',
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        filePath: '/repo/.limina/checkers/tsc/tsconfig.json',
        packageName: '@example/app',
        reason: 'build failed',
        rootDir: '/repo',
        task: 'checker:build',
        title: 'Checker build failed',
        tool: 'tsgo',
      }),
      createLiminaCheckIssue({
        code: 'LIMINA_PACKAGE_PUBLINT',
        filePath: '/repo/packages/lib/dist/index.js',
        packageName: '@example/lib',
        reason: 'publint failed',
        rootDir: '/repo',
        task: 'package:check',
        title: 'Publint package issue',
        tool: 'publint',
      }),
    ]);
    const plainOutput = formatPlainHumanInventory({
      filters: {
        checkerNames: ['tsc'],
        files: ['.limina/checkers/tsc/tsconfig.json'],
        packageNames: ['@example/app'],
        rules: ['LIMINA_CHECKER_BUILD_FAILED'],
        scopes: ['.limina/checkers'],
        tasks: ['checker:build'],
      },
      rootDir: '/repo',
      snapshot,
    });

    expectContainsAll(plainOutput, [
      'Limina check issue summary',
      'Filters:',
      'task: checker:build',
      'Matched: 1 / 2 issues',
      'Tasks: checker:build (1)',
      '1  LIMINA_CHECKER_BUILD_FAILED',
    ]);
    expect(plainOutput).not.toContain('@example/lib');
  });

  it('reports unmatched human filter values with help commands', () => {
    const snapshot = createCheckSnapshot([
      createLiminaCheckIssue({
        checkerName: 'tsc',
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        filePath: '/repo/.limina/checkers/tsc/tsconfig.json',
        packageName: '@example/app',
        reason: 'build failed',
        rootDir: '/repo',
        task: 'checker:build',
        title: 'Checker build failed',
      }),
    ]);
    const output = formatPlainHumanInventory({
      filters: {
        checkerNames: ['vue'],
        packageNames: ['@example/missing'],
        rules: ['LIMINA_GRAPH_CHECK_FAILED'],
        tasks: ['proof:check'],
      },
      rootDir: '/repo',
      snapshot,
    });
    const normalizedOutput = normalizeBoxOutput(output);

    expectContainsAll(output, [
      'Matched: 0 / 1 issues',
      'Filter diagnostics:',
      'task "proof:check" has no issues in the last snapshot.',
      'package "@example/missing" has no issues in the last snapshot.',
      'Supported rule "LIMINA_GRAPH_CHECK_FAILED" is absent from the last snapshot.',
      'checker "vue" has no issues in the last snapshot.',
    ]);
    expect(output).not.toContain('Showing 0');
    expectContainsAll(normalizedOutput, [
      '--task --help',
      '--package --help',
      '--rule --help',
      '--checker --help',
    ]);
  });
});
