import type { LiminaCheckIssue, LiminaCheckIssueSeverity } from '../snapshot';
import {
  compareCodeUnits,
  createCachedCanonicalIssueComparator,
  createRootCauseKey,
  getIssueSeverityRank,
} from './location';

type IssueComparator = (
  left: LiminaCheckIssue,
  right: LiminaCheckIssue,
) => number;

interface PackageCursor {
  index: number;
  issues: LiminaCheckIssue[];
  sorted: boolean;
}

interface RootCauseCursor {
  activePackages: PackageCursor[] | undefined;
  issues: LiminaCheckIssue[];
  key: string;
  nextPackages: PackageCursor[];
  packageIndex: number;
  remaining: number;
  representative: LiminaCheckIssue;
  severity: LiminaCheckIssueSeverity | undefined;
  severityRank: number;
}

function comparePackageNames(
  left: string | undefined,
  right: string | undefined,
): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  return right === undefined ? 1 : compareCodeUnits(left, right);
}

function createRootCauseCursor(
  key: string,
  issues: LiminaCheckIssue[],
  compareIssues: IssueComparator,
): RootCauseCursor {
  let representative = issues[0]!;
  let highestSeverity = representative.severity;
  let highestSeverityRank = getIssueSeverityRank(highestSeverity);

  for (let index = 1; index < issues.length; index += 1) {
    const candidate = issues[index]!;
    const rank = getIssueSeverityRank(candidate.severity);
    if (rank > highestSeverityRank) {
      highestSeverity = candidate.severity;
      highestSeverityRank = rank;
    }
    if (compareIssues(candidate, representative) < 0) {
      representative = candidate;
    }
  }

  return {
    activePackages: undefined,
    issues,
    key,
    nextPackages: [],
    packageIndex: 0,
    remaining: issues.length,
    representative,
    severity: highestSeverity,
    severityRank: highestSeverityRank,
  };
}

function initializePackages(cursor: RootCauseCursor): PackageCursor[] {
  const byPackage = new Map<string | undefined, LiminaCheckIssue[]>();
  for (const issue of cursor.issues) {
    const bucket = byPackage.get(issue.packageName);
    if (bucket === undefined) {
      byPackage.set(issue.packageName, [issue]);
    } else {
      bucket.push(issue);
    }
  }
  const packages = [...byPackage]
    .sort(([left], [right]) => comparePackageNames(left, right))
    .map(([, group]) => ({
      index: 0,
      issues: group,
      sorted: group.length <= 1,
    }));
  cursor.activePackages = packages;
  return packages;
}

function takeNextRootCauseIssue(
  cursor: RootCauseCursor,
  compareIssues: IssueComparator,
): LiminaCheckIssue | undefined {
  if (cursor.remaining <= 0) return undefined;
  let activePackages = cursor.activePackages ?? initializePackages(cursor);
  if (cursor.packageIndex >= activePackages.length) {
    activePackages = cursor.nextPackages;
    cursor.activePackages = activePackages;
    cursor.nextPackages = [];
    cursor.packageIndex = 0;
  }
  const current = activePackages[cursor.packageIndex];
  if (current === undefined) return undefined;
  cursor.packageIndex += 1;
  if (!current.sorted) {
    current.issues.sort(compareIssues);
    current.sorted = true;
  }
  const issue = current.issues[current.index]!;
  current.index += 1;
  cursor.remaining -= 1;
  if (current.index < current.issues.length) {
    cursor.nextPackages.push(current);
  }
  return issue;
}

export function selectInventoryIssues(
  issues: readonly LiminaCheckIssue[],
  maxIssues: number | null,
): LiminaCheckIssue[] {
  const limit = maxIssues ?? issues.length;
  if (limit <= 0 || issues.length === 0) return [];

  const compareIssues = createCachedCanonicalIssueComparator();
  const byRootCause = new Map<string, LiminaCheckIssue[]>();
  for (const issue of issues) {
    const key = createRootCauseKey(issue);
    const group = byRootCause.get(key);
    if (group === undefined) {
      byRootCause.set(key, [issue]);
    } else {
      group.push(issue);
    }
  }

  const cursors: RootCauseCursor[] = [];
  for (const [key, group] of byRootCause) {
    cursors.push(createRootCauseCursor(key, group, compareIssues));
  }
  cursors.sort(
    (left, right) =>
      right.severityRank - left.severityRank ||
      compareIssues(left.representative, right.representative) ||
      compareCodeUnits(left.key, right.key),
  );

  const selected: LiminaCheckIssue[] = [];
  let activeCursors = cursors;
  while (selected.length < limit && activeCursors.length > 0) {
    const nextCursors: RootCauseCursor[] = [];
    for (const cursor of activeCursors) {
      const issue = takeNextRootCauseIssue(cursor, compareIssues);
      if (issue === undefined) continue;
      selected.push(issue);
      if (selected.length >= limit) return selected;
      if (cursor.remaining > 0) {
        nextCursors.push(cursor);
      }
    }
    activeCursors = nextCursors;
  }
  return selected;
}
