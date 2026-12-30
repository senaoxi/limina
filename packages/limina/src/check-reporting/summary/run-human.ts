import { formatCheckSummaryBlock } from '../../reporting';
import { isFrameworkInferenceWarning } from '../framework-inference';
import {
  DEFAULT_PRIMARY_BLOCKER_LIMIT,
  type HumanPrimaryBlocker,
  type InventoryQueryContext,
  selectHumanPrimaryBlockers,
} from '../inventory-presentation';
import {
  formatHumanPrimaryBlockerLines,
  formatSeverityTotal,
} from './blockers';
import {
  createCheckRunNextCommands,
  createDefaultInventoryQueryContext,
  type FailedTaskSelection,
  formatNextCommandEntries,
  getFailedTask,
} from './commands';
import { formatDaemonHeaderLines } from './daemon-format';
import type { CheckRunSummaryHumanOptions } from './human-types';
import { createHumanIssueOverview, formatRankedCounts } from './overview';
import {
  formatCheckRunResult,
  formatConfigPath,
  formatDuration,
  formatRunExecutionLines,
  formatSnapshotPath,
  getCheckSummaryBorderColor,
} from './run-metadata';
import { colorCheckStatsLine, formatTaskStatsLines } from './task-stats';

function isGetVerbose(value: boolean | undefined): boolean {
  return value === true;
}

function isAdvisoryWarning(
  issue: CheckRunSummaryHumanOptions['issues'][number],
): boolean {
  return issue.severity === 'warning' || isFrameworkInferenceWarning(issue);
}

function selectPrimaryBlockers(options: {
  issues: CheckRunSummaryHumanOptions['issues'];
  verbose: boolean;
}): HumanPrimaryBlocker[] {
  const limit = options.verbose
    ? options.issues.length
    : DEFAULT_PRIMARY_BLOCKER_LIMIT;
  return selectHumanPrimaryBlockers(
    options.issues.filter((issue) => !isAdvisoryWarning(issue)),
    limit,
  );
}

function formatAdvisoryWarnings(
  issues: CheckRunSummaryHumanOptions['issues'],
): string[] {
  const warnings = issues.filter(isAdvisoryWarning);
  if (warnings.length === 0) return [];
  return [
    'Warnings:',
    ...warnings.flatMap((issue) => [
      `  ${issue.title}: ${issue.filePath ?? issue.scope}`,
      ...(issue.detailLines ?? []).map((line) => `    ${line}`),
      `    ${issue.reason}`,
      ...(issue.fix === undefined ? [] : [`    ${issue.fix}`]),
    ]),
  ];
}

function getQueryContext(
  queryContext: InventoryQueryContext | undefined,
): InventoryQueryContext {
  return queryContext ?? createDefaultInventoryQueryContext();
}

function getRunBlockedLabel(
  run: CheckRunSummaryHumanOptions['run'],
): string | undefined {
  return run.blockedBy === undefined ? undefined : run.blockedBy.label;
}

function getFailedTaskLabel(failedTask: FailedTaskSelection | null): string {
  return failedTask === null ? '(none)' : failedTask.label;
}

function getBlockedAtLabel(options: {
  failedTask: FailedTaskSelection | null;
  run: CheckRunSummaryHumanOptions['run'];
}): string {
  return (
    getRunBlockedLabel(options.run) ?? getFailedTaskLabel(options.failedTask)
  );
}

function shouldShowBlockedAt(run: CheckRunSummaryHumanOptions['run']): boolean {
  return run.result === 'blocked' || run.blockedBy !== undefined;
}

function shouldShowFailureMetadata(
  result: string,
  isVerboseValue: boolean,
): boolean {
  return result !== 'PASSED' || isVerboseValue;
}

function formatBlockedAt(options: {
  failedTask: FailedTaskSelection | null;
  run: CheckRunSummaryHumanOptions['run'];
}): string[] {
  return shouldShowBlockedAt(options.run)
    ? [`Blocked at: ${getBlockedAtLabel(options)}`]
    : [];
}

function formatFailureMetadata(options: {
  failedTask: FailedTaskSelection | null;
  result: string;
  rootDir: string | undefined;
  run: CheckRunSummaryHumanOptions['run'];
  verbose: boolean;
}): string[] {
  if (!shouldShowFailureMetadata(options.result, options.verbose)) return [];
  return [
    ...formatBlockedAt(options),
    `Snapshot: ${formatSnapshotPath(options.rootDir)}`,
  ];
}

function formatVerbosePackageCounts(options: {
  packages: ReturnType<typeof createHumanIssueOverview>['packages'];
  verbose: boolean;
}): string[] {
  if (!options.verbose) return [];
  return [
    'Package counts:',
    ...formatRankedCounts(options.packages, options.packages.length),
  ];
}

