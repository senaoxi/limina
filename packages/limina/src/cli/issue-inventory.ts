import { isLiminaCheckIssueCode } from '../check-reporting/codes';
import {
  type CheckIssueInventoryPresentationOptions,
  DEFAULT_PRIMARY_BLOCKER_LIMIT,
  DEFAULT_VISIBLE_ISSUE_LIMIT,
  type InventoryGlobalCommandContext,
} from '../check-reporting/inventory-presentation';
import type {
  CheckIssueInventoryFilters,
  CheckIssueInventoryFormat,
} from '../check-reporting/snapshot';
import type { CheckFlags, GlobalFlags } from './types';

const INVENTORY_FORMATS = new Set<string>(['human', 'json', 'ndjson']);

export function createGlobalQueryContext(
  flags: GlobalFlags,
  configPath: string | undefined,
): InventoryGlobalCommandContext {
  return {
    ...(flags.configLoader !== undefined && {
      configLoader: flags.configLoader,
    }),
    ...(configPath !== undefined && { configPath }),
    ...(flags.mode !== undefined && { mode: flags.mode }),
  };
}

function hasInventoryFilterValues(
  filters: CheckIssueInventoryFilters,
): boolean {
  return Object.values(filters).some(
    (values) => values !== undefined && values.length > 0,
  );
}

export function assertKnownCheckRuleCodes(rules: string[] | undefined): void {
  if (rules === undefined) return;
  const unknown = rules.filter((rule) => !isLiminaCheckIssueCode(rule));
  if (unknown.length === 0) return;
  const label = unknown.length > 1 ? 'codes' : 'code';
  const quoted = unknown.map((rule) => `"${rule}"`).join(', ');
  throw new Error(
    [
      `Unknown check --rule ${label} ${quoted}.`,
      'Run `limina check --issues --rule --help` to see supported rule codes.',
    ].join('\n'),
  );
}

function hasInventoryFormat(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

export function parseIssueInventoryFormat(
  value: string | undefined,
): CheckIssueInventoryFormat | undefined {
  if (!hasInventoryFormat(value)) return undefined;
  if (INVENTORY_FORMATS.has(value)) return value as CheckIssueInventoryFormat;
  throw new Error(
    `Invalid check --issues --format "${value}". Expected one of: human, json, ndjson.`,
  );
}

function createInventoryLimitError(value: string): Error {
  return new Error(
    `Invalid check --issues --limit "${value}". Expected a positive integer or "all".`,
  );
}

export function parseIssueInventoryLimit(
  value: number | string | undefined,
): number | null {
  if (value === undefined) return DEFAULT_VISIBLE_ISSUE_LIMIT;
  const raw = String(value);
  if (raw === 'all') return null;
  if (!/^\d+$/u.test(raw)) throw createInventoryLimitError(raw);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw createInventoryLimitError(raw);
  return parsed;
}

export function assertHumanIssueInventoryLimit(options: {
  format: CheckIssueInventoryFormat;
  limitExplicit: boolean;
}): void {
  if (!options.limitExplicit || options.format === 'human') return;
  throw new Error(
    '`limina check --issues --limit` is only available with --format human.',
  );
}

export function resolveIssueInventoryPresentation(options: {
  filters: CheckIssueInventoryFilters;
  hasInvocation: boolean;
  limit: number | null;
  limitExplicit: boolean;
  verbose: boolean;
}): CheckIssueInventoryPresentationOptions {
  const isSelected =
    options.hasInvocation || hasInventoryFilterValues(options.filters);
  return {
    maxIssues: options.limit,
    maxPrimaryBlockers: DEFAULT_PRIMARY_BLOCKER_LIMIT,
    view: options.verbose
      ? 'detailed'
      : isSelected || options.limitExplicit
        ? 'compact'
        : 'summary',
  };
}

function hasIssueOnlyFlags(flags: CheckFlags): boolean {
  return [
    flags.task,
    flags.checker,
    flags.format,
    flags.invocation,
    flags.limit,
  ].some((value) => value !== undefined);
}

export function assertStandaloneIssuesFlag(
  pipeline: string | undefined,
  flags: CheckFlags,
): void {
  if (pipeline !== undefined && flags.issues === true) {
    throw new Error('`limina check --issues` does not accept a pipeline name.');
  }
  if (flags.issues === true || !hasIssueOnlyFlags(flags)) return;
  throw new Error(
    '`limina check --task`, `--checker`, `--format`, `--invocation`, and `--limit` require --issues.',
  );
}
