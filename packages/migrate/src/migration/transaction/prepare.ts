import type { FileHandle } from 'node:fs/promises';
import { chmod, stat } from 'node:fs/promises';
import path from 'pathe';
import {
  mapBounded,
  MIGRATION_IO_CONCURRENCY,
  runAllSettledInOrder,
} from '../concurrency';
import { prepareFile } from './file-preparation';
import { assertEqual, normalizeStat } from './file-stat';
import type {
  MigrationTransactionOptions,
  ModifiedTargetSnapshot,
  TransactionItem,
  TransactionRuntimeOptions,
} from './types';

function getArtifactMetadataProfile(snapshot: ModifiedTargetSnapshot) {
  return snapshot.writeStrategy === 'in-place'
    ? ({ kind: 'private-artifact' } as const)
    : ({ kind: 'target-metadata', restoreTimestamp: false } as const);
}

export interface TransactionPreparationState {
  createdDirectories: string[];
  items: TransactionItem[];
  mutationOrder: TransactionItem[];
  trackedHandles: Set<FileHandle>;
}

async function secureTransactionDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  await chmod(directory, 0o700);
  const directoryStat = normalizeStat(await stat(directory, { bigint: true }));
  assertEqual({
    actual: directoryStat.permissionMode,
    expected: 0o700,
    filePath: directory,
    label: 'transaction directory mode',
  });
}

async function getOrCreateTransactionDirectory(options: {
  directoriesByParent: Map<string, string>;
  parentDirectory: string;
  runtime: TransactionRuntimeOptions;
  state: TransactionPreparationState;
}): Promise<string> {
  const existing = options.directoriesByParent.get(options.parentDirectory);
  if (existing !== undefined) return existing;
  const directory = await options.runtime.makeTransactionDirectory(
    path.join(options.parentDirectory, '.limina-migration-'),
  );
  await secureTransactionDirectory(directory);
  options.directoriesByParent.set(options.parentDirectory, directory);
  options.state.createdDirectories.push(directory);
  return directory;
}

function createTransactionItem(options: {
  index: number;
  snapshot: ModifiedTargetSnapshot;
  transactionDirectory: string;
}): TransactionItem {
  return {
    backupPath: path.join(
      options.transactionDirectory,
      `${options.index}.backup`,
    ),
    nextPath: path.join(options.transactionDirectory, `${options.index}.next`),
    rollbackPath: path.join(
      options.transactionDirectory,
      `${options.index}.rollback`,
    ),
    snapshot: options.snapshot,
    state: 'preparing',
    transactionDirectory: options.transactionDirectory,
  };
}

async function prepareNextIdentity(options: {
  item: TransactionItem;
  runtime: TransactionRuntimeOptions;
  trackedHandles: Set<FileHandle>;
}): Promise<void> {
  options.item.nextIdentity = await prepareFile({
    bytes: Buffer.from(options.item.snapshot.item.nextContent),
    filePath: options.item.nextPath,
    metadataProfile: getArtifactMetadataProfile(options.item.snapshot),
    openFile: options.runtime.openFile,
    readFileBytes: options.runtime.readFileBytes,
    snapshot: options.item.snapshot,
    trackedHandles: options.trackedHandles,
  });
}

async function prepareBackupIdentity(options: {
  item: TransactionItem;
  runtime: TransactionRuntimeOptions;
  trackedHandles: Set<FileHandle>;
}): Promise<void> {
  options.item.backupIdentity = await prepareFile({
    bytes: options.item.snapshot.item.originalBytes,
    filePath: options.item.backupPath,
    metadataProfile:
      options.item.snapshot.writeStrategy === 'in-place'
        ? { kind: 'private-artifact' }
        : { kind: 'target-metadata', restoreTimestamp: true },
    openFile: options.runtime.openFile,
    readFileBytes: options.runtime.readFileBytes,
    snapshot: options.item.snapshot,
    trackedHandles: options.trackedHandles,
  });
}

