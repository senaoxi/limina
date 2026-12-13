import type { LiminaCheckIssue } from '../snapshot';
import {
  compareCanonicalIssues,
  compareCodeUnits,
  createRootCauseKey,
  getAllIssueFilePaths,
  getCanonicalIssueLocation,
  getHighestSeverity,
  getIssueSeverityRank,
} from './location';
import {
  DEFAULT_PRIMARY_BLOCKER_LIMIT,
  type HumanCountEntry,
  type HumanPrimaryBlocker,
} from './types';

function compareHumanPrimaryBlockers(
  left: HumanPrimaryBlocker,
  right: HumanPrimaryBlocker,
): number {
  return (
    getIssueSeverityRank(right.severity) -
      getIssueSeverityRank(left.severity) ||
    right.count - left.count ||
    right.affectedPackages - left.affectedPackages ||
    right.affectedFiles - left.affectedFiles ||
    compareCanonicalIssues(left.representative, right.representative) ||
    compareCodeUnits(
      createRootCauseKey(left.representative),
      createRootCauseKey(right.representative),
    )
  );
}

function comparePackageCounts(
  left: HumanCountEntry,
  right: HumanCountEntry,
): number {
  return left.count === right.count
    ? compareCodeUnits(left.name, right.name)
    : right.count - left.count;
}

function createPrimaryBlocker(
  issues: readonly LiminaCheckIssue[],
): HumanPrimaryBlocker {
  const files = new Set<string>();
  const counts = new Map<string, number>();
  for (const issue of issues) {
    for (const file of getAllIssueFilePaths(issue)) files.add(file);
    const name = issue.packageName;
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const representative = [...issues].sort(compareCanonicalIssues)[0]!;
  const packages = [...counts]
    .map(([name, count]) => ({ count, name }))
    .sort(comparePackageCounts);
  return {
    affectedFiles: files.size,
    affectedPackages: packages.length,
    checkerName: representative.checkerName,
    code: representative.code,
    count: issues.length,
    detector: representative.detector,
    domain: representative.domain,
    packages,
    representative,
    representativeLocation: getCanonicalIssueLocation(representative),
    severity: getHighestSeverity(issues),
    summary: representative.summary ?? representative.reason,
    task: representative.task,
    title: representative.title,
    tool: representative.tool,
  };
}

export function selectHumanPrimaryBlockers(
  issues: readonly LiminaCheckIssue[],
  limit: number = DEFAULT_PRIMARY_BLOCKER_LIMIT,
): HumanPrimaryBlocker[] {
  return Map.groupBy(issues, createRootCauseKey)
    .values()
    .map(createPrimaryBlocker)
    .toArray()
    .sort(compareHumanPrimaryBlockers)
    .slice(0, Math.max(0, limit));
}
