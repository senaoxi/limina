import { LiminaStructuredError } from '../../check-reporting/errors';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
  type LiminaCheckRunCheckItemSummary,
} from '../../check-reporting/snapshot';
import { createCheckItemStats } from '../../execution/stats';
import { formatErrorMessage, ReleaseLogger } from '../../logger';
import { createReleaseCheckIssuesFromFindings } from '../../package-check/release-findings';
import { RegistryAuthorityError } from '../../package-check/release/registry/authority';
import { createRegistryAuthorityFinding } from '../../package-check/release/registry/authority-finding';
import {
  completeCommandSnapshot,
  failCommandTask,
  getStructuredErrorDetails,
  logCommandIssueReport,
  persistCommandIssues,
  shouldLogCommandSuccess,
} from '../command-shared';
import {
  getSingleReleasePackageName,
  type ReleaseCommandContext,
} from './command-context';
import type {
  ReleaseCheckEntryRunResult,
  RunReleaseCheckOptions,
} from './types';

function createReleaseFailureIssue(options: {
  commandOptions: RunReleaseCheckOptions;
  detailLines?: readonly string[];
  fix: string;
  reason: string;
}): LiminaCheckIssue {
  return createTaskFailureIssue({
    code: 'LIMINA_RELEASE_CHECK_FAILED',
    detailLines: options.detailLines,
    filePath: options.commandOptions.config.configPath,
    fix: options.fix,
    packageName: getSingleReleasePackageName(options.commandOptions),
    reason: options.reason,
    rootDir: options.commandOptions.config.rootDir,
    task: 'release:check',
    title: 'Release check failed',
    tool: 'release',
  });
}

function getErrorIssues(
  error: unknown,
  options: RunReleaseCheckOptions,
): readonly LiminaCheckIssue[] {
  if (error instanceof RegistryAuthorityError) {
    return createReleaseCheckIssuesFromFindings({
      rootDir: options.config.rootDir,
      findings: [
        createRegistryAuthorityFinding(error, {
          dependencyName: getSingleReleasePackageName(options) ?? 'release',
          importerName: 'release',
          filePath: options.config.configPath,
        }),
      ],
    });
  }
  if (error instanceof LiminaStructuredError) return error.issues;
  const errorMessage = formatErrorMessage(error);
  return [
    createReleaseFailureIssue({
      commandOptions: options,
      detailLines: [errorMessage],
      fix: 'Inspect the release check error above, then rerun `limina release check`.',
      reason: `Release check failed: ${errorMessage}.`,
    }),
  ];
}

function logIssueReport(
  context: ReleaseCommandContext,
  issues: readonly LiminaCheckIssue[],
): void {
  logCommandIssueReport({
    command: 'limina release check',
    commandOptions: context.options,
    elapsed: context.elapsed(),
    issues,
    log: (message, elapsed) => ReleaseLogger.error(message, elapsed),
    title: 'Release check summary',
  });
}

export function recordReleaseStats(
  context: ReleaseCommandContext,
  entryResults: readonly ReleaseCheckEntryRunResult[],
): void {
  if (context.options.onStats === undefined) return;

  const items: LiminaCheckRunCheckItemSummary[] = entryResults.map((result) =>
    createCheckItemStats({
      durationMs: result.durationMs,
      issues: result.passed ? 0 : Math.max(1, result.issues.length),
      name: result.label,
      total: 1,
      unit: 'packages',
    }),
  );
  context.options.onStats({
    items,
    passed: items.reduce(
      (total, item) =>
        item.itemKind === 'phase' ? total : total + (item.checksPassed ?? 0),
      0,
    ),
    total: items.length,
  });
}

export async function isHandlePassedReleaseCheck(
  context: ReleaseCommandContext,
): Promise<true> {
  await completeCommandSnapshot({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    rootDir: context.options.config.rootDir,
  });

  if (shouldLogCommandSuccess(context.options)) {
    ReleaseLogger.success('release check finished', context.elapsed());
  }

  context.task?.pass();
  return true;
}

export async function isHandleFailedReleaseCheck(
  context: ReleaseCommandContext,
  issues: readonly LiminaCheckIssue[],
): Promise<false> {
  const reportIssues =
    issues.length > 0
      ? issues
      : [
          createReleaseFailureIssue({
            commandOptions: context.options,
            fix: 'Inspect the release check report above, then rebuild or adjust the selected package output before publishing.',
            reason:
              'Release check found package output or tarball consistency failures.',
          }),
        ];
  await persistCommandIssues({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    issues: reportIssues,
    rootDir: context.options.config.rootDir,
  });
  logIssueReport(context, reportIssues);
  failCommandTask(context.task, 'release check finished with failures');
  return false;
}

export async function handleReleaseCommandError(
  context: ReleaseCommandContext,
  error: unknown,
): Promise<never> {
  const issues = getErrorIssues(error, context.options);
  await persistCommandIssues({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    issues,
    rootDir: context.options.config.rootDir,
  });
  logIssueReport(context, issues);
  failCommandTask(
    context.task,
    'release check failed',
    getStructuredErrorDetails(error),
  );
  throw error;
}
