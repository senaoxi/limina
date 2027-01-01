import {
  type CompiledPathFilter,
  compileFileFilters,
  compileScopeFilters,
} from '../../path-filters';
import type { CheckIssueInventoryFilters, LiminaCheckIssue } from '../types';

export function normalizeFilterValues(
  values: readonly string[] | undefined,
): string[] {
  return (values ?? []).map((value) => value.trim()).filter(Boolean);
}

const TASK_FILTER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'checker:check': ['checker:build', 'checker:typecheck'],
};

export function expandTaskFilterValues(
  values: readonly string[] | undefined,
): string[] {
  const expanded: string[] = [];
  for (const value of normalizeFilterValues(values)) {
    const aliasTargets = TASK_FILTER_ALIASES[value];
    if (aliasTargets === undefined) {
      expanded.push(value);
    } else {
      expanded.push(value, ...aliasTargets);
    }
  }
  return expanded;
}

interface CompiledInventoryFilters {
  checkers: ReadonlySet<string> | undefined;
  files: CompiledPathFilter | undefined;
  packages: ReadonlySet<string> | undefined;
  rules: ReadonlySet<string> | undefined;
  scopes: CompiledPathFilter | undefined;
  tasks: ReadonlySet<string> | undefined;
}

function toOptionalSet(values: readonly string[]): Set<string> | undefined {
  return values.length === 0 ? undefined : new Set(values);
}

function compileInventoryFilters(
  filters: CheckIssueInventoryFilters,
  rootDirectory: string | undefined,
): CompiledInventoryFilters {
  const files = normalizeFilterValues(filters.files);
  const scopes = normalizeFilterValues(filters.scopes);
  return {
    checkers: toOptionalSet(normalizeFilterValues(filters.checkerNames)),
    files:
      files.length === 0 ? undefined : compileFileFilters(files, rootDirectory),
    packages: toOptionalSet(normalizeFilterValues(filters.packageNames)),
    rules: toOptionalSet(normalizeFilterValues(filters.rules)),
    scopes:
      scopes.length === 0
        ? undefined
        : compileScopeFilters(scopes, rootDirectory),
    tasks: toOptionalSet(expandTaskFilterValues(filters.tasks)),
  };
}

function isIssueMatchesPathFilter(
  issue: LiminaCheckIssue,
  filter: CompiledPathFilter,
): boolean {
  if (issue.filePath !== undefined && filter.matchesPath(issue.filePath)) {
    return true;
  }
  if (
    issue.packageManifestPath !== undefined &&
    filter.matchesPath(issue.packageManifestPath)
  ) {
    return true;
  }
  const locations = issue.locations;
  if (locations !== undefined) {
    for (const location of locations) {
      if (
        location.filePath !== undefined &&
        filter.matchesPath(location.filePath)
      ) {
        return true;
      }
      if (
        location.packageManifestPath !== undefined &&
        filter.matchesPath(location.packageManifestPath)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isIssueMatchesCompiledFilters(
  issue: LiminaCheckIssue,
  filters: CompiledInventoryFilters,
): boolean {
  return (
    (filters.tasks === undefined || filters.tasks.has(issue.task)) &&
    (filters.rules === undefined || filters.rules.has(issue.code)) &&
    (filters.packages === undefined ||
      (issue.packageName !== undefined &&
        filters.packages.has(issue.packageName))) &&
    (filters.checkers === undefined ||
      (issue.checkerName !== undefined &&
        filters.checkers.has(issue.checkerName))) &&
    (filters.files === undefined ||
      isIssueMatchesPathFilter(issue, filters.files)) &&
    (filters.scopes === undefined ||
      isIssueMatchesPathFilter(issue, filters.scopes))
  );
}

export function filterInventoryIssues(options: {
  filters: CheckIssueInventoryFilters;
  issues: readonly LiminaCheckIssue[];
  rootDir?: string;
}): LiminaCheckIssue[] {
  const compiled = compileInventoryFilters(options.filters, options.rootDir);
  if (
    compiled.tasks === undefined &&
    compiled.rules === undefined &&
    compiled.packages === undefined &&
    compiled.checkers === undefined &&
    compiled.files === undefined &&
    compiled.scopes === undefined
  ) {
    return [...options.issues];
  }
  const matched: LiminaCheckIssue[] = [];
  for (const issue of options.issues) {
    if (isIssueMatchesCompiledFilters(issue, compiled)) {
      matched.push(issue);
    }
  }
  return matched;
}
