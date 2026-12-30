import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import path from 'pathe';
import { describe, expect, it, vi } from 'vitest';
import {
  CHECK_ISSUE_SNAPSHOT_VERSION,
  type CheckIssueSnapshot,
  writeCheckIssueSnapshotOnly,
} from '../check-reporting/snapshot';
import {
  abortCheckAttempt,
  completeCheckAttempt,
  failCheckAttemptPersistence,
  getCheckAttemptPaths,
  publishCheckAttempt,
  type PublishedCheckAttempt,
} from '../check-reporting/snapshot/check-attempt-io';
import { queryLatestCheckAttempt } from '../check-reporting/snapshot/check-attempt-query';
import { cleanupAttemptRetention } from '../check-reporting/snapshot/check-attempt-retention';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';

vi.mock(
  '../check-reporting/snapshot/check-attempt-retention',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../check-reporting/snapshot/check-attempt-retention')
      >();
    return {
      ...actual,
      cleanupAttemptRetention: vi.fn(actual.cleanupAttemptRetention),
    };
  },
);

const execFileAsync = promisify(execFile);

async function withTemporaryRoot(
  run: (rootDirectory: string) => Promise<void>,
): Promise<void> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), 'limina-attempt-'));
  await writeFile(path.join(rootDirectory, 'package.json'), '{}\n');
  try {
    await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

function namespaceFor(rootDirectory: string) {
  return createLiminaArtifactNamespace({
    generation: 0,
    rootDir: rootDirectory,
  });
}

function startAttempt(
  namespace: LiminaArtifactNamespace,
  command = 'limina check',
) {
  return publishCheckAttempt({ command, namespace });
}

function completeAttempt(
  namespace: LiminaArtifactNamespace,
  attempt: PublishedCheckAttempt,
  snapshot: CheckIssueSnapshot,
) {
  return completeCheckAttempt({
    attempt,
    namespace,
    snapshot,
    sourceSnapshotPersisted: false,
    writeSnapshot: writeCheckIssueSnapshotOnly,
  });
}

function createSnapshot(label: string): CheckIssueSnapshot {
  return {
    command: `limina check ${label}`,
    createdAt: new Date().toISOString(),
    issues: [],
    status: 'completed',
    version: CHECK_ISSUE_SNAPSHOT_VERSION,
  };
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

describe('check attempt freshness', () => {
  it('publishes only metadata and reports a started attempt as running', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const attempt = await startAttempt(namespace);

      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'running',
      });
      const paths = getCheckAttemptPaths(rootDirectory);
      await expect(
        readFile(
          path.join(
            paths.attemptsDir,
            attempt.latest.attemptId,
            'last-run.json',
          ),
          'utf8',
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('fails closed for corrupt latest-attempt metadata and refuses a new sequence', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const paths = getCheckAttemptPaths(rootDirectory);
      await mkdir(paths.checkDir, { recursive: true });
      await writeFile(paths.latestAttempt, '{broken\n');

      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'latest-attempt-corrupt',
      });
      await expect(startAttempt(namespace)).rejects.toThrow(
        'cannot be allocated safely',
      );
    });
  });

  it('fails closed when latest-attempt is missing but completed metadata exists', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const attempt = await startAttempt(namespace);
      await completeAttempt(namespace, attempt, createSnapshot('completed'));
      await rm(getCheckAttemptPaths(rootDirectory).latestAttempt);

      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'latest-attempt-corrupt',
      });
    });
  });

  it('fails closed on a torn completed pair and a higher sequence repairs it', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const first = await startAttempt(namespace, 'limina check first');
      const firstSnapshot = createSnapshot('first');
      await completeAttempt(namespace, first, firstSnapshot);
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: firstSnapshot,
        state: 'completed',
      });

      const paths = getCheckAttemptPaths(rootDirectory);
      await writeFile(
        paths.lastRun,
        `${JSON.stringify(createSnapshot('torn'), null, 2)}\n`,
      );
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'completed-inconsistent',
      });

      const second = await startAttempt(namespace, 'limina check second');
      const secondSnapshot = createSnapshot('second');
      await completeAttempt(namespace, second, secondSnapshot);
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: secondSnapshot,
        state: 'completed',
      });
    });
  });

  it('names the supported schema when a coherent completed snapshot has an old version', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const attempt = await startAttempt(namespace);
      const snapshot = createSnapshot('version');
      await completeAttempt(namespace, attempt, snapshot);
      const paths = getCheckAttemptPaths(rootDirectory);
      const pointer = JSON.parse(
        await readFile(paths.latestCompleted, 'utf8'),
      ) as Record<string, unknown>;
      const bytes = JSON.stringify({
        ...snapshot,
        version: CHECK_ISSUE_SNAPSHOT_VERSION - 1,
      });
      await writeFile(paths.lastRun, bytes);
      await writeJson(paths.latestCompleted, {
        ...pointer,
        snapshotHash: createHash('sha256').update(bytes).digest('hex'),
      });
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        state: 'completed-inconsistent',
        snapshot: null,
        message: expect.stringContaining(
          `not a valid v${CHECK_ISSUE_SNAPSHOT_VERSION} snapshot`,
        ),
      });
      const next = await startAttempt(namespace, 'limina check fresh');
      expect(next.latest.sequence).toBeGreaterThan(attempt.latest.sequence);
      const current = createSnapshot('fresh');
      await completeAttempt(namespace, next, current);
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({ state: 'completed', snapshot: current });
    });
  });

  it('does not let a superseded completion replace the latest inventory', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const first = await startAttempt(namespace, 'limina check first');
      const second = await startAttempt(namespace, 'limina check second');
      const secondSnapshot = createSnapshot('second');
      await completeAttempt(namespace, second, secondSnapshot);
      const oldWriter = vi.fn(writeCheckIssueSnapshotOnly);
      const publication = await completeCheckAttempt({
        attempt: first,
        namespace,
        snapshot: createSnapshot('first'),
        sourceSnapshotPersisted: false,
        writeSnapshot: oldWriter,
      });

      expect(publication).toBe('superseded');
      expect(oldWriter).not.toHaveBeenCalled();
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: secondSnapshot,
        state: 'completed',
      });
      const statusText = await readFile(
        path.join(
          getCheckAttemptPaths(rootDirectory).attemptsDir,
          first.latest.attemptId,
          'status.json',
        ),
        'utf8',
      );
      const firstStatus = JSON.parse(statusText) as {
        inventoryPublished: boolean;
        status: string;
      };
      expect(firstStatus).toMatchObject({
        inventoryPublished: false,
        status: 'completed',
      });
    });
  });

  it('records persistence and infrastructure failures without exposing old issues', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const persistenceAttempt = await startAttempt(
        namespace,
        'limina check persistence',
      );
      await expect(
        completeCheckAttempt({
          attempt: persistenceAttempt,
          namespace,
          snapshot: createSnapshot('persistence'),
          sourceSnapshotPersisted: true,
          writeSnapshot: async () => {
            throw new Error('disk unavailable');
          },
        }),
      ).rejects.toThrow('disk unavailable');
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'persistence-failed',
      });

      const abortedAttempt = await startAttempt(
        namespace,
        'limina check aborted',
      );
      await abortCheckAttempt({
        attempt: abortedAttempt,
        error: new Error('scheduler failed'),
        namespace,
      });
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'aborted',
      });
    });
  });

  it('keeps cleanup failure secondary to a successfully published inventory', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const attempt = await startAttempt(namespace);
      const warn = vi.fn();
      vi.mocked(cleanupAttemptRetention).mockRejectedValueOnce(
        new Error('cleanup unavailable'),
      );

      await expect(
        completeCheckAttempt({
          attempt,
          namespace,
          snapshot: createSnapshot('cleanup-warning'),
          sourceSnapshotPersisted: false,
          warn,
          writeSnapshot: writeCheckIssueSnapshotOnly,
        }),
      ).resolves.toBe('published');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('cleanup unavailable'),
      );
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        state: 'completed',
      });
    });
  });

  it('retains pointers, newest, recent, live, and unknown attempts while collecting old terminal and dead attempts', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const paths = getCheckAttemptPaths(rootDirectory);
      const oldStartedAt = new Date(
        Date.now() - 31 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const recentStartedAt = new Date().toISOString();
      for (let sequence = 1; sequence <= 40; sequence += 1) {
        const attemptId = `attempt-${sequence}`;
        const attemptDirectory = path.join(paths.attemptsDir, attemptId);
        const startedAt = sequence === 2 ? recentStartedAt : oldStartedAt;
        const owner =
          sequence === 4
            ? { hostname: 'unknown-host', pid: 1 }
            : {
                hostname: hostname(),
                pid: sequence === 5 ? 2_147_483_647 : process.pid,
              };
        await writeJson(path.join(attemptDirectory, 'started.json'), {
          version: 1,
          attemptId,
          command: 'limina check',
          owner: {
            ...owner,
            startedAt,
            token: `token-${sequence}`,
          },
          sequence,
          startedAt,
        });
        if (![3, 4, 5].includes(sequence)) {
          await writeJson(path.join(attemptDirectory, 'status.json'), {
            version: 1,
            attemptId,
            finishedAt: oldStartedAt,
            inventoryPublished: false,
            sequence,
            status: 'aborted',
          });
        }
      }
      await writeJson(paths.latestAttempt, {
        version: 1,
        attemptId: 'attempt-40',
        sequence: 40,
        startedAt: oldStartedAt,
      });
      await writeJson(paths.latestCompleted, {
        version: 1,
        attemptId: 'attempt-1',
        sequence: 1,
        snapshotCreatedAt: oldStartedAt,
        snapshotHash: 'hash',
      });

      await cleanupAttemptRetention(namespace);

      for (const retained of [1, 2, 3, 4, 9, 40]) {
        await expect(
          readFile(
            path.join(paths.attemptsDir, `attempt-${retained}`, 'started.json'),
            'utf8',
          ),
        ).resolves.toContain(`attempt-${retained}`);
      }
      for (const removed of [5, 6, 7, 8]) {
        await expect(
          readFile(
            path.join(paths.attemptsDir, `attempt-${removed}`, 'started.json'),
            'utf8',
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });
  });

  it('preserves expired attempts with corrupt metadata and fails closed on corrupt hashed last-run.json', async () => {
    await withTemporaryRoot(async (rootDirectory) => {
      const namespace = namespaceFor(rootDirectory);
      const paths = getCheckAttemptPaths(rootDirectory);
      const oldStartedAt = new Date(
        Date.now() - 40 * 24 * 60 * 60 * 1000,
      ).toISOString();

      for (let sequence = 1; sequence <= 36; sequence += 1) {
        const attemptId = `attempt-${sequence}`;
        const attemptDirectory = path.join(paths.attemptsDir, attemptId);
        await mkdir(attemptDirectory, { recursive: true });
        if (sequence === 1) {
          await writeFile(
            path.join(attemptDirectory, 'started.json'),
            '{corrupt\n',
          );
          continue;
        }
        await writeJson(path.join(attemptDirectory, 'started.json'), {
          version: 1,
          attemptId,
          command: 'limina check',
          owner: {
            hostname: hostname(),
            pid: 2_147_483_647,
            startedAt: oldStartedAt,
            token: `token-${sequence}`,
          },
          sequence,
          startedAt: oldStartedAt,
        });
        if (sequence === 2) {
          await writeFile(
            path.join(attemptDirectory, 'status.json'),
            '{corrupt\n',
          );
        } else {
          await writeJson(path.join(attemptDirectory, 'status.json'), {
            version: 1,
            attemptId,
            finishedAt: oldStartedAt,
            inventoryPublished: true,
            sequence,
            status: 'completed',
          });
        }
      }

      await cleanupAttemptRetention(namespace);

      await expect(
        readFile(
          path.join(paths.attemptsDir, 'attempt-1', 'started.json'),
          'utf8',
        ),
      ).resolves.toBe('{corrupt\n');
      await expect(
        readFile(
          path.join(paths.attemptsDir, 'attempt-2', 'status.json'),
          'utf8',
        ),
      ).resolves.toBe('{corrupt\n');
      await expect(
        readFile(
          path.join(paths.attemptsDir, 'attempt-3', 'started.json'),
          'utf8',
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      const attempt = await startAttempt(namespace, 'limina check corrupt');
      await completeAttempt(namespace, attempt, createSnapshot('corrupt'));
      const pointer = JSON.parse(
        await readFile(paths.latestCompleted, 'utf8'),
      ) as Record<string, unknown>;
      const invalidJson = '{corrupt-snapshot';
      await writeFile(paths.lastRun, invalidJson);
      await writeJson(paths.latestCompleted, {
        ...pointer,
        snapshotHash: createHash('sha256').update(invalidJson).digest('hex'),
      });
      await expect(
        queryLatestCheckAttempt(rootDirectory),
      ).resolves.toMatchObject({
        snapshot: null,
        state: 'completed-inconsistent',
      });
    });
  });

  it.each(['human', 'json', 'ndjson'] as const)(
    'reports unavailable freshness explicitly in %s CLI output and exits one',
    async (format) => {
      await withTemporaryRoot(async (rootDirectory) => {
        const namespace = namespaceFor(rootDirectory);
        const attempt = await startAttempt(namespace);
        await abortCheckAttempt({
          attempt,
          error: new Error('scheduler failed'),
          namespace,
        });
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

        let failure: (Error & { code?: number; stdout?: string }) | undefined;
        try {
          await execFileAsync(
            process.execPath,
            [
              cliPath,
              '--config',
              path.join(rootDirectory, 'limina.config.mjs'),
              'check',
              '--issues',
              '--format',
              format,
            ],
            { cwd: rootDirectory, env: { ...process.env, CI: 'true' } },
          );
        } catch (error) {
          failure = error as Error & { code?: number; stdout?: string };
        }

        expect(failure?.code).toBe(1);
        const stdout = failure?.stdout ?? '';
        if (format === 'human') {
          expect(stdout).toContain('Issue inventory unavailable');
          expect(stdout).toContain('latest check attempt was aborted');
        } else {
          expect(JSON.parse(stdout)).toMatchObject({
            issueCount: 0,
            issues: [],
            status: 'aborted',
            ...(format === 'ndjson' && { type: 'inventory-status' }),
          });
        }
      });
    },
  );

  it.each([
    {
      expectedMessage: 'latest check attempt is still running',
      state: 'running',
    },
    {
      expectedMessage: 'latest check attempt was interrupted',
      state: 'interrupted',
    },
    {
      expectedMessage: 'latest check attempt could not persist',
      state: 'persistence-failed',
    },
    {
      expectedMessage: 'latest-attempt.json is corrupt',
      state: 'latest-attempt-corrupt',
    },
  ] as const)(
    'fails filter help closed for a $state latest attempt',
    async ({ expectedMessage, state }) => {
      await withTemporaryRoot(async (rootDirectory) => {
        const namespace = namespaceFor(rootDirectory);
        const paths = getCheckAttemptPaths(rootDirectory);
        if (state === 'latest-attempt-corrupt') {
          await mkdir(path.dirname(paths.latestAttempt), { recursive: true });
          await writeFile(paths.latestAttempt, '{broken\n');
        } else {
          const attempt = await startAttempt(namespace);
          if (state === 'interrupted') {
            await writeJson(
              path.join(
                paths.attemptsDir,
                attempt.latest.attemptId,
                'started.json',
              ),
              {
                ...attempt.started,
                owner: {
                  ...attempt.started.owner,
                  pid: 2_147_483_647,
                },
              },
            );
          } else if (state === 'persistence-failed') {
            await failCheckAttemptPersistence({
              attempt,
              error: new Error('disk unavailable'),
              namespace,
              sourceSnapshotPersisted: false,
            });
          }
        }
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
              '--task',
              '--help',
            ],
            { cwd: rootDirectory, env: { ...process.env, CI: 'true' } },
          ),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining(expectedMessage),
        });
      });
    },
  );
});
