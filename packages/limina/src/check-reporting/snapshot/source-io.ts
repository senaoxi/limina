import { normalizeSlashes, toRelativePath } from '#utils/path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'pathe';
import {
  LIMINA_ARTIFACT_DIR_NAME as generatedRootDirectoryName,
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../../domain/artifacts/namespace';
import type { SourceCheckIssue } from '../../source-check/report';
import { type AtomicWriteOptions, writeJsonAtomically } from '../atomic-writer';
import { isSourceIssueSnapshot } from './issue-validation';
import type {
  SourceIssueSnapshot,
  SourceIssueSnapshotIssue,
  SourceIssueSnapshotStatus,
} from './types';
import { SOURCE_ISSUE_SNAPSHOT_VERSION } from './types';

function createSnapshot(options: {
  command: string;
  issues: SourceIssueSnapshotIssue[];
  status: SourceIssueSnapshotStatus;
}): SourceIssueSnapshot {
  return {
    command: options.command,
    createdAt: new Date().toISOString(),
    issues: options.issues,
    status: options.status,
    version: SOURCE_ISSUE_SNAPSHOT_VERSION,
  };
}

function getIssueFilePath(issue: SourceCheckIssue): string | undefined {
  if ('filePath' in issue) return issue.filePath;
  return 'packageJsonPath' in issue ? issue.packageJsonPath : undefined;
}

function toSnapshotIssue(
  rootDirectory: string,
  issue: SourceCheckIssue,
): SourceIssueSnapshotIssue {
  const filePath = getIssueFilePath(issue);
  return {
    code: issue.code,
    ...(filePath !== undefined && {
      filePath: normalizeSlashes(toRelativePath(rootDirectory, filePath)),
    }),
    ownerName: issue.ownerName,
  };
}

export function createCompletedSourceIssueSnapshot(options: {
  command: string;
  issues: readonly SourceCheckIssue[];
  rootDir: string;
}): SourceIssueSnapshot {
  return createSnapshot({
    command: options.command,
    issues: options.issues.map((issue) =>
      toSnapshotIssue(options.rootDir, issue),
    ),
    status: 'completed',
  });
}

export function createNotRunSourceIssueSnapshot(
  command: string,
): SourceIssueSnapshot {
  return createSnapshot({ command, issues: [], status: 'not-run' });
}

export function getSourceIssueSnapshotPath(rootDirectory: string): string {
  return path.join(
    rootDirectory,
    generatedRootDirectoryName,
    'source-check',
    'last-run.json',
  );
}

export async function writeSourceIssueSnapshotOnly(
  namespace: LiminaArtifactNamespace,
  snapshot: SourceIssueSnapshot,
  atomicWriteOptions: AtomicWriteOptions = {},
): Promise<void> {
  const snapshotPath = resolveArtifactNamespacePath(
    namespace,
    'source-check',
    'last-run.json',
  );
  await writeJsonAtomically(
    namespace,
    snapshotPath,
    snapshot,
    atomicWriteOptions,
  );
}

export async function writeNotRunSourceIssueSnapshot(options: {
  artifactNamespace: LiminaArtifactNamespace;
  command: string;
  rootDir: string;
}): Promise<void> {
  await writeSourceIssueSnapshotOnly(
    options.artifactNamespace,
    createNotRunSourceIssueSnapshot(options.command),
  );
}

export async function writeCompletedStandaloneSourceCheckSnapshots(options: {
  artifactNamespace: LiminaArtifactNamespace;
  assertCurrent?: () => void;
  command: string;
  issues: readonly SourceCheckIssue[];
  rootDir: string;
}): Promise<void> {
  await writeSourceIssueSnapshotOnly(
    options.artifactNamespace,
    createCompletedSourceIssueSnapshot(options),
    { assertCurrent: options.assertCurrent },
  );
}

async function parseSourceIssueSnapshot(
  snapshotPath: string,
): Promise<SourceIssueSnapshot | null> {
  try {
    const parsed = JSON.parse(await readFile(snapshotPath, 'utf8')) as unknown;
    return isSourceIssueSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readSourceIssueSnapshot(
  rootDirectory: string,
): Promise<SourceIssueSnapshot | null> {
  const snapshotPath = getSourceIssueSnapshotPath(rootDirectory);
  return existsSync(snapshotPath)
    ? parseSourceIssueSnapshot(snapshotPath)
    : null;
}
