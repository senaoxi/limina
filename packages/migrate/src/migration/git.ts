import { formatErrorMessage } from 'limina/internal/logger';
import { normalizeAbsolutePath } from 'limina/internal/utils/path';
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'pathe';
import { mapBounded } from './concurrency';
import type { MigrationTarget } from './types';

interface GitCommandResult {
  stderr: string;
  stdout: string;
}

export interface DirtyGitWorkspace {
  rootDir: string;
  statusLines: string[];
}

function appendNonEmptyDetail(
  lines: string[],
  label: string,
  value: string,
): void {
  if (value.trim().length > 0) {
    lines.push(`${label}: ${value.trim()}`);
  }
}

function createGitCommandError(
  title: string,
  stderr: string,
  error: Error,
): Error {
  const lines = [title];
  appendNonEmptyDetail(lines, 'stderr', stderr);
  appendNonEmptyDetail(lines, 'reason', error.message);
  return new Error(lines.join('\n'), { cause: error });
}

function runGitCommand(options: {
  args: readonly string[];
  cwd: string;
  failureTitle: string;
}): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...options.args],
      { cwd: options.cwd, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(createGitCommandError(options.failureTitle, stderr, error));
          return;
        }
        resolve({ stderr, stdout });
      },
    );
  });
}

async function findGitWorktreeRoot(targetPath: string): Promise<string> {
  const result = await runGitCommand({
    args: ['rev-parse', '--show-toplevel'],
    cwd: path.dirname(targetPath),
    failureTitle: [
      `Unable to resolve the Git worktree for ${targetPath}.`,
      'fix: every migration target must belong to a Git worktree.',
    ].join('\n'),
  });
  return normalizeAbsolutePath(result.stdout.trim());
}

export async function collectMigrationWorktreeRoots(
  targets: readonly Pick<MigrationTarget, 'configPath'>[],
): Promise<string[]> {
  const uniqueDirectoryTargets: Pick<MigrationTarget, 'configPath'>[] = [];
  const seenDirectories = new Set<string>();
  for (const target of targets) {
    const directory = path.dirname(target.configPath);
    if (seenDirectories.has(directory)) continue;
    seenDirectories.add(directory);
    uniqueDirectoryTargets.push(target);
  }
  const resolved = await mapBounded(
    uniqueDirectoryTargets,
    8,
    async (target) => {
      const rootDirectory = await findGitWorktreeRoot(target.configPath);
      return {
        canonicalRoot: normalizeAbsolutePath(await realpath(rootDirectory)),
        rootDirectory,
      };
    },
  );
  const rootsByCanonicalIdentity = new Map<string, string>();
  for (const { canonicalRoot, rootDirectory } of resolved) {
    rootsByCanonicalIdentity.set(canonicalRoot, rootDirectory);
  }

  return rootsByCanonicalIdentity
    .values()
    .toArray()
    .sort((left, right) => left.localeCompare(right));
}

function getStatusLines(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

function formatDirtyWorkspaceStatus(
  workspaces: readonly DirtyGitWorkspace[],
): string[] {
  return workspaces.flatMap((workspace) => {
    const overflow = workspace.statusLines.length - 10;
    return [
      `  root: ${workspace.rootDir}`,
      ...workspace.statusLines.slice(0, 10).map((line) => `    ${line}`),
      ...(overflow > 0 ? [`    ... and ${overflow} more`] : []),
    ];
  });
}

export function createDirtyWorkspacePrompt(
  workspaces: readonly DirtyGitWorkspace[],
): string {
  return [
    'Git working tree changes were found. Continue and write the planned tsconfig*.json changes?',
    'git status:',
    ...formatDirtyWorkspaceStatus(workspaces),
  ].join('\n');
}

export function createDirtyWorkspaceDeclinedError(
  workspaces: readonly DirtyGitWorkspace[],
): Error {
  return new Error(
    [
      'limina migration stopped without writing tsconfig files because continuing with Git working tree changes was not approved.',
      'Keep every involved Git working tree clean by committing, stashing, or removing changes, then rerun npx limina migration.',
      'git status:',
      ...formatDirtyWorkspaceStatus(workspaces),
    ].join('\n'),
  );
}

export async function inspectGitWorkspace(
  rootDirectory: string,
): Promise<DirtyGitWorkspace | undefined> {
  let result: GitCommandResult;

  try {
    result = await runGitCommand({
      args: ['status', '--porcelain=v1', '--untracked-files=all'],
      cwd: rootDirectory,
      failureTitle: 'git status --porcelain=v1 --untracked-files=all failed.',
    });
  } catch (error) {
    throw new Error(
      [
        'Unable to verify the git working tree before running limina migration.',
        `  root: ${rootDirectory}`,
        `  reason: ${formatErrorMessage(error)}`,
        '  fix: run limina migration inside a git repository with a clean working tree.',
      ].join('\n'),
      { cause: error },
    );
  }

  const statusLines = getStatusLines(result.stdout);
  return statusLines.length === 0
    ? undefined
    : { rootDir: rootDirectory, statusLines };
}
