import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeMigrationWritePlan,
  executePreparedMigrationPlan,
  MigrationTransactionError,
  type MigrationTransactionOptions,
  type MigrationWritePlanItem,
  prepareMigrationWritePlan,
} from '../migration/transaction';
import { toPortablePath } from './helpers/path';

interface PosixStats {
  gid: bigint | number;
  mode: bigint | number;
  uid: bigint | number;
}

interface BigIntIdentityStats extends PosixStats {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
}

const fixtureRoots = new Set<string>();

async function createFixture() {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-migration-transaction-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  fixtureRoots.add(rootDirectory);
  return rootDirectory;
}

async function writeText(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

async function createLink(
  kind: 'hard' | 'sym',
  sourcePath: string,
  linkPath: string,
  type?: 'dir' | 'file' | 'junction',
) {
  await mkdir(path.dirname(linkPath), { recursive: true });
  if (kind === 'hard') {
    await link(sourcePath, linkPath);
    return;
  }
  await symlink(sourcePath, linkPath, type);
}

function planItem(
  configPath: string,
  originalContent: string,
  nextContent: string,
  status: MigrationWritePlanItem['status'] = 'modified',
): MigrationWritePlanItem {
  return {
    configPath,
    nextContent,
    originalBytes: Buffer.from(originalContent),
    originalContent,
    status,
  };
}

function createPlanItem(configPath: string): MigrationWritePlanItem {
  return {
    operation: 'create',
    configPath,
    originalBytes: null,
    originalContent: null,
    nextContent: 'export default { regions: { scope: { exclude: [] } } };\n',
    status: 'modified',
  };
}

async function createTargetFixture({
  mode,
  nextContent = 'next\n',
  originalContent = 'original\n',
  relativePath = 'package/tsconfig.json',
}: {
  mode?: number;
  nextContent?: string;
  originalContent?: string;
  relativePath?: string;
} = {}) {
  const rootDirectory = await createFixture();
  const targetPath = path.join(rootDirectory, relativePath);
  await writeText(targetPath, originalContent);
  if (mode !== undefined) await chmod(targetPath, mode);
  return {
    plan: [planItem(targetPath, originalContent, nextContent)],
    rootDirectory,
    targetPath,
  };
}

async function createTwoTargetFixture() {
  const rootDirectory = await createFixture();
  const firstPath = path.join(rootDirectory, 'a/tsconfig.json');
  const secondPath = path.join(rootDirectory, 'b/tsconfig.json');
  await writeText(firstPath, 'first\n');
  await writeText(secondPath, 'second\n');
  return {
    firstPath,
    plan: [
      planItem(firstPath, 'first\n', 'first-next\n'),
      planItem(secondPath, 'second\n', 'second-next\n'),
    ],
    rootDirectory,
    secondPath,
  };
}

async function createHardlinkFixture({
  aliasRelative = 'consumer/tsconfig.json',
  targetRelative = 'source/tsconfig.json',
  ...options
}: {
  aliasRelative?: string;
  mode?: number;
  nextContent?: string;
  originalContent?: string;
  targetRelative?: string;
} = {}) {
  const fixture = await createTargetFixture({
    ...options,
    relativePath: targetRelative,
  });
  const aliasPath = path.join(fixture.rootDirectory, aliasRelative);
  await createLink('hard', fixture.targetPath, aliasPath);
  return { ...fixture, aliasPath };
}

async function createTwoHardlinkFixture() {
  const rootDirectory = await createFixture();
  const firstPath = path.join(rootDirectory, 'first/tsconfig.json');
  const firstAlias = path.join(rootDirectory, 'first-alias/tsconfig.json');
  const secondPath = path.join(rootDirectory, 'second/tsconfig.json');
  const secondAlias = path.join(rootDirectory, 'second-alias/tsconfig.json');
  await writeText(firstPath, 'first\n');
  await writeText(secondPath, 'second\n');
  await createLink('hard', firstPath, firstAlias);
  await createLink('hard', secondPath, secondAlias);
  return {
    firstAlias,
    firstPath,
    plan: [
      planItem(firstPath, 'first\n', 'first-next\n'),
      planItem(secondPath, 'second\n', 'second-next\n'),
    ],
    rootDirectory,
    secondAlias,
    secondPath,
  };
}

async function createConfigPlanFixture() {
  const rootDirectory = await createFixture();
  const configPath = path.join(rootDirectory, 'limina.config.mjs');
  const targetPath = path.join(rootDirectory, 'tsconfig.json');
  await writeText(targetPath, 'before');
  return {
    configPath,
    plan: [createPlanItem(configPath), planItem(targetPath, 'before', 'after')],
    rootDirectory,
    targetPath,
  };
}

async function collectTransactionDirectories(rootDirectory: string) {
  const output: string[] = [];
  async function visit(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryPath = path.join(directory, entry.name);
      if (entry.name.startsWith('.limina-migration-')) output.push(entryPath);
      await visit(entryPath);
    }
  }
  await visit(rootDirectory);
  return output.sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

const retryableError = (code: 'EACCES' | 'EBUSY' | 'EPERM'): Error =>
  Object.assign(new Error(code), { code });

const restorableMtimeMs = (value: { mtimeMs: bigint | number }): number =>
  Math.trunc(Number(value.mtimeMs));

const createTransactionDirectoryMock = () =>
  vi.fn((prefix: string) => mkdtemp(prefix));

async function captureTransactionError(operation: () => Promise<unknown>) {
  let failure: unknown;
  try {
    await operation();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(MigrationTransactionError);
  return failure as MigrationTransactionError;
}

async function expectFileContents(
  entries: readonly (readonly [filePath: string, expected: string])[],
) {
  for (const [filePath, expected] of entries) {
    expect(await readFile(filePath, 'utf8')).toBe(expected);
  }
}

async function expectNoTransactionDirectories(rootDirectory: string) {
  expect(await collectTransactionDirectories(rootDirectory)).toEqual([]);
}

async function expectRetainedRecoveryBackup(
  rootDirectory: string,
  excludedArtifact?: string,
) {
  const directories = await collectTransactionDirectories(rootDirectory);
  expect(directories).toHaveLength(1);
  const artifacts = await readdir(directories[0]!);
  expect(artifacts).toContain('0.backup');
  if (excludedArtifact !== undefined) {
    expect(artifacts).not.toContain(excludedArtifact);
  }
}

function expectPreservedPosixOwnership(
  actual: PosixStats,
  expected: PosixStats,
) {
  if (process.platform === 'win32') return;
  expect(actual.mode).toBe(expected.mode);
  expect(actual.uid).toBe(expected.uid);
  expect(actual.gid).toBe(expected.gid);
}

async function expectPreservedHardlinkRewrite(
  targetPath: string,
  aliasPath: string,
  before: BigIntIdentityStats,
  expectedContent: string,
  shouldCheckDevice = false,
) {
  const targetAfter = await stat(targetPath, { bigint: true });
  const aliasAfter = await stat(aliasPath, { bigint: true });
  await expectFileContents([
    [targetPath, expectedContent],
    [aliasPath, expectedContent],
  ]);
  expect(targetAfter.ino).toBe(before.ino);
  expect(aliasAfter.ino).toBe(before.ino);
  if (shouldCheckDevice) expect(targetAfter.dev).toBe(before.dev);
  expect(targetAfter.nlink).toBe(before.nlink);
  expectPreservedPosixOwnership(targetAfter, before);
}

async function expectRejectedBeforeTemporaryDirectory(
  rootDirectory: string,
  plan: readonly MigrationWritePlanItem[],
  errorPattern: RegExp,
) {
  const makeTransactionDirectory = createTransactionDirectoryMock();
  await expect(
    executeMigrationWritePlan(rootDirectory, plan, {
      makeTransactionDirectory,
    }),
  ).rejects.toThrow(errorPattern);
  expect(makeTransactionDirectory).not.toHaveBeenCalled();
}

function createSecondReplaceFailure(options?: {
  afterFirst?: (targetPath: string) => Promise<void> | void;
  afterThird?: (targetPath: string) => Promise<void> | void;
  onCall?: (count: number) => void;
  onThird?: (targetPath: string) => Promise<void>;
}): NonNullable<MigrationTransactionOptions['replace']> {
  let count = 0;
  return async (sourcePath, targetPath) => {
    count += 1;
    options?.onCall?.(count);
    if (count === 2) throw new Error('second replacement failed');
    if (count === 3 && options?.onThird !== undefined) {
      await options.onThird(targetPath);
      return;
    }
    await rename(sourcePath, targetPath);
    if (count === 1) {
      await options?.afterFirst?.(targetPath);
    } else if (count === 3) {
      await options?.afterThird?.(targetPath);
    }
  };
}

function createFailOnInodeWrite(
  targetInode: bigint,
  errorMessage: string,
  beforeThrow?: () => Promise<void>,
): NonNullable<MigrationTransactionOptions['writeAt']> {
  let isFailed = false;
  return async ({ bytes, handle, length, offset, position }) => {
    const opened = await handle.stat({ bigint: true });
    if (!isFailed && opened.ino === targetInode) {
      isFailed = true;
      await beforeThrow?.();
      throw new Error(errorMessage);
    }
    return handle.write(bytes, offset, length, position);
  };
}

function createFailingRemovePath(suffixes: readonly string[]) {
  return vi.fn(async (filePath: string) => {
    if (suffixes.some((suffix) => filePath.endsWith(suffix))) {
      throw new Error(`cannot remove ${filePath}`);
    }
    await rm(filePath, { force: true });
  });
}

afterEach(async () => {
  for (const rootDirectory of fixtureRoots) {
    await rm(rootDirectory, { force: true, recursive: true });
  }
  fixtureRoots.clear();
});

describe('migration transaction', () => {
  it('does no physical work when every item is skipped', async () => {
    const spies = {
      makeTransactionDirectory: createTransactionDirectoryMock(),
      openFile: vi.fn(open),
      replace: vi.fn(rename),
    };
    const result = await executeMigrationWritePlan(
      '/workspace-that-does-not-need-to-exist',
      [
        planItem('/ordinary/tsconfig.json', '{}\n', '{}\n', 'skipped'),
        planItem('/symlink/tsconfig.json', '{}\n', '{}\n', 'skipped'),
        planItem('/hardlink/tsconfig.json', '{}\n', '{}\n', 'skipped'),
      ],
      spies,
    );

    expect(result.modifiedFiles).toEqual([]);
    expect(result.skippedFiles).toHaveLength(3);
    expect(result.cleanupWarnings).toEqual([]);
    expect(spies.makeTransactionDirectory).not.toHaveBeenCalled();
    expect(spies.openFile).not.toHaveBeenCalled();
    expect(spies.replace).not.toHaveBeenCalled();
  });

  it('leaves ordinary, symlink, and hardlink skipped targets untouched', async () => {
    const rootDirectory = await createFixture();
    const ordinaryPath = path.join(rootDirectory, 'ordinary/tsconfig.json');
    const symlinkPath = path.join(rootDirectory, 'symlink/tsconfig.json');
    const hardlinkPath = path.join(rootDirectory, 'hardlink/tsconfig.json');
    await writeText(ordinaryPath, 'original\n');
    await createLink('sym', ordinaryPath, symlinkPath);
    await createLink('hard', ordinaryPath, hardlinkPath);
    const targetPaths = [ordinaryPath, symlinkPath, hardlinkPath];
    const readSummaries = async () =>
      (
        await Promise.all(
          targetPaths.map((filePath) => lstat(filePath, { bigint: true })),
        )
      ).map(({ ino, mode, mtimeNs, nlink }) => ({ ino, mode, mtimeNs, nlink }));
    const beforeStats = await readSummaries();
    const spies = {
      makeTransactionDirectory: createTransactionDirectoryMock(),
      openFile: vi.fn(open),
      replace: vi.fn(rename),
    };

    const result = await executeMigrationWritePlan(
      rootDirectory,
      targetPaths.map((filePath) =>
        planItem(filePath, 'original\n', 'original\n', 'skipped'),
      ),
      spies,
    );

    expect(result.modifiedFiles).toEqual([]);
    expect(result.skippedFiles).toEqual(targetPaths);
    expect(await readSummaries()).toEqual(beforeStats);
    expect(spies.makeTransactionDirectory).not.toHaveBeenCalled();
    expect(spies.openFile).not.toHaveBeenCalled();
    expect(spies.replace).not.toHaveBeenCalled();
  });

  it('preserves mode and gives successful content a new transaction result', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture({
      mode: 0o640,
      nextContent: '{"new":true}\n',
      originalContent: '{"old":true}\n',
    });
    const originalStat = await stat(targetPath);

    const result = await executeMigrationWritePlan(rootDirectory, plan);
    const targetStat = await stat(targetPath);

    expect(await readFile(targetPath, 'utf8')).toBe('{"new":true}\n');
    if (process.platform !== 'win32') {
      expect(targetStat.mode & 0o7777).toBe(0o640);
      expect(targetStat.uid).toBe(originalStat.uid);
      expect(targetStat.gid).toBe(originalStat.gid);
    }
    expect(result.modifiedFiles).toEqual([targetPath]);
    await expectNoTransactionDirectories(rootDirectory);
  });

  it.each<{
    errorPattern: RegExp;
    label: string;
    setup: (fixture: { firstPath: string }) => Promise<{
      after?: () => Promise<void> | void;
      options: MigrationTransactionOptions;
    }>;
  }>([
    {
      errorPattern: /late preparation failure/u,
      label: 'cleans every parent after a late preparation failure',
      setup: async () => ({
        options: {
          afterPrepareItem: async (_item, index) => {
            if (index === 1) throw new Error('late preparation failure');
          },
        },
      }),
    },
    {
      errorPattern: /second replacement failed/u,
      label:
        'rolls back earlier replacements and restores the restorable mtime',
      setup: async ({ firstPath }) => {
        const originalTime = new Date('2025-01-02T03:04:05.000Z');
        await utimes(firstPath, originalTime, originalTime);
        const originalMtime = restorableMtimeMs(await stat(firstPath));
        return {
          after: async () => {
            expect(restorableMtimeMs(await stat(firstPath))).toBe(
              originalMtime,
            );
          },
          options: {
            replace: createSecondReplaceFailure(),
            retryDelaysMs: [],
          },
        };
      },
    },
    {
      errorPattern: /second replacement failed/u,
      label: 'retries transient post-rollback verification access errors',
      setup: async ({ firstPath }) => {
        let isRollbackInstalled = false;
        let transientReadCount = 0;
        return {
          after: () => {
            expect(transientReadCount).toBe(2);
          },
          options: {
            readFileBytes: async (filePath) => {
              if (
                isRollbackInstalled &&
                filePath === firstPath &&
                transientReadCount < 2
              ) {
                transientReadCount += 1;
                throw retryableError('EBUSY');
              }
              return readFile(filePath);
            },
            replace: createSecondReplaceFailure({
              afterThird: () => {
                isRollbackInstalled = true;
              },
            }),
            retryDelaysMs: [0, 0],
          },
        };
      },
    },
  ])('$label', async ({ errorPattern, setup }) => {
    const { firstPath, plan, rootDirectory, secondPath } =
      await createTwoTargetFixture();
    const { after, options } = await setup({ firstPath });

    await expect(
      executeMigrationWritePlan(rootDirectory, plan, options),
    ).rejects.toThrow(errorPattern);

    await after?.();
    await expectFileContents([
      [firstPath, 'first\n'],
      [secondPath, 'second\n'],
    ]);
    await expectNoTransactionDirectories(rootDirectory);
  });

  it('cleans all artifacts when the first replacement fails', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture();

    await expect(
      executeMigrationWritePlan(rootDirectory, plan, {
        replace: async () => {
          throw new Error('replacement failed');
        },
        retryDelaysMs: [],
      }),
    ).rejects.toThrow(/replacement failed/u);

    expect(await readFile(targetPath, 'utf8')).toBe('original\n');
    await expectNoTransactionDirectories(rootDirectory);
  });

  it.each<{
    backupCheck?: 'exclude-1' | 'retain';
    expectedFirst: string;
    expectedSecond?: string;
    label: string;
    messagePattern: RegExp;
    setup: (fixture: { rootDirectory: string }) => {
      after?: () => Promise<void> | void;
      options: MigrationTransactionOptions;
    };
  }>([
    {
      backupCheck: 'exclude-1',
      expectedFirst: 'external\n',
      expectedSecond: 'second\n',
      label:
        'preserves external in-place content and only its recovery artifacts',
      messagePattern: /recovery backup retained/u,
      setup: () => ({
        options: {
          replace: createSecondReplaceFailure({
            afterFirst: (targetPath) => writeFile(targetPath, 'external\n'),
          }),
          retryDelaysMs: [],
        },
      }),
    },
    {
      backupCheck: 'retain',
      expectedFirst: 'external during rollback retry\n',
      label:
        'revalidates rollback after EBUSY and refuses external in-place content',
      messagePattern: /changed|recovery backup retained/u,
      setup: () => {
        let replacementCount = 0;
        return {
          after: () => {
            expect(replacementCount).toBe(3);
          },
          options: {
            replace: createSecondReplaceFailure({
              onCall: (count) => {
                replacementCount = count;
              },
              onThird: async (targetPath) => {
                await writeFile(targetPath, 'external during rollback retry\n');
                throw retryableError('EBUSY');
              },
            }),
            retryDelaysMs: [0],
          },
        };
      },
    },
    {
      expectedFirst: 'first-next\n',
      label: 'refuses rollback when the immutable backup mtime drifts',
      messagePattern: /mtime changed|recovery backup retained/u,
      setup: ({ rootDirectory }) => {
        let firstBackupPath = '';
        return {
          after: async () => {
            expect(await readFile(firstBackupPath, 'utf8')).toBe('first\n');
          },
          options: {
            afterPrepareItem: async (_item, index) => {
              if (index !== 0) return;
              const [directory] =
                await collectTransactionDirectories(rootDirectory);
              firstBackupPath = path.join(directory!, '0.backup');
              const driftTime = new Date('2030-01-02T03:04:05.000Z');
              await utimes(firstBackupPath, driftTime, driftTime);
            },
            replace: createSecondReplaceFailure(),
            retryDelaysMs: [],
          },
        };
      },
    },
    {
      expectedFirst: 'first-next\n',
      label: 'refuses rollback when the prepared rollback temp mtime drifts',
      messagePattern: /mtime changed|recovery backup retained/u,
      setup: () => {
        let replacementCount = 0;
        let isRollbackTemporaryDrifted = false;
        return {
          after: () => {
            expect(isRollbackTemporaryDrifted).toBe(true);
            expect(replacementCount).toBe(2);
          },
          options: {
            readFileBytes: async (filePath) => {
              const bytes = await readFile(filePath);
              if (
                !isRollbackTemporaryDrifted &&
                filePath.endsWith('.rollback')
              ) {
                isRollbackTemporaryDrifted = true;
                const driftTime = new Date('2031-01-02T03:04:05.000Z');
                await utimes(filePath, driftTime, driftTime);
              }
              return bytes;
            },
            replace: createSecondReplaceFailure({
              onCall: (count) => {
                replacementCount = count;
              },
            }),
            retryDelaysMs: [],
          },
        };
      },
    },
    {
      backupCheck: 'retain',
      expectedFirst: 'post-verify external\n',
      label: 'keeps an immutable backup when rollback post-verification fails',
      messagePattern: /recovery backup retained/u,
      setup: () => ({
        options: {
          replace: createSecondReplaceFailure({
            afterThird: (targetPath) =>
              writeFile(targetPath, 'post-verify external\n'),
          }),
          retryDelaysMs: [],
        },
      }),
    },
  ])(
    '$label',
    async ({
      backupCheck,
      expectedFirst,
      expectedSecond,
      messagePattern,
      setup,
    }) => {
      const { firstPath, plan, rootDirectory, secondPath } =
        await createTwoTargetFixture();
      const { after, options } = setup({ rootDirectory });

      const failure = await captureTransactionError(() =>
        executeMigrationWritePlan(rootDirectory, plan, options),
      );

      expect(String(failure)).toMatch(messagePattern);
      expect(await readFile(firstPath, 'utf8')).toBe(expectedFirst);
      if (expectedSecond !== undefined) {
        expect(await readFile(secondPath, 'utf8')).toBe(expectedSecond);
      }
      await after?.();
      if (backupCheck !== undefined) {
        await expectRetainedRecoveryBackup(
          rootDirectory,
          backupCheck === 'exclude-1' ? '1.backup' : undefined,
        );
      }
    },
  );

  it('revalidates after a retryable commit error and preserves drifted content', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture();
    let replaceCount = 0;

    await expect(
      executeMigrationWritePlan(rootDirectory, plan, {
        replace: async () => {
          replaceCount += 1;
          if (replaceCount !== 1) return;
          await writeFile(targetPath, 'external\n');
          throw retryableError('EBUSY');
        },
        retryDelaysMs: [0, 0],
      }),
    ).rejects.toThrow(/changed/u);

    expect(replaceCount).toBe(1);
    expect(await readFile(targetPath, 'utf8')).toBe('external\n');
  });

  it.each<{ code: unknown; label: string }>([
    { label: 'string', code: 'EBUSY' },
    { label: 'coercible object', code: { toString: (): string => 'EBUSY' } },
  ])(
    'shares validation and rename retries within one commit invocation ($label validation code)',
    async ({ code }) => {
      const { plan, rootDirectory, targetPath } = await createTargetFixture();
      let replaceCount = 0;
      let writableOpenCount = 0;

      await executeMigrationWritePlan(rootDirectory, plan, {
        openFile: async (filePath, flags, mode) => {
          if (filePath === targetPath && flags === 'r+') {
            writableOpenCount += 1;
            if (writableOpenCount === 3) {
              throw Object.assign(new Error('EBUSY'), { code });
            }
          }
          return open(filePath, flags, mode);
        },
        replace: async (sourcePath, replacementPath) => {
          replaceCount += 1;
          if (replaceCount === 1) throw retryableError('EBUSY');
          await rename(sourcePath, replacementPath);
        },
        retryDelaysMs: [0, 0],
      });

      expect(replaceCount).toBe(2);
      expect(await readFile(targetPath, 'utf8')).toBe('next\n');
    },
  );

  it('rejects modified symlink targets and classifies hardlinks before temp creation', async () => {
    const rootDirectory = await createFixture();
    const realPath = path.join(rootDirectory, 'real/tsconfig.json');
    const symlinkPath = path.join(rootDirectory, 'linked/tsconfig.json');
    const hardlinkPath = path.join(rootDirectory, 'hard/tsconfig.json');
    await writeText(realPath, 'original\n');
    await createLink('sym', realPath, symlinkPath);
    await createLink('hard', realPath, hardlinkPath);
    const makeTransactionDirectory = createTransactionDirectoryMock();

    await expect(
      executeMigrationWritePlan(
        rootDirectory,
        [planItem(symlinkPath, 'original\n', 'next\n')],
        { makeTransactionDirectory },
      ),
    ).rejects.toThrow(/symbolic link|regular config/u);
    const prepared = await prepareMigrationWritePlan(
      rootDirectory,
      [planItem(hardlinkPath, 'original\n', 'next\n')],
      { makeTransactionDirectory },
    );
    expect(prepared.atomicSnapshots).toEqual([]);
    expect(prepared.hardlinkSnapshots).toHaveLength(1);
    expect(prepared.hardlinkSnapshots[0]?.writeStrategy).toBe('in-place');
    expect(makeTransactionDirectory).not.toHaveBeenCalled();
  });

  it('requires an explicit policy for a modified hardlink before temp creation', async () => {
    const { plan, rootDirectory } = await createHardlinkFixture({
      targetRelative: 'package/tsconfig.json',
    });
    await expectRejectedBeforeTemporaryDirectory(
      rootDirectory,
      plan,
      /explicit skip or rewrite policy/u,
    );
  });

  it('skips hardlinks while atomically migrating ordinary targets', async () => {
    const rootDirectory = await createFixture();
    const ordinaryPath = path.join(rootDirectory, 'ordinary/tsconfig.json');
    const hardlinkPath = path.join(rootDirectory, 'hard/tsconfig.json');
    const aliasPath = path.join(rootDirectory, 'alias/tsconfig.json');
    await writeText(ordinaryPath, 'ordinary\n');
    await writeText(hardlinkPath, 'hardlink\n');
    await createLink('hard', hardlinkPath, aliasPath);
    const ordinaryBefore = await stat(ordinaryPath, { bigint: true });

    const result = await executeMigrationWritePlan(
      rootDirectory,
      [
        planItem(hardlinkPath, 'hardlink\n', 'hardlink-next\n'),
        planItem(ordinaryPath, 'ordinary\n', 'ordinary-next\n'),
      ],
      { hardlinkPolicy: 'skip' },
    );

    expect(await readFile(ordinaryPath, 'utf8')).toBe('ordinary-next\n');
    expect((await stat(ordinaryPath, { bigint: true })).ino).not.toBe(
      ordinaryBefore.ino,
    );
    await expectFileContents([
      [hardlinkPath, 'hardlink\n'],
      [aliasPath, 'hardlink\n'],
    ]);
    expect(result.modifiedFiles).toEqual([ordinaryPath]);
    expect(result.hardlinkSkippedFiles).toEqual([hardlinkPath]);
    expect(result.hardlinkRewrittenFiles).toEqual([]);
    expect(result.skippedFiles).toEqual([]);
  });

  it('rewrites a hardlink in place while preserving identity and metadata', async () => {
    const { aliasPath, plan, rootDirectory, targetPath } =
      await createHardlinkFixture({
        mode: 0o640,
        originalContent: 'original-content\n',
      });
    const before = await stat(targetPath, { bigint: true });

    const result = await executeMigrationWritePlan(rootDirectory, plan, {
      hardlinkPolicy: 'rewrite',
    });

    await expectPreservedHardlinkRewrite(
      targetPath,
      aliasPath,
      before,
      'next\n',
      true,
    );
    expect(result.modifiedFiles).toEqual([targetPath]);
    expect(result.hardlinkRewrittenFiles).toEqual([targetPath]);
    expect(result.hardlinkSkippedFiles).toEqual([]);
    await expectNoTransactionDirectories(rootDirectory);
  });

  it.runIf(process.platform !== 'win32')(
    'does not copy live ownership onto private in-place artifacts',
    async () => {
      const { aliasPath, plan, rootDirectory, targetPath } =
        await createHardlinkFixture({
          mode: 0o640,
          nextContent: 'next-content\n',
          originalContent: 'original-content\n',
        });
      const before = await stat(targetPath, { bigint: true });
      const artifactChownCalls: string[] = [];

      await executeMigrationWritePlan(rootDirectory, plan, {
        hardlinkPolicy: 'rewrite',
        openFile: async (filePath, flags, mode) => {
          const handle = await open(filePath, flags, mode);
          if (flags === 'wx') {
            vi.spyOn(handle, 'chown').mockImplementation(async () => {
              artifactChownCalls.push(filePath);
              throw retryableError('EPERM');
            });
          }
          return handle;
        },
      });

      expect(artifactChownCalls).toEqual([]);
      await expectPreservedHardlinkRewrite(
        targetPath,
        aliasPath,
        before,
        'next-content\n',
      );
    },
  );

  it('commits atomic targets before in-place hardlinks regardless of plan order', async () => {
    const { plan, rootDirectory } = await createHardlinkFixture({
      aliasRelative: 'alias/tsconfig.json',
      nextContent: 'hard-next\n',
      originalContent: 'hard\n',
      targetRelative: 'hard/tsconfig.json',
    });
    const atomicPath = path.join(rootDirectory, 'atomic/tsconfig.json');
    await writeText(atomicPath, 'atomic\n');
    const events: string[] = [];

    await executeMigrationWritePlan(
      rootDirectory,
      [plan[0]!, planItem(atomicPath, 'atomic\n', 'atomic-next\n')],
      {
        hardlinkPolicy: 'rewrite',
        replace: async (sourcePath, targetPath) => {
          events.push('atomic');
          await rename(sourcePath, targetPath);
        },
        writeAt: async ({ bytes, handle, length, offset, position }) => {
          events.push('in-place');
          return handle.write(bytes, offset, length, position);
        },
      },
    );

    expect(events).toEqual(['atomic', 'in-place']);
  });

  it.each<{
    checkCleanDirectories?: boolean;
    errorPattern: RegExp;
    expectedAliasContent?: string;
    expectedTargetContent: string;
    hasInitialHardlink: boolean;
    label: string;
    mutate: (paths: {
      aliasPath: string;
      rootDirectory: string;
      targetPath: string;
    }) => Promise<void>;
    options?: MigrationTransactionOptions;
  }>([
    {
      checkCleanDirectories: true,
      errorPattern: /content hash|byte length|changed/u,
      expectedTargetContent: 'external\n',
      hasInitialHardlink: true,
      label: 'content changes after hardlink preflight',
      mutate: ({ targetPath }) => writeFile(targetPath, 'external\n'),
      options: { hardlinkPolicy: 'rewrite' },
    },
    {
      errorPattern: /link count changed/u,
      expectedTargetContent: 'original\n',
      hasInitialHardlink: false,
      label: 'nlink changes after ordinary-target preflight',
      mutate: ({ aliasPath, targetPath }) =>
        createLink('hard', targetPath, aliasPath),
    },
    {
      errorPattern: /inode changed|link count changed/u,
      expectedAliasContent: 'original\n',
      expectedTargetContent: 'original\n',
      hasInitialHardlink: true,
      label: 'inode changes after hardlink preflight',
      mutate: async ({ rootDirectory, targetPath }) => {
        const replacementPath = path.join(rootDirectory, 'replacement.json');
        await writeText(replacementPath, 'original\n');
        await rename(replacementPath, targetPath);
      },
      options: { hardlinkPolicy: 'rewrite' },
    },
  ])(
    'fails closed when $label',
    async ({
      checkCleanDirectories,
      errorPattern,
      expectedAliasContent,
      expectedTargetContent,
      hasInitialHardlink,
      mutate,
      options,
    }) => {
      const rootDirectory = await createFixture();
      const targetPath = path.join(rootDirectory, 'source/tsconfig.json');
      const aliasPath = path.join(rootDirectory, 'consumer/tsconfig.json');
      await writeText(targetPath, 'original\n');
      if (hasInitialHardlink) await createLink('hard', targetPath, aliasPath);
      const prepared = await prepareMigrationWritePlan(rootDirectory, [
        planItem(targetPath, 'original\n', 'next\n'),
      ]);
      await mutate({ aliasPath, rootDirectory, targetPath });

      await expect(
        executePreparedMigrationPlan(prepared, options),
      ).rejects.toThrow(errorPattern);
      expect(await readFile(targetPath, 'utf8')).toBe(expectedTargetContent);
      if (expectedAliasContent !== undefined) {
        expect(await readFile(aliasPath, 'utf8')).toBe(expectedAliasContent);
      }
      if (checkCleanDirectories) {
        await expectNoTransactionDirectories(rootDirectory);
      }
    },
  );

  it.each<{
    checkInode?: boolean;
    expectedCalls?: number;
    expectedContent: string;
    label: string;
    messagePattern: RegExp;
    nextContent: string;
    originalContent: string;
    setupWriteAt: (
      aliasPath: string,
    ) => NonNullable<MigrationTransactionOptions['writeAt']>;
  }>([
    {
      expectedContent: 'drift00\n',
      label:
        'preserves post-write verification drift without restoring original content',
      messagePattern:
        /content hash|current target preserved|recovery backup retained/u,
      nextContent: 'next000\n',
      originalContent: 'original\n',
      setupWriteAt:
        (aliasPath) =>
        async ({ bytes, handle, length, offset, position }) => {
          const result = await handle.write(bytes, offset, length, position);
          await writeFile(aliasPath, 'drift00\n');
          return result;
        },
    },
    {
      checkInode: true,
      expectedCalls: 1,
      expectedContent: 'neiginal-content\n',
      label:
        'preserves partial hardlink content and backup after a write failure',
      messagePattern: /recovery backup retained/u,
      nextContent: 'next-content\n',
      originalContent: 'original-content\n',
      setupWriteAt:
        () =>
        async ({ bytes, handle, length, offset, position }) => {
          await handle.write(bytes, offset, Math.min(length, 2), position);
          throw new Error('partial in-place write failed');
        },
    },
    {
      expectedContent: 'external-content\n',
      label: 'preserves external drift on the current hardlink item',
      messagePattern: /recovery backup retained/u,
      nextContent: 'next-content\n',
      originalContent: 'original-content\n',
      setupWriteAt: (aliasPath) => {
        let isFirstWrite = true;
        return async ({ bytes, handle, length, offset, position }) => {
          if (isFirstWrite) {
            isFirstWrite = false;
            await handle.write(bytes, offset, Math.min(length, 2), position);
            await writeFile(aliasPath, 'external-content\n');
            throw new Error('write failed after external drift');
          }
          return handle.write(bytes, offset, length, position);
        };
      },
    },
  ])(
    '$label',
    async ({
      checkInode,
      expectedCalls,
      expectedContent,
      messagePattern,
      nextContent,
      originalContent,
      setupWriteAt,
    }) => {
      const { aliasPath, plan, rootDirectory, targetPath } =
        await createHardlinkFixture({ nextContent, originalContent });
      const before = await stat(targetPath, { bigint: true });
      const writeAt = vi.fn(setupWriteAt(aliasPath));

      const failure = await captureTransactionError(() =>
        executeMigrationWritePlan(rootDirectory, plan, {
          hardlinkPolicy: 'rewrite',
          writeAt,
        }),
      );

      expect(String(failure)).toMatch(messagePattern);
      if (expectedCalls !== undefined) {
        expect(writeAt).toHaveBeenCalledTimes(expectedCalls);
      }
      await expectFileContents([
        [targetPath, expectedContent],
        [aliasPath, expectedContent],
      ]);
      if (checkInode) {
        expect((await stat(targetPath, { bigint: true })).ino).toBe(before.ino);
      }
      await expectRetainedRecoveryBackup(rootDirectory);
    },
  );

  it('rejects duplicate logical hardlink targets during preflight', async () => {
    const { aliasPath, rootDirectory, targetPath } =
      await createHardlinkFixture();

    await expect(
      prepareMigrationWritePlan(rootDirectory, [
        planItem(targetPath, 'original\n', 'source-next\n'),
        planItem(aliasPath, 'original\n', 'alias-next\n'),
      ]),
    ).rejects.toThrow(/multiple logical paths/u);
  });

  it('restores an earlier hardlink when a later in-place commit fails', async () => {
    const {
      firstAlias,
      firstPath,
      plan,
      rootDirectory,
      secondAlias,
      secondPath,
    } = await createTwoHardlinkFixture();
    await chmod(firstPath, 0o640);
    const originalTime = new Date('2025-02-03T04:05:06.000Z');
    await utimes(firstPath, originalTime, originalTime);
    const firstIdentity = await stat(firstPath, { bigint: true });
    const secondIdentity = await stat(secondPath, { bigint: true });

    await expect(
      executeMigrationWritePlan(rootDirectory, plan, {
        hardlinkPolicy: 'rewrite',
        writeAt: createFailOnInodeWrite(
          secondIdentity.ino,
          'second in-place commit failed',
        ),
      }),
    ).rejects.toThrow(/second in-place commit failed/u);

    for (const filePath of [firstPath, firstAlias]) {
      expect(await readFile(filePath, 'utf8')).toBe('first\n');
      const restored = await stat(filePath, { bigint: true });
      expect(restored.ino).toBe(firstIdentity.ino);
      expect(restored.nlink).toBe(firstIdentity.nlink);
      expect(restorableMtimeMs(restored)).toBe(
        restorableMtimeMs(firstIdentity),
      );
      expectPreservedPosixOwnership(restored, firstIdentity);
    }
    for (const filePath of [secondPath, secondAlias]) {
      expect(await readFile(filePath, 'utf8')).toBe('second\n');
      expect((await stat(filePath, { bigint: true })).ino).toBe(
        secondIdentity.ino,
      );
    }
    await expectNoTransactionDirectories(rootDirectory);
  });

  it('preserves external hardlink drift and retains its recovery backup', async () => {
    const { firstAlias, firstPath, plan, rootDirectory, secondPath } =
      await createTwoHardlinkFixture();
    const secondIdentity = await stat(secondPath, { bigint: true });

    const failure = await captureTransactionError(() =>
      executeMigrationWritePlan(rootDirectory, plan, {
        hardlinkPolicy: 'rewrite',
        writeAt: createFailOnInodeWrite(
          secondIdentity.ino,
          'later hardlink failed',
          () => writeFile(firstPath, 'external\n'),
        ),
      }),
    );

    expect(String(failure)).toMatch(/recovery backup retained/u);
    await expectFileContents([
      [firstPath, 'external\n'],
      [firstAlias, 'external\n'],
    ]);
    await expectRetainedRecoveryBackup(rootDirectory);
  });

  it('does not write recovery content when a failed hardlink remains original', async () => {
    const { aliasPath, plan, rootDirectory, targetPath } =
      await createHardlinkFixture({
        nextContent: 'next-content\n',
        originalContent: 'original-content\n',
      });
    const writeAt = vi.fn(async () => {
      throw new Error('in-place write failed before mutation');
    });

    await expect(
      executeMigrationWritePlan(rootDirectory, plan, {
        hardlinkPolicy: 'rewrite',
        writeAt,
      }),
    ).rejects.toThrow(/in-place write failed before mutation/u);

    expect(writeAt).toHaveBeenCalledTimes(1);
    await expectFileContents([
      [targetPath, 'original-content\n'],
      [aliasPath, 'original-content\n'],
    ]);
    await expectNoTransactionDirectories(rootDirectory);
  });

  it('rejects a directory symlink that points outside the workspace', async () => {
    const rootDirectory = await createFixture();
    const externalRoot = await createFixture();
    const externalPath = path.join(externalRoot, 'tsconfig.json');
    const linkedDirectory = path.join(rootDirectory, 'linked');
    await writeText(externalPath, 'original\n');
    await createLink('sym', externalRoot, linkedDirectory, 'dir');
    const targetPath = path.join(linkedDirectory, 'tsconfig.json');

    await expectRejectedBeforeTemporaryDirectory(
      rootDirectory,
      [planItem(targetPath, 'original\n', 'next\n')],
      /symbolic link|junction/u,
    );
    expect(await readFile(externalPath, 'utf8')).toBe('original\n');
  });

  it.runIf(process.platform !== 'win32')(
    'does not bypass a read-only target with rename replacement',
    async () => {
      const { plan, rootDirectory, targetPath } = await createTargetFixture({
        mode: 0o400,
      });
      await expectRejectedBeforeTemporaryDirectory(
        rootDirectory,
        plan,
        /writing|EACCES|EPERM/u,
      );
      await chmod(targetPath, 0o600);
    },
  );

  it('aggregates post-commit cleanup failures and continues cleanup', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture();
    const removePath = createFailingRemovePath(['.backup', '.rollback']);

    const result = await executeMigrationWritePlan(rootDirectory, plan, {
      removePath,
    });

    expect(result.cleanupWarnings.length).toBeGreaterThanOrEqual(2);
    expect(removePath.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(await readFile(targetPath, 'utf8')).toBe('next\n');
  });

  it('aggregates cleanup failures after a pre-commit replacement failure', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture();
    const removePath = createFailingRemovePath(['.next', '.backup']);

    const failure = await captureTransactionError(() =>
      executeMigrationWritePlan(rootDirectory, plan, {
        removePath,
        replace: async () => {
          throw new Error('replacement failed');
        },
        retryDelaysMs: [],
      }),
    );

    expect(failure.cleanupFailures).toHaveLength(3);
    expect(removePath).toHaveBeenCalledTimes(3);
    expect(await readFile(targetPath, 'utf8')).toBe('original\n');
  });

  it('records a stable physical identity for regular files', async () => {
    const { plan, rootDirectory, targetPath } = await createTargetFixture();
    const before = await lstat(targetPath, { bigint: true });

    await executeMigrationWritePlan(rootDirectory, plan);

    const after = await lstat(targetPath, { bigint: true });
    expect(after.ino).not.toBe(before.ino);
    expect(after.nlink).toBe(1n);
  });

  it('allows one case alias but rejects duplicate aliases on insensitive filesystems', async () => {
    const rootDirectory = await createFixture();
    const targetPath = toPortablePath(
      path.join(rootDirectory, 'Package/tsconfig.json'),
    );
    const aliasPath = toPortablePath(
      path.join(rootDirectory, 'package/tsconfig.json'),
    );
    await writeText(targetPath, 'original\n');

    let aliasCanonicalPath: string;
    try {
      aliasCanonicalPath = await realpath(aliasPath);
    } catch {
      return;
    }

    if ((await realpath(targetPath)) !== aliasCanonicalPath) return;

    await executeMigrationWritePlan(rootDirectory, [
      planItem(aliasPath, 'original\n', 'next\n'),
    ]);
    expect(await readFile(targetPath, 'utf8')).toBe('next\n');

    await expect(
      executeMigrationWritePlan(rootDirectory, [
        planItem(targetPath, 'next\n', 'next-again\n'),
        planItem(aliasPath, 'next\n', 'alias-next\n'),
      ]),
    ).rejects.toThrow(
      /multiple logical paths[\s\S]*package\/tsconfig\.json[\s\S]*Package\/tsconfig\.json/u,
    );
  });

  it('prepares concurrent multi-item targets once per parent directory in deterministic order', async () => {
    const rootDirectory = await createFixture();
    const plan: MigrationWritePlanItem[] = [];
    for (let group = 0; group < 10; group += 1) {
      for (const name of ['tsconfig.json', 'tsconfig.lib.json']) {
        const targetPath = path.join(rootDirectory, `pkg-${group}`, name);
        const original = `{"group":${group},"file":"${name}","v":0}\n`;
        const next = `{"group":${group},"file":"${name}","v":1}\n`;
        await writeText(targetPath, original);
        plan.push(planItem(targetPath, original, next));
      }
    }
    const makeTransactionDirectory = createTransactionDirectoryMock();

    const result = await executeMigrationWritePlan(rootDirectory, plan, {
      makeTransactionDirectory,
    });

    expect(makeTransactionDirectory).toHaveBeenCalledTimes(10);
    expect(result.modifiedFiles).toEqual(plan.map((item) => item.configPath));
    expect(result.cleanupWarnings).toEqual([]);
    await expectFileContents(
      plan.map((item) => [item.configPath, item.nextContent] as const),
    );
    await expectNoTransactionDirectories(rootDirectory);
  });

  it('joins in-flight concurrent item preparations and cleans every artifact on mid-prepare failure', async () => {
    const rootDirectory = await createFixture();
    const plan: MigrationWritePlanItem[] = [];
    for (let index = 0; index < 24; index += 1) {
      const targetPath = path.join(
        rootDirectory,
        `pkg-${String(index).padStart(2, '0')}/tsconfig.json`,
      );
      const original = `{"index":${index},"v":0}\n`;
      const next = `{"index":${index},"v":1}\n`;
      await writeText(targetPath, original);
      plan.push(planItem(targetPath, original, next));
    }

    const failure = await captureTransactionError(() =>
      executeMigrationWritePlan(rootDirectory, plan, {
        openFile: async (filePath, flags, mode) => {
          if (flags === 'wx') {
            if (path.basename(filePath) === '10.backup') {
              throw new Error('concurrent backup open failed');
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 2));
          }
          return open(filePath, flags, mode);
        },
      }),
    );

    expect(String(failure)).toMatch(/concurrent backup open failed/u);
    expect(failure.cleanupFailures).toEqual([]);
    await expectFileContents(
      plan.map((item) => [item.configPath, item.originalContent!] as const),
    );
    await expectNoTransactionDirectories(rootDirectory);
  });
});

