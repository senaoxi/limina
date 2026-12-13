import { compareCodeUnits } from '#utils/collections';
import type {
  LiminaCheckIssue,
  LiminaCheckIssueLocation,
  LiminaCheckIssueSeverity,
} from '../snapshot';
import { createCanonicalIssueFingerprint } from './fingerprint';
import type { RootCauseTuple } from './types';

interface CanonicalLocationCandidate {
  display: string;
  key: string;
}

export { compareCodeUnits } from '#utils/collections';

export function getIssueSeverityRank(
  severity: LiminaCheckIssueSeverity | undefined,
): number {
  if (severity === 'warning') return 2;
  return severity === 'info' ? 1 : 3;
}

function createCanonicalLocationCandidate(
  location: LiminaCheckIssueLocation,
): CanonicalLocationCandidate | null {
  const {
    label = '',
    filePath = '',
    packageManifestPath = '',
    scope = '',
    line = null,
    column = null,
  } = location;
  const path = filePath || packageManifestPath;
  const value = path || scope;
  if (!value && !label) return null;
  const kind = filePath ? 0 : packageManifestPath ? 1 : scope ? 2 : 3;
  const position =
    path && line !== null
      ? `:${line}${column === null ? '' : `:${column}`}`
      : '';
  return {
    display: [label, `${value}${position}`].filter(Boolean).join(': '),
    key: JSON.stringify([kind, value, label, line, column]),
  };
}

function getCanonicalLocationCandidates(
  issue: LiminaCheckIssue,
): CanonicalLocationCandidate[] {
  const candidates: CanonicalLocationCandidate[] = [];
  const seenKeys = new Set<string>();
  function add(location: LiminaCheckIssueLocation): void {
    const candidate = createCanonicalLocationCandidate(location);
    if (candidate === null || seenKeys.has(candidate.key)) return;
    seenKeys.add(candidate.key);
    candidates.push(candidate);
  }
  if (issue.filePath !== undefined) add({ filePath: issue.filePath });
  if (issue.packageManifestPath !== undefined)
    add({ packageManifestPath: issue.packageManifestPath });
  if (issue.scope !== undefined) add({ scope: issue.scope });
  const locations = issue.locations ?? [];
  for (const location of locations) add(location);
  return candidates.sort((left, right) =>
    compareCodeUnits(left.key, right.key),
  );
}

export function getCanonicalIssueLocationKey(issue: LiminaCheckIssue): string {
  return getCanonicalLocationCandidates(issue)[0]?.key ?? '';
}

export function getCanonicalIssueLocation(
  issue: LiminaCheckIssue,
): string | undefined {
  return getCanonicalLocationCandidates(issue)[0]?.display;
}

export function getAllCanonicalIssueLocations(
  issue: LiminaCheckIssue,
): string[] {
  return getCanonicalLocationCandidates(issue).map(
    (candidate) => candidate.display,
  );
}

function addDefinedPath(paths: string[], value: string | undefined): void {
  if (value !== undefined) paths.push(value);
}

export function getAllIssueFilePaths(issue: LiminaCheckIssue): string[] {
  const paths: string[] = [];
  addDefinedPath(paths, issue.filePath);
  addDefinedPath(paths, issue.packageManifestPath);
  const locations = issue.locations ?? [];
  for (const location of locations) {
    addDefinedPath(paths, location.filePath);
    addDefinedPath(paths, location.packageManifestPath);
  }
  return paths;
}

export function compareCanonicalIssues(
  left: LiminaCheckIssue,
  right: LiminaCheckIssue,
): number {
  return (
    getIssueSeverityRank(right.severity) -
      getIssueSeverityRank(left.severity) ||
    compareCodeUnits(left.task, right.task) ||
    compareCodeUnits(left.code, right.code) ||
    compareCodeUnits(left.title, right.title) ||
    compareCodeUnits(left.packageName ?? '', right.packageName ?? '') ||
    compareCodeUnits(left.checkerName ?? '', right.checkerName ?? '') ||
    compareCodeUnits(left.tool ?? '', right.tool ?? '') ||
    compareCodeUnits(
      getCanonicalIssueLocationKey(left),
      getCanonicalIssueLocationKey(right),
    ) ||
    compareCodeUnits(left.id ?? '', right.id ?? '') ||
    compareCodeUnits(
      createCanonicalIssueFingerprint(left),
      createCanonicalIssueFingerprint(right),
    )
  );
}

export function createRootCauseTuple(issue: LiminaCheckIssue): RootCauseTuple {
  return [
    issue.task,
    issue.code,
    issue.title,
    issue.checkerName ?? '',
    issue.tool ?? '',
    issue.domain ?? '',
    issue.detector ?? '',
  ];
}

export function createRootCauseKey(issue: LiminaCheckIssue): string {
  return JSON.stringify(createRootCauseTuple(issue));
}

export function getHighestSeverity(
  issues: readonly LiminaCheckIssue[],
): LiminaCheckIssueSeverity | undefined {
  let highest: LiminaCheckIssueSeverity | undefined;
  let highestRank = -1;
  for (const issue of issues) {
    const rank = getIssueSeverityRank(issue.severity);
    if (rank <= highestRank) continue;
    highest = issue.severity;
    highestRank = rank;
  }
  return highest;
}
