import { countDefinedBy } from '#utils/collections';
import { plural } from '#utils/reporting';
import { formatCheckSummaryBlock } from '../../reporting';
import { LIMINA_CHECK_ISSUE_CODES } from '../codes';
import { formatIssueBlock } from './block';
import { formatIssueGroup } from './group-details';
import {
  createVerboseCommand,
  formatTopCounts,
  getGroupLocations,
  groupIssues,
  uniqueCount,
} from './groups';
import { isStructuredGraphPrepareIssue } from './issue-details';
import type { CheckIssueHumanReportOptions, IssueGroup } from './types';

const DEFAULT_DETAIL_LIMIT = 5;

function createGroupLocationsMemo(): (group: IssueGroup) => readonly string[] {
  const cache = new Map<IssueGroup, string[]>();
  return (group) => {
    let locations = cache.get(group);
    if (locations === undefined) {
      locations = getGroupLocations(group);
      cache.set(group, locations);
    }
    return locations;
  };
}

function hasTruncatedGroups(
  groups: readonly IssueGroup[],
  detailLimit: number,
  getLocations: (group: IssueGroup) => readonly string[],
): boolean {
  return groups.some((group) => {
    if (group.issues.length > 1 && group.issues.length > detailLimit) {
      return true;
    }
    const firstIssue = group.issues.length === 1 ? group.issues[0] : undefined;
    const singleIssueDetails =
      firstIssue === undefined
        ? 0
        : (firstIssue.detailLines?.length ?? 0) +
          (firstIssue.evidence?.reduce(
            (count, evidence) => count + (evidence.lines?.length ?? 0),
            0,
          ) ?? 0);
    return (
      singleIssueDetails > detailLimit ||
      group.issues.some(
        (issue) =>
          isStructuredGraphPrepareIssue(issue) &&
          (issue.detailLines?.length ?? 0) > 0,
      ) ||
      getLocations(group).length > detailLimit
    );
  });
}

function createAffectedCountLine(options: {
  count: number;
  label: string;
  pluralValue: string;
  singular: string;
}): string {
  return `${options.label}: ${options.count} ${plural(
    options.count,
    options.singular,
    options.pluralValue,
  )}`;
}

function formatAffectedCount(options: {
  count: number;
  label: string;
  pluralValue: string;
  singular: string;
}): string | null {
  return options.count === 0 ? null : createAffectedCountLine(options);
}

function formatDetailHint(command: string | null): string | null {
  return command === null ? null : `Show all details: ${command}`;
}

function shouldShowDetailHint(options: {
  detailLimit: number;
  getLocations: (group: IssueGroup) => readonly string[];
  groups: readonly IssueGroup[];
  verbose: boolean;
}): boolean {
  return (
    !options.verbose &&
    hasTruncatedGroups(
      options.groups,
      options.detailLimit,
      options.getLocations,
    )
  );
}

function createDetailHint(options: {
  command: string | undefined;
  detailLimit: number;
  getLocations: (group: IssueGroup) => readonly string[];
  groups: readonly IssueGroup[];
  verbose: boolean;
}): string | null {
  return shouldShowDetailHint(options)
    ? formatDetailHint(createVerboseCommand(options.command))
    : null;
}

function compactOptionalLines(lines: readonly (string | null)[]): string[] {
  return lines.filter((line): line is string => line !== null);
}

function createSummaryLines(options: {
  command: string | undefined;
  detailLimit: number;
  getLocations: (group: IssueGroup) => readonly string[];
  groups: readonly IssueGroup[];
  issues: CheckIssueHumanReportOptions['issues'];
  verbose: boolean;
}): string[] {
  const packageCount = uniqueCount(
    options.issues,
    (issue) => issue.packageName,
  );
  const scopeCount = uniqueCount(options.issues, (issue) => issue.scope);
  const taskCounts = countDefinedBy(options.issues, (issue) => issue.task);
  const ruleCounts = countDefinedBy(options.issues, (issue) => issue.code);
  return compactOptionalLines([
    `Found ${options.issues.length} ${plural(
      options.issues.length,
      'check issue',
      'check issues',
    )}.`,
    `Failed task: ${formatTopCounts(taskCounts, 3)}`,
    formatAffectedCount({
      count: packageCount,
      label: 'Affected packages',
      pluralValue: 'packages',
      singular: 'package',
    }),
    formatAffectedCount({
      count: scopeCount,
      label: 'Affected scopes',
      pluralValue: 'scopes',
      singular: 'scope',
    }),
    `Top rules: ${formatTopCounts(ruleCounts, 5)}`,
    createDetailHint(options),
  ]);
}