async function prepareTransactionItem(options: {
  afterPrepareItem: MigrationTransactionOptions['afterPrepareItem'];
  index: number;
  item: TransactionItem;
  runtime: TransactionRuntimeOptions;
  trackedHandles: Set<FileHandle>;
}): Promise<void> {
  await runAllSettledInOrder([
    () => prepareNextIdentity(options),
    () => prepareBackupIdentity(options),
  ]);
  options.item.state = 'prepared';
  if (options.afterPrepareItem !== undefined) {
    await options.afterPrepareItem(options.item.snapshot.item, options.index);
  }
}

async function createTransactionDirectoriesConcurrently(options: {
  runtime: TransactionRuntimeOptions;
  snapshots: readonly ModifiedTargetSnapshot[];
  state: TransactionPreparationState;
}): Promise<Map<string, string>> {
  const uniqueParents: string[] = [];
  const seenParents = new Set<string>();
  for (const snapshot of options.snapshots) {
    const parentDirectory = path.dirname(snapshot.item.configPath);
    if (seenParents.has(parentDirectory)) continue;
    seenParents.add(parentDirectory);
    uniqueParents.push(parentDirectory);
  }
  const createdByIndex: (string | undefined)[] = [];
  try {
    await mapBounded(
      uniqueParents,
      MIGRATION_IO_CONCURRENCY,
      async (parentDirectory, index) => {
        const directory = await options.runtime.makeTransactionDirectory(
          path.join(parentDirectory, '.limina-migration-'),
        );
        createdByIndex[index] = directory;
        await secureTransactionDirectory(directory);
      },
    );
  } finally {
    for (const directory of createdByIndex) {
      if (directory !== undefined)
        options.state.createdDirectories.push(directory);
    }
  }
  const directoriesByParent = new Map<string, string>();
  for (const [index, parentDirectory] of uniqueParents.entries()) {
    directoriesByParent.set(parentDirectory, createdByIndex[index]!);
  }
  return directoriesByParent;
}

export async function prepareTransactionItems(options: {
  afterPrepareItem: MigrationTransactionOptions['afterPrepareItem'];
  runtime: TransactionRuntimeOptions;
  snapshots: readonly ModifiedTargetSnapshot[];
  state: TransactionPreparationState;
}): Promise<void> {
  if (options.afterPrepareItem !== undefined || options.snapshots.length <= 1) {
    const directoriesByParent = new Map<string, string>();
    for (const [index, snapshot] of options.snapshots.entries()) {
      const parentDirectory = path.dirname(snapshot.item.configPath);
      const transactionDirectory = await getOrCreateTransactionDirectory({
        directoriesByParent,
        parentDirectory,
        runtime: options.runtime,
        state: options.state,
      });
      const item = createTransactionItem({
        index,
        snapshot,
        transactionDirectory,
      });
      options.state.items.push(item);
      await prepareTransactionItem({
        afterPrepareItem: options.afterPrepareItem,
        index,
        item,
        runtime: options.runtime,
        trackedHandles: options.state.trackedHandles,
      });
    }
    return;
  }

  const directoriesByParent = await createTransactionDirectoriesConcurrently({
    runtime: options.runtime,
    snapshots: options.snapshots,
    state: options.state,
  });
  const startedItems: (TransactionItem | undefined)[] = [];
  try {
    await mapBounded(
      options.snapshots,
      MIGRATION_IO_CONCURRENCY,
      async (snapshot, index) => {
        const transactionDirectory = directoriesByParent.get(
          path.dirname(snapshot.item.configPath),
        )!;
        const item = createTransactionItem({
          index,
          snapshot,
          transactionDirectory,
        });
        startedItems[index] = item;
        await prepareTransactionItem({
          afterPrepareItem: undefined,
          index,
          item,
          runtime: options.runtime,
          trackedHandles: options.state.trackedHandles,
        });
      },
    );
  } finally {
    for (const item of startedItems) {
      if (item !== undefined) options.state.items.push(item);
    }
  }
}