function formatIssueSections(options: {
  includeReason: boolean;
  nextCommands: ReturnType<typeof createCheckRunNextCommands>;
  overview: ReturnType<typeof createHumanIssueOverview>;
  primaryBlockers: readonly HumanPrimaryBlocker[];
  verbose: boolean;
}): string[] {
  if (options.overview.issueCount === 0) return [];
  return [
    'Issue overview:',
    `Total: ${formatSeverityTotal(options.overview)}`,
    `Affected packages: ${options.overview.affectedPackages}`,
    `Affected scopes: ${options.overview.affectedScopes}`,
    ...formatVerbosePackageCounts({
      packages: options.overview.packages,
      verbose: options.verbose,
    }),
    'Top rules:',
    ...formatRankedCounts(
      options.overview.rules,
      options.verbose ? options.overview.rules.length : 5,
    ),
    'Primary blockers:',
    ...formatHumanPrimaryBlockerLines(options.primaryBlockers, {
      includeReason: options.includeReason,
      verbose: options.verbose,
    }),
    ...(options.nextCommands.length > 0
      ? ['Next commands:', ...formatNextCommandEntries(options.nextCommands)]
      : []),
  ];
}

function formatRunDurationLine(durationMs: number | undefined): string {
  return durationMs === undefined
    ? 'Duration: (not recorded)'
    : `Duration: ${formatDuration(durationMs)} (wall)`;
}

function createRunSummaryLines(options: {
  failedTask: FailedTaskSelection | null;
  nextCommands: ReturnType<typeof createCheckRunNextCommands>;
  overview: ReturnType<typeof createHumanIssueOverview>;
  primaryBlockers: readonly HumanPrimaryBlocker[];
  request: CheckRunSummaryHumanOptions;
  result: string;
  verbose: boolean;
}): string[] {
  return [
    `Config: ${formatConfigPath(options.request.run, options.request.rootDir)}`,
    formatRunDurationLine(
      options.request.commandDurationMs ?? options.request.run.durationMs,
    ),
    ...formatDaemonHeaderLines(options.request.run.daemon, options.verbose),
    ...formatRunExecutionLines({
      issueCount: options.request.issues.length,
      run: options.request.run,
    }),
    ...(options.request.standalone === undefined
      ? formatFailureMetadata({
          failedTask: options.failedTask,
          result: options.result,
          rootDir: options.request.rootDir,
          run: options.request.run,
          verbose: options.verbose,
        })
      : []),
    ...formatTaskStatsLines({
      daemonBacked: options.request.daemonBacked,
      issues: options.request.issues,
      run: options.request.run,
      shouldShowAllPhases:
        options.verbose || options.request.standalone?.domain === 'build',
      verbose: options.verbose,
    }),
    ...(options.request.standalone?.matchedIssues === undefined
      ? []
      : [`Matched issues: ${options.overview.issueCount}`]),
    ...formatIssueSections({
      includeReason: options.request.standalone?.domain !== 'graph',
      nextCommands: options.nextCommands,
      overview: options.overview,
      primaryBlockers: options.primaryBlockers,
      verbose: options.verbose,
    }),
    ...formatAdvisoryWarnings(options.request.issues),
  ];
}

export function formatCheckRunSummaryHuman(
  options: CheckRunSummaryHumanOptions,
): string {
  const isVerbose = isGetVerbose(options.verbose);
  const issues = options.standalone?.matchedIssues ?? options.issues;
  const overview = createHumanIssueOverview(issues);
  const primaryBlockers = selectPrimaryBlockers({
    issues,
    verbose: isVerbose,
  });
  const failedTask = getFailedTask(options.run);
  const nextCommands =
    options.standalone === undefined
      ? createCheckRunNextCommands({
          failedTask,
          queryContext: getQueryContext(options.queryContext),
          topBlocker: primaryBlockers[0],
        })
      : [];
  return formatCheckSummaryBlock({
    borderColor: getCheckSummaryBorderColor({
      issues: options.issues,
      run: options.run,
    }),
    color: options.color,
    colorLine: colorCheckStatsLine,
    lines: createRunSummaryLines({
      failedTask,
      nextCommands,
      overview,
      primaryBlockers,
      request: options,
      result: formatCheckRunResult(options.run),
      verbose: isVerbose,
    }),
    title:
      options.standalone === undefined
        ? 'Limina check summary'
        : options.standalone.domain === 'build'
          ? 'Limina build summary'
          : `Limina ${options.standalone.domain} check summary`,
  }).join('\n');
}
