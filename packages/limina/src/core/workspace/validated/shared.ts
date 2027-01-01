import type { ResolvedLiminaInputs } from '#config/runner';
import {
  isPathInsideDirectory,
  normalizeAbsolutePath,
  normalizeSlashes,
  toRelativePath,
} from '#utils/path';
import { realpath } from 'node:fs/promises';
import path from 'pathe';
import type { LiminaWritableCheckIssueCode } from '../../../check-reporting/codes';
import type { LiminaCheckIssue } from '../../../check-reporting/snapshot';
import { createLiminaCheckIssue } from '../../../check-reporting/structured';
import type {
  WorkspaceDescriptorCandidate,
  WorkspaceDescriptorKind,
} from './types';

export { canonicalProjectedPathSync } from '#utils/physical-file-identity';

export function isInsideOrEqual(
  parentPath: string,
  childPath: string,
): boolean {
  const normalizedParent = normalizeAbsolutePath(parentPath);
  const normalizedChild = normalizeAbsolutePath(childPath);
  return (
    normalizedParent === normalizedChild ||
    isPathInsideDirectory(normalizedChild, normalizedParent)
  );
}

export function displayWorkspacePath(
  rootDirectory: string,
  targetPath: string,
): string {
  return normalizeSlashes(toRelativePath(rootDirectory, targetPath));
}

function createWorkspaceEvidence(evidence: readonly string[] | undefined): {
  evidence?: { label: string; lines: string[] }[];
} {
  if (evidence === undefined) return {};
  if (evidence.length === 0) return {};
  return {
    evidence: [{ label: 'workspace validation', lines: [...evidence] }],
  };
}

export function createWorkspaceIssue(options: {
  code: LiminaWritableCheckIssueCode;
  config: ResolvedLiminaInputs;
  evidence?: readonly string[];
  filePath?: string;
  fix: string;
  reason: string;
  title: string;
}): LiminaCheckIssue {
  return createLiminaCheckIssue({
    code: options.code,
    ...createWorkspaceEvidence(options.evidence),
    filePath: options.filePath,
    fix: options.fix,
    reason: options.reason,
    rootDir: options.config.rootDir,
    task: 'workspace:validate',
    title: options.title,
    verifyCommands: ['limina check'],
  });
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function tryCanonicalPath(
  cursor: string,
  suffix: readonly string[],
): Promise<string | null> {
  try {
    return normalizeAbsolutePath(
      path.join(await realpath(cursor), ...suffix.toReversed()),
    );
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function assertCanonicalAncestor(
  parent: string,
  cursor: string,
  targetPath: string,
): void {
  if (parent === cursor)
    throw new Error(`No existing ancestor for ${targetPath}.`);
}

async function resolveCanonicalPath(options: {
  cursor: string;
  suffix: readonly string[];
  targetPath: string;
}): Promise<string> {
  let cursor = options.cursor;
  const suffix = [...options.suffix];
  while (true) {
    const canonicalPath = await tryCanonicalPath(cursor, suffix);
    if (canonicalPath !== null) return canonicalPath;
    const parent = path.dirname(cursor);
    assertCanonicalAncestor(parent, cursor, options.targetPath);
    suffix.push(path.basename(cursor));
    cursor = parent;
  }
}

export function canonicalProjectedPath(targetPath: string): Promise<string> {
  return resolveCanonicalPath({
    cursor: normalizeAbsolutePath(targetPath),
    suffix: [],
    targetPath,
  });
}

export const DEFAULT_WORKSPACE_IO_CONCURRENCY = 16;

export function createConcurrencyLimiter(
  limit: number,
): <T>(operation: () => Promise<T>) => Promise<T> {
  const maxConcurrent = Math.max(1, limit);
  let active = 0;
  const queue: (() => void)[] = [];

  return async <T>(operation: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await operation();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next !== undefined) next();
    }
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = Array.from({ length: items.length });
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function createDescriptorCandidate(options: {
  canonicalPath?: string;
  config: ResolvedLiminaInputs;
  kind: WorkspaceDescriptorKind;
  ownerDirectory: string;
  path: string;
  rootDir: string;
}): Promise<WorkspaceDescriptorCandidate> {
  const canonicalPath = normalizeAbsolutePath(
    options.canonicalPath ?? (await realpath(options.path)),
  );
  return {
    canonicalPath,
    displayPath: displayWorkspacePath(options.config.rootDir, options.path),
    kind: options.kind,
    ownerDirectory: options.ownerDirectory,
    path: normalizeAbsolutePath(options.path),
    rootDir: normalizeAbsolutePath(options.rootDir),
  };
}

export function isMissingFsError(error: unknown): boolean {
  return isMissingPathError(error);
}
