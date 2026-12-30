import type { LiminaCheckIssue, LiminaCheckIssueSeverity } from '../snapshot';
import {
  compareCodeUnits,
  createCachedCanonicalIssueComparator,
  createRootCauseKey,
  getCanonicalIssueLocation,
  getIssueSeverityRank,
} from './location';
import {
  DEFAULT_PRIMARY_BLOCKER_LIMIT,
  type HumanCountEntry,
  type HumanPrimaryBlocker,
} from './types';

interface PrimaryBlockerCandidate {
  affectedFiles: number;
  affectedPackages: number;
  count: number;
  counts: Map<string, number>;
  key: string;
  representative: LiminaCheckIssue;
  severity: LiminaCheckIssueSeverity | undefined;
  severityRank: number;
}

function comparePackageCounts(
  left: HumanCountEntry,
  right: HumanCountEntry,
): number {
  return left.count === right.count
    ? compareCodeUnits(left.name, right.name)
    : right.count - left.count;
}

function addIssueFilePaths(files: Set<string>, issue: LiminaCheckIssue): void {
  if (issue.filePath !== undefined) files.add(issue.filePath);
  if (issue.packageManifestPath !== undefined) {
    files.add(issue.packageManifestPath);
  }
  const locations = issue.locations;
  if (locations !== undefined) {
    for (const location of locations) {
      if (location.filePath !== undefined) files.add(location.filePath);
      if (location.packageManifestPath !== undefined) {
        files.add(location.packageManifestPath);
      }
    }
  }
}

function createPrimaryBlockerCandidate(
  key: string,
  issues: readonly LiminaCheckIssue[],
  compareIssues: (left: LiminaCheckIssue, right: LiminaCheckIssue) => number,
): PrimaryBlockerCandidate {
  const files = new Set<string>();
  const counts = new Map<string, number>();
  let representative = issues[0]!;
  let highestSeverity = representative.severity;
  let highestSeverityRank = getIssueSeverityRank(highestSeverity);

  let isFirst = true;
  for (const issue of issues) {
    addIssueFilePaths(files, issue);
    const name = issue.packageName;
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (isFirst) {
      isFirst = false;
      continue;
    }
    const rank = getIssueSeverityRank(issue.severity);
    if (rank > highestSeverityRank) {
      highestSeverity = issue.severity;
      highestSeverityRank = rank;
    }
    if (compareIssues(issue, representative) < 0) {
      representative = issue;
    }
  }

  return {
    affectedFiles: files.size,
    affectedPackages: counts.size,
    count: issues.length,
    counts,
    key,
    representative,
    severity: highestSeverity,
    severityRank: highestSeverityRank,
  };
}

function materializePrimaryBlocker(
  candidate: PrimaryBlockerCandidate,
): HumanPrimaryBlocker {
  const { representative } = candidate;
  const packages = [...candidate.counts]
    .map(([name, count]) => ({ count, name }))
    .sort(comparePackageCounts);
  return {
    affectedFiles: candidate.affectedFiles,
    affectedPackages: candidate.affectedPackages,
    checkerName: representative.checkerName,
    code: representative.code,
    count: candidate.count,
    detector: representative.detector,
    domain: representative.domain,
    packages,
    representative,
    representativeLocation: getCanonicalIssueLocation(representative),
    severity: candidate.severity,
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
  const cappedLimit = Math.max(0, limit);
  if (cappedLimit === 0 || issues.length === 0) return [];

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

  const candidates: PrimaryBlockerCandidate[] = [];
  for (const [key, group] of byRootCause) {
    candidates.push(createPrimaryBlockerCandidate(key, group, compareIssues));
  }
  candidates.sort(
    (left, right) =>
      right.severityRank - left.severityRank ||
      right.count - left.count ||
      right.affectedPackages - left.affectedPackages ||
      right.affectedFiles - left.affectedFiles ||
      compareIssues(left.representative, right.representative) ||
      compareCodeUnits(left.key, right.key),
  );

  return candidates.slice(0, cappedLimit).map(materializePrimaryBlocker);
}
