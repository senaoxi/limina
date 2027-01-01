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

function isPlainJsonString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index)!;
    if (code > 0xff_ff) {
      index += 1;
      continue;
    }
    if (
      code === 0x22 ||
      code === 0x5c ||
      code < 0x20 ||
      (code >= 0xd8_00 && code <= 0xdf_ff)
    ) {
      return false;
    }
  }
  return true;
}

function quoteJsonString(value: string): string {
  return isPlainJsonString(value) ? `"${value}"` : JSON.stringify(value);
}

function formatJsonNumberOrNull(value: number | null): string {
  return value !== null && Number.isFinite(value) ? String(value) : 'null';
}

function formatCanonicalLocationKey(
  kind: number,
  value: string,
  label: string,
  line: number | null,
  column: number | null,
): string {
  return `[${kind},${quoteJsonString(value)},${quoteJsonString(label)},${formatJsonNumberOrNull(line)},${formatJsonNumberOrNull(column)}]`;
}

function formatLocationDisplay(
  label: string,
  value: string,
  hasPath: boolean,
  line: number | null,
  column: number | null,
): string {
  const position =
    hasPath && line !== null
      ? `:${line}${column === null ? '' : `:${column}`}`
      : '';
  const body = `${value}${position}`;
  if (!label) return body;
  return body ? `${label}: ${body}` : label;
}

function createCanonicalLocationCandidate(
  location: LiminaCheckIssueLocation,
): CanonicalLocationCandidate | null {
  const label = location.label ?? '';
  const filePath = location.filePath ?? '';
  const packageManifestPath = location.packageManifestPath ?? '';
  const scope = location.scope ?? '';
  const line = location.line ?? null;
  const column = location.column ?? null;
  const path = filePath || packageManifestPath;
  const value = path || scope;
  if (!value && !label) return null;
  const kind = filePath ? 0 : packageManifestPath ? 1 : scope ? 2 : 3;
  return {
    display: formatLocationDisplay(label, value, path.length > 0, line, column),
    key: formatCanonicalLocationKey(kind, value, label, line, column),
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

function getMinCanonicalLocationCandidate(
  issue: LiminaCheckIssue,
  isIncludeDisplay: boolean,
): CanonicalLocationCandidate | null {
  let bestKind = 4;
  let bestKey = '';
  let bestDisplay = '';

  const consider = (
    kind: number,
    value: string,
    label: string,
    hasPath: boolean,
    line: number | null,
    column: number | null,
  ): void => {
    if (kind > bestKind) return;
    const key = formatCanonicalLocationKey(kind, value, label, line, column);
    if (bestKind !== 4 && compareCodeUnits(key, bestKey) >= 0) return;
    bestKind = kind;
    bestKey = key;
    if (isIncludeDisplay) {
      bestDisplay = formatLocationDisplay(label, value, hasPath, line, column);
    }
  };

  if (issue.filePath) {
    consider(0, issue.filePath, '', true, null, null);
  }
  if (issue.packageManifestPath && bestKind >= 1) {
    consider(1, issue.packageManifestPath, '', true, null, null);
  }
  if (issue.scope && bestKind >= 2) {
    consider(2, issue.scope, '', false, null, null);
  }
  const locations = issue.locations;
  if (locations !== undefined) {
    for (const location of locations) {
      const filePath = location.filePath ?? '';
      const packageManifestPath = location.packageManifestPath ?? '';
      const scope = location.scope ?? '';
      const label = location.label ?? '';
      const path = filePath || packageManifestPath;
      const value = path || scope;
      if (!value && !label) continue;
      const kind = filePath ? 0 : packageManifestPath ? 1 : scope ? 2 : 3;
      if (kind > bestKind) continue;
      consider(
        kind,
        value,
        label,
        path.length > 0,
        location.line ?? null,
        location.column ?? null,
      );
    }
  }

  return bestKind === 4 ? null : { display: bestDisplay, key: bestKey };
}

export function getCanonicalIssueLocationKey(issue: LiminaCheckIssue): string {
  return getMinCanonicalLocationCandidate(issue, false)?.key ?? '';
}

export function getCanonicalIssueLocation(
  issue: LiminaCheckIssue,
): string | undefined {
  return getMinCanonicalLocationCandidate(issue, true)?.display;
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

export function compareCanonicalIssuesWithCache(
  left: LiminaCheckIssue,
  right: LiminaCheckIssue,
  locationKeys: Map<LiminaCheckIssue, string>,
  fingerprints: Map<LiminaCheckIssue, string>,
): number {
  const baseOrder =
    getIssueSeverityRank(right.severity) -
      getIssueSeverityRank(left.severity) ||
    compareCodeUnits(left.task, right.task) ||
    compareCodeUnits(left.code, right.code) ||
    compareCodeUnits(left.title, right.title) ||
    compareCodeUnits(left.packageName ?? '', right.packageName ?? '') ||
    compareCodeUnits(left.checkerName ?? '', right.checkerName ?? '') ||
    compareCodeUnits(left.tool ?? '', right.tool ?? '');
  if (baseOrder !== 0) return baseOrder;

  let leftLocationKey = locationKeys.get(left);
  if (leftLocationKey === undefined) {
    leftLocationKey = getCanonicalIssueLocationKey(left);
    locationKeys.set(left, leftLocationKey);
  }
  let rightLocationKey = locationKeys.get(right);
  if (rightLocationKey === undefined) {
    rightLocationKey = getCanonicalIssueLocationKey(right);
    locationKeys.set(right, rightLocationKey);
  }
  const locationOrder =
    compareCodeUnits(leftLocationKey, rightLocationKey) ||
    compareCodeUnits(left.id ?? '', right.id ?? '');
  if (locationOrder !== 0) return locationOrder;

  let leftFingerprint = fingerprints.get(left);
  if (leftFingerprint === undefined) {
    leftFingerprint = createCanonicalIssueFingerprint(left);
    fingerprints.set(left, leftFingerprint);
  }
  let rightFingerprint = fingerprints.get(right);
  if (rightFingerprint === undefined) {
    rightFingerprint = createCanonicalIssueFingerprint(right);
    fingerprints.set(right, rightFingerprint);
  }
  return compareCodeUnits(leftFingerprint, rightFingerprint);
}

export function createCachedCanonicalIssueComparator(): (
  left: LiminaCheckIssue,
  right: LiminaCheckIssue,
) => number {
  const locationKeys = new Map<LiminaCheckIssue, string>();
  const fingerprints = new Map<LiminaCheckIssue, string>();
  return (left, right) =>
    compareCanonicalIssuesWithCache(left, right, locationKeys, fingerprints);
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
  return `[${quoteJsonString(issue.task)},${quoteJsonString(issue.code)},${quoteJsonString(issue.title)},${quoteJsonString(issue.checkerName ?? '')},${quoteJsonString(issue.tool ?? '')},${quoteJsonString(issue.domain ?? '')},${quoteJsonString(issue.detector ?? '')}]`;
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
