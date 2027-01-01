import { normalizeSlashes } from '#utils/path';
import { formatSubsecondDuration, plural } from '#utils/reporting';
import path from 'pathe';
import { LIMINA_ARTIFACT_DIR_NAME as generatedRootDirectoryName } from '../../domain/artifacts/namespace';
import type {
  CheckIssueSnapshot,
  LiminaCheckIssue,
  LiminaCheckRunSummary,
} from '../snapshot';

function formatLongDuration(durationMs: number): string {
  const precision = durationMs < 60_000 ? 1 : 0;
  return `${(durationMs / 1000).toFixed(precision)}s`;
}

export function formatDuration(
  durationMs: number | undefined,
  isCacheHit = false,
): string {
  if (durationMs === undefined) return '(not recorded)';
  return durationMs < 1000
    ? formatSubsecondDuration(durationMs, isCacheHit)
    : formatLongDuration(durationMs);
}

function formatRecordedConfigPath(
  configPath: string,
  rootDirectory: string | undefined,
): string {
  if (rootDirectory === undefined) return normalizeSlashes(configPath);
  return normalizeSlashes(
    path.isAbsolute(configPath)
      ? path.relative(rootDirectory, configPath)
      : configPath,
  );
}

export function formatConfigPath(
  run: LiminaCheckRunSummary | undefined,
  rootDirectory: string | undefined,
): string {
  const configPath = run?.configPath;
  return configPath === undefined
    ? '(not recorded)'
    : formatRecordedConfigPath(configPath, rootDirectory);
}

export function formatSnapshotPath(rootDirectory: string | undefined): string {
  if (rootDirectory === undefined)
    return `${generatedRootDirectoryName}/check/last-run.json`;
  const snapshotPath = path.join(
    rootDirectory,
    generatedRootDirectoryName,
    'check',
    'last-run.json',
  );
  return normalizeSlashes(path.relative(rootDirectory, snapshotPath));
}

export function formatSnapshotTimestamp(snapshot: CheckIssueSnapshot): string {
  const timestamp = snapshot.run?.completedAt ?? snapshot.createdAt;
  return timestamp.replace('.000Z', 'Z');
}

export function formatCheckRunResult(run: LiminaCheckRunSummary): string {
  const results: Readonly<Record<string, string>> = {
    blocked: 'FAILED',
    failed: 'FAILED',
    passed: 'PASSED',
  };
  return results[run.result] ?? run.result.toUpperCase();
}

export function getCheckSummaryBorderColor(options: {
  issues: readonly LiminaCheckIssue[];
  run?: LiminaCheckRunSummary;
}): 'green' | 'red' {
  const isPassed = options.run
    ? formatCheckRunResult(options.run) === 'PASSED'
    : options.issues.length === 0;
  return isPassed ? 'green' : 'red';
}

export function formatRunExecutionLines(options: {
  issueCount: number;
  run: LiminaCheckRunSummary | undefined;
}): string[] {
  const lines =
    options.issueCount > 0 ? [`Open issues: ${options.issueCount}`] : [];
  const label = options.run?.blockedBy?.label;
  if (label === undefined) return lines;

  const tasks = options.run?.tasks ?? [];
  const userTasks = tasks.filter((task) => task.kind !== 'preparation');
  const counted = userTasks.length > 0 ? userTasks : tasks;
  const notReached = counted.filter(
    (task) => !['passed', 'failed', 'disabled'].includes(task.state),
  ).length;
  if (notReached > 0) {
    lines.push(
      `Not reached after: ${label} (${notReached} ${plural(notReached, 'task', 'tasks')})`,
    );
  }
  return lines;
}
