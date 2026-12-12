import type { LiminaCheckIssue, LiminaCheckIssueSeverity } from '../snapshot';
import {
  compareCanonicalIssues,
  compareCodeUnits,
  createRootCauseKey,
  getHighestSeverity,
  getIssueSeverityRank,
} from './location';

interface PackageCursor {
  issues: LiminaCheckIssue[];
  index: number;
}

interface RootCauseCursor {
  key: string;
  packages: PackageCursor[];
  nextPackage: number;
  representative: LiminaCheckIssue;
  severity: LiminaCheckIssueSeverity | undefined;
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
  issues: readonly LiminaCheckIssue[],
): RootCauseCursor {
  const byPackage = Map.groupBy(issues, (issue) => issue.packageName);
  const packages = [...byPackage]
    .sort(([left], [right]) => comparePackageNames(left, right))
    .map(([, group]) => ({
      issues: group.sort(compareCanonicalIssues),
      index: 0,
    }));
  return {
    key,
    packages,
    nextPackage: 0,
    representative: [...issues].sort(compareCanonicalIssues)[0]!,
    severity: getHighestSeverity(issues),
  };
}

function compareRootCauses(
  left: RootCauseCursor,
  right: RootCauseCursor,
): number {
  return (
    getIssueSeverityRank(right.severity) -
      getIssueSeverityRank(left.severity) ||
    compareCanonicalIssues(left.representative, right.representative) ||
    compareCodeUnits(left.key, right.key)
  );
}

function takeNextRootCauseIssue(
  cursor: RootCauseCursor,
): LiminaCheckIssue | undefined {
  const count = cursor.packages.length;
  for (let attempt = 0; attempt < count; attempt += 1) {
    const current = cursor.packages[cursor.nextPackage]!;
    cursor.nextPackage = (cursor.nextPackage + 1) % count;
    if (current.index >= current.issues.length) continue;
    const issue = current.issues[current.index];
    current.index += 1;
    return issue;
  }
  return undefined;
}

export function selectInventoryIssues(
  issues: readonly LiminaCheckIssue[],
  maxIssues: number | null,
): LiminaCheckIssue[] {
  const limit = maxIssues ?? issues.length;
  if (limit <= 0) return [];
  const cursors = [...Map.groupBy(issues, createRootCauseKey)]
    .map(([key, group]) => createRootCauseCursor(key, group))
    .sort(compareRootCauses);
  const selected: LiminaCheckIssue[] = [];
  while (selected.length < limit) {
    const before = selected.length;
    for (const cursor of cursors) {
      const issue = takeNextRootCauseIssue(cursor);
      if (issue !== undefined) selected.push(issue);
      if (selected.length >= limit) return selected;
    }
    if (selected.length === before) break;
  }
  return selected;
}