it('creates without replacing empty files and refuses a competing writer before dependent updates', async () => {
  const { configPath, plan, rootDirectory, targetPath } =
    await createConfigPlanFixture();
  await expect(
    executeMigrationWritePlan(rootDirectory, plan, {
      afterPrepareItem: async (item) => {
        if (item.operation === 'create') {
          await writeText(configPath, 'competing writer');
        }
      },
    }),
  ).rejects.toBeInstanceOf(MigrationTransactionError);
  await expectFileContents([
    [configPath, 'competing writer'],
    [targetPath, 'before'],
  ]);
  await writeText(configPath, '');
  await expect(executeMigrationWritePlan(rootDirectory, plan)).rejects.toThrow(
    'already exists',
  );
  expect(await readFile(configPath, 'utf8')).toBe('');
});

it.each([false, true])(
  'rolls back only an owned created config after a dependent write failure (drift=%s)',
  async (drift) => {
    const { configPath, plan, rootDirectory, targetPath } =
      await createConfigPlanFixture();
    const failure = executeMigrationWritePlan(rootDirectory, plan, {
      replace: async () => {
        if (drift) await writeText(configPath, 'later writer');
        throw new Error('dependent write failure');
      },
    });
    await expect(failure).rejects.toMatchObject({
      rollbackFailures: drift ? [expect.any(Error)] : [],
    });
    expect(await readFile(targetPath, 'utf8')).toBe('before');
    if (drift) {
      expect(await readFile(configPath, 'utf8')).toBe('later writer');
    } else {
      await expect(lstat(configPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  },
);
