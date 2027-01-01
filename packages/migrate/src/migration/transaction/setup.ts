import { TerminalReplacementValidationError } from 'limina/internal/check-reporting/atomic-writer';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from 'limina/internal/utils/path';
import { mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { mapBounded, MIGRATION_IO_CONCURRENCY } from '../concurrency';
import { assertUniquePhysicalTargets } from './cleanup';
import { collectCreatedSnapshot } from './create-snapshot';
import { collectModifiedSnapshot } from './file-validation';
import type {
  MigrationTransactionExecutionResult,
  MigrationTransactionOptions,
  MigrationUpdatePlanItem,
  MigrationWritePlanItem,
  ModifiedTargetSnapshot,
  PreparedMigrationPlan,
  TransactionRuntimeOptions,
} from './types';

const verificationRetryDelaysMs = [10, 25, 50, 100] as const;

export interface AllowedRoot {
  canonicalRootDir: string;
  rootDir: string;
}

export function defaultRemovePath(filePath: string): Promise<void> {
  return rm(filePath, { force: true });
}

function withDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

export function resolveTransactionRuntimeOptions(
  options: MigrationTransactionOptions,
): TransactionRuntimeOptions {
  return {
    makeTransactionDirectory: withDefault(
      options.makeTransactionDirectory,
      mkdtemp,
    ),
    openFile: withDefault(options.openFile, open),
    readFileBytes: withDefault(options.readFileBytes, readFile),
    removePath: withDefault(options.removePath, defaultRemovePath),
    retryDelaysMs: withDefault(
      options.retryDelaysMs,
      verificationRetryDelaysMs,
    ),
    writeAt: withDefault(
      options.writeAt,
      ({ bytes, handle, length, offset, position }) =>
        handle.write(bytes, offset, length, position),
    ),
  };
}

function normalizeAllowedRootDirectories(
  allowedRootDirectories: string | readonly string[],
): string[] {
  const roots =
    typeof allowedRootDirectories === 'string'
      ? [allowedRootDirectories]
      : allowedRootDirectories;
  return [...new Set(roots.map(normalizeAbsolutePath))].sort(
    (left, right) => right.length - left.length,
  );
}

export async function resolveAllowedRoots(
  allowedRootDirectories: string | readonly string[],
): Promise<{ normalizedRootDirs: string[]; roots: AllowedRoot[] }> {
  const normalizedRootDirectories = normalizeAllowedRootDirectories(
    allowedRootDirectories,
  );
  if (normalizedRootDirectories.length === 0) {
    throw new TerminalReplacementValidationError(
      'Migration requires at least one canonical allowed Git worktree root.',
    );
  }
  const roots = await Promise.all(
    normalizedRootDirectories.map(async (rootDirectory) => ({
      canonicalRootDir: normalizeAbsolutePath(await realpath(rootDirectory)),
      rootDir: rootDirectory,
    })),
  );
  return { normalizedRootDirs: normalizedRootDirectories, roots };
}

export function findAllowedRoot(
  configPath: string,
  allowedRoots: readonly AllowedRoot[],
): AllowedRoot | undefined {
  const normalizedPath = normalizeAbsolutePath(configPath);
  return allowedRoots.find((candidate) => {
    return (
      normalizedPath === candidate.rootDir ||
      isPathInsideDirectory(normalizedPath, candidate.rootDir)
    );
  });
}

async function collectItemSnapshot(options: {
  allowedRoots: readonly AllowedRoot[];
  item: MigrationUpdatePlanItem;
  runtime: TransactionRuntimeOptions;
}): Promise<ModifiedTargetSnapshot> {
  const allowedRoot = findAllowedRoot(
    options.item.configPath,
    options.allowedRoots,
  );
  if (allowedRoot === undefined) {
    throw new TerminalReplacementValidationError(
      `Migration target is outside every allowed Git worktree root: ${options.item.configPath}`,
    );
  }
  return collectModifiedSnapshot({
    canonicalRootDir: allowedRoot.canonicalRootDir,
    item: options.item,
    rootDir: allowedRoot.rootDir,
    validation: options.runtime,
  });
}

export async function collectModifiedSnapshots(options: {
  allowedRoots: readonly AllowedRoot[];
  items: readonly MigrationUpdatePlanItem[];
  runtime: TransactionRuntimeOptions;
}): Promise<ModifiedTargetSnapshot[]> {
  return mapBounded(options.items, MIGRATION_IO_CONCURRENCY, (item) =>
    collectItemSnapshot({ ...options, item }),
  );
}

export function partitionMigrationPlan(
  plan: readonly MigrationWritePlanItem[],
): { modifiedItems: MigrationWritePlanItem[]; skippedFiles: string[] } {
  return {
    modifiedItems: plan.filter((item) => item.status === 'modified'),
    skippedFiles: plan
      .filter((item) => item.status === 'skipped')
      .map((item) => item.configPath),
  };
}

export function createEmptyMigrationResult(
  skippedFiles: string[],
): MigrationTransactionExecutionResult {
  return {
    cleanupWarnings: [],
    hardlinkRewrittenFiles: [],
    hardlinkSkippedFiles: [],
    modifiedFiles: [],
    skippedFiles,
  };
}

export async function prepareMigrationWritePlan(
  allowedRootDirectories: string | readonly string[],
  plan: readonly MigrationWritePlanItem[],
  transactionOptions: MigrationTransactionOptions = {},
): Promise<PreparedMigrationPlan> {
  const { modifiedItems, skippedFiles } = partitionMigrationPlan(plan);
  if (modifiedItems.length === 0) {
    return {
      createSnapshots: [],
      atomicSnapshots: [],
      hardlinkSnapshots: [],
      normalizedRootDirs: [],
      skippedFiles,
    };
  }
  const runtime = resolveTransactionRuntimeOptions(transactionOptions);
  const allowedRoots = await resolveAllowedRoots(allowedRootDirectories);
  const snapshots = await collectModifiedSnapshots({
    allowedRoots: allowedRoots.roots,
    items: modifiedItems.filter(
      (item): item is MigrationUpdatePlanItem => item.operation !== 'create',
    ),
    runtime,
  });
  assertUniquePhysicalTargets(snapshots);
  const createdSnapshots = await collectCreatedSnapshots(
    modifiedItems,
    allowedRoots.roots,
  );
  return {
    createSnapshots: createdSnapshots,
    atomicSnapshots: snapshots.filter(
      (snapshot) => snapshot.writeStrategy === 'atomic-replace',
    ),
    hardlinkSnapshots: snapshots.filter(
      (snapshot) => snapshot.writeStrategy === 'in-place',
    ),
    normalizedRootDirs: allowedRoots.normalizedRootDirs,
    skippedFiles,
  };
}

async function collectCreatedSnapshots(
  items: readonly MigrationWritePlanItem[],
  roots: readonly AllowedRoot[],
) {
  const createdSnapshots = [];
  const creations = items.filter((item) => item.operation === 'create');
  for (const item of creations) {
    const root = findAllowedRoot(item.configPath, roots);
    if (!root)
      throw new TerminalReplacementValidationError(
        `Migration create target is outside every allowed Git worktree root: ${item.configPath}`,
      );
    createdSnapshots.push(await collectCreatedSnapshot(item, root));
  }
  return createdSnapshots;
}