function formatEmptyReport(options: CheckIssueHumanReportOptions): string {
  return formatCheckSummaryBlock({
    color: options.color,
    lines: ['No check issues were reported.'],
    title: options.title,
  }).join('\n');
}

function getDetailLimit(value: number | undefined): number {
  return value === undefined ? DEFAULT_DETAIL_LIMIT : value;
}

function isGetVerbose(value: boolean | undefined): boolean {
  return value === true;
}

function formatGroupBlock(options: {
  color: boolean;
  detailLimit: number;
  getLocations: (group: IssueGroup) => readonly string[];
  group: IssueGroup;
  verbose: boolean;
}): string[] {
  return [
    '',
    ...formatIssueBlock(
      formatIssueGroup(options.group, {
        detailLimit: options.detailLimit,
        getLocations: options.getLocations,
        verbose: options.verbose,
      }),
      { color: options.color, severity: options.group.severity },
    ),
  ];
}

function formatGroupBlocks(options: {
  color: boolean;
  detailLimit: number;
  getLocations: (group: IssueGroup) => readonly string[];
  groups: readonly IssueGroup[];
  verbose: boolean;
}): string[] {
  return options.groups.flatMap((group) =>
    formatGroupBlock({ ...options, group }),
  );
}

// Keep the invocation and grouping keys intact. Graph failures carry the
// diagnostic both as the reason and in the original tool report.
function standaloneGroup(group: IssueGroup): IssueGroup {
  const [issue] = group.issues;
  if (group.issues.length !== 1 || !issue?.detailLines?.length) return group;
  if (group.code === LIMINA_CHECK_ISSUE_CODES.graphCheckFailed) {
    const message = issue.detailLines.join('\n');
    if (group.reason === `${group.title}: ${message}.`) {
      return {
        ...group,
        reason: message.trimEnd(),
        issues: [{ ...issue, detailLines: undefined }],
      };
    }
  }
  if (group.code !== LIMINA_CHECK_ISSUE_CODES.graphPrepareFailed) return group;
  const detailLines = issue.detailLines.filter(
    (line) => line.trimStart() !== `reason: ${group.reason}`,
  );
  return { ...group, issues: [{ ...issue, detailLines }] };
}

export function formatCheckIssueDetails(
  options: Omit<CheckIssueHumanReportOptions, 'title'>,
): string {
  const getLocations = createGroupLocationsMemo();
  const details = {
    color: options.color,
    command: options.command,
    detailLimit: getDetailLimit(options.detailLimit),
    getLocations,
    groups: groupIssues(options.issues).map(standaloneGroup),
    verbose: isGetVerbose(options.verbose),
  };
  return [createDetailHint(details), ...formatGroupBlocks(details)]
    .join('\n')
    .trim();
}

function formatNonEmptyReport(
  options: CheckIssueHumanReportOptions,
  issues: CheckIssueHumanReportOptions['issues'],
): string {
  const detailLimit = getDetailLimit(options.detailLimit);
  const isVerbose = isGetVerbose(options.verbose);
  const groups = groupIssues(issues);
  const getLocations = createGroupLocationsMemo();
  const summaryLines = createSummaryLines({
    command: options.command,
    detailLimit,
    getLocations,
    groups,
    issues,
    verbose: isVerbose,
  });
  return [
    ...formatCheckSummaryBlock({
      color: options.color,
      lines: summaryLines,
      title: options.title,
    }),
    ...formatGroupBlocks({
      color: options.color,
      detailLimit,
      getLocations,
      groups,
      verbose: isVerbose,
    }),
  ].join('\n');
}

export function formatCheckIssueHumanReport(
  options: CheckIssueHumanReportOptions,
): string {
  const issues = [...options.issues];
  return issues.length === 0
    ? formatEmptyReport(options)
    : formatNonEmptyReport(options, issues);
}
