import type { ResolvedLiminaConfig } from '#config/runner';
import { normalizeSlashes, toRelativePath } from '#utils/path';
import { plural } from '#utils/reporting';
import path from 'pathe';
import { createVerboseCommand } from './filters';
import type {
  SourceIssueReportOptions,
  SourceUnusedModuleIssue,
  SourceUnusedWorkspaceDependencyIssue,
} from './types';
import { SOURCE_ISSUE_CODES } from './types';

const DEFAULT_DETAIL_LIMIT = 5;

function formatFixSteps(steps: readonly string[] = []): string[] {
  return steps.map((step, index) => `  ${index + 1}. ${step}`);
}

function formatUnusedGroupHeader(options: {
  config: ResolvedLiminaConfig;
  firstIssue:
    | SourceUnusedModuleIssue
    | SourceUnusedWorkspaceDependencyIssue
    | undefined;
  reason: string;
  rule: string;
}): string[] {
  if (options.firstIssue === undefined) return [];
  return [
    options.firstIssue.ownerName ??
      toRelativePath(
        options.config.rootDir,
        options.firstIssue.packageJsonPath,
      ),
    `package manifest: ${toRelativePath(
      options.config.rootDir,
      options.firstIssue.packageJsonPath,
    )}`,
    `rule: ${options.rule}`,
    '',
    'reason:',
    `  ${options.reason}`,
    '',
    'suggested fixes:',
    ...formatFixSteps(options.firstIssue.fixSteps),
  ];
}

function formatUnusedModuleGroupHeader(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedModuleIssue[];
}): string[] {
  return formatUnusedGroupHeader({
    config: options.config,
    firstIssue: options.group[0],
    reason:
      'Owner-governed source modules must be reachable from package entries, binaries, scripts, or Knip plugin entries.',
    rule: SOURCE_ISSUE_CODES.unusedModule,
  });
}

function formatRemainingItems(options: {
  count: number;
  noun: string;
  report: SourceIssueReportOptions;
}): string[] {
  if (options.count === 0) return [];
  return [
    `  ... ${options.count} more`,
    '',
    `Show all ${options.noun}:`,
    `  ${createVerboseCommand(options.report)}`,
  ];
}

function formatDefaultUnusedModuleGroup(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedModuleIssue[];
  report: SourceIssueReportOptions;
}): string[] {
  const visibleFiles = options.group.slice(0, DEFAULT_DETAIL_LIMIT);
  return [
    ...formatUnusedModuleGroupHeader(options),
    '',
    'files:',
    ...visibleFiles.map(
      (issue) =>
        `  - ${toRelativePath(options.config.rootDir, issue.filePath)}`,
    ),
    ...formatRemainingItems({
      count: options.group.length - visibleFiles.length,
      noun: 'files',
      report: options.report,
    }),
  ];
}

export function formatUnusedDependencyGroup(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedWorkspaceDependencyIssue[];
  report: SourceIssueReportOptions;
}): string[] {
  const visibleIssues =
    options.report.verbose === true
      ? options.group
      : options.group.slice(0, DEFAULT_DETAIL_LIMIT);
  return [
    ...formatUnusedGroupHeader({
      config: options.config,
      firstIssue: options.group[0],
      reason:
        'Workspace package dependencies must be reachable from package entries, binaries, scripts, or explicitly ignored when usage is not visible to Knip analysis.',
      rule: SOURCE_ISSUE_CODES.unusedWorkspaceDependency,
    }),
    '',
    'dependencies:',
    ...visibleIssues.flatMap((issue) => [
      `  - ${issue.dependencyName}`,
      `    section: ${issue.sectionName}`,
      `    specifier: ${issue.specifier}`,
    ]),
    ...formatRemainingItems({
      count: options.group.length - visibleIssues.length,
      noun: 'dependencies',
      report: options.report,
    }),
  ];
}

function getIssueOwnerScope(issue: SourceUnusedModuleIssue): string {
  const ownerRelativeFile = normalizeSlashes(
    toRelativePath(issue.ownerDirectory, issue.filePath),
  );
  const directory = path.posix.dirname(ownerRelativeFile);
  return directory === '.' ? '<package root>' : directory;
}

function getOrCreateScopeGroup(
  groups: Map<string, SourceUnusedModuleIssue[]>,
  scope: string,
): SourceUnusedModuleIssue[] {
  const existing = groups.get(scope);
  if (existing !== undefined) return existing;
  const created: SourceUnusedModuleIssue[] = [];
  groups.set(scope, created);
  return created;
}

function compareIssues(
  left: SourceUnusedModuleIssue,
  right: SourceUnusedModuleIssue,
): number {
  return left.filePath.localeCompare(right.filePath);
}

function groupIssuesByOwnerScope(
  issues: readonly SourceUnusedModuleIssue[],
): Map<string, SourceUnusedModuleIssue[]> {
  const groups = new Map<string, SourceUnusedModuleIssue[]>();
  for (const issue of issues) {
    getOrCreateScopeGroup(groups, getIssueOwnerScope(issue)).push(issue);
  }
  for (const group of groups.values()) group.sort(compareIssues);
  return new Map(
    [...groups].sort(([left], [right]) => left.localeCompare(right)),
  );
}

function formatScopeGroup(options: {
  config: ResolvedLiminaConfig;
  issues: readonly SourceUnusedModuleIssue[];
  scope: string;
}): string[] {
  return [
    `  ${options.scope}  ${options.issues.length} ${plural(
      options.issues.length,
      'file',
      'files',
    )}`,
    ...options.issues.map(
      (issue) =>
        `    - ${toRelativePath(options.config.rootDir, issue.filePath)}`,
    ),
  ];
}

function formatScopeGroups(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedModuleIssue[];
}): string[] {
  const groups = [...groupIssuesByOwnerScope(options.group)];
  return groups.flatMap(([scope, issues], index) => [
    ...formatScopeGroup({ config: options.config, issues, scope }),
    ...(index === groups.length - 1 ? [] : ['']),
  ]);
}

function formatVerboseUnusedModuleGroup(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedModuleIssue[];
}): string[] {
  return [
    ...formatUnusedModuleGroupHeader(options),
    '',
    'files by scope:',
    '',
    ...formatScopeGroups(options),
  ];
}

export function formatUnusedModuleGroup(options: {
  config: ResolvedLiminaConfig;
  group: readonly SourceUnusedModuleIssue[];
  report: SourceIssueReportOptions;
}): string[] {
  return options.report.verbose === true
    ? formatVerboseUnusedModuleGroup(options)
    : formatDefaultUnusedModuleGroup(options);
}
