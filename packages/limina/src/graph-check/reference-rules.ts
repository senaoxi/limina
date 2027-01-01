import type { ResolvedLiminaConfig } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { isNonEmptyString, isPlainRecord } from '#utils/values';
import type { GraphFinding } from './findings';
import { addRuleEntryValueConfigFinding } from './rule-findings';
import {
  matchSourceConfigPattern,
  type NormalizationState,
  type SourceConfigUniverse,
} from './rule-normalization-shared';
import type {
  GraphRuleReference,
  GraphRuleReferenceAllow,
  GraphRuleReferenceDeny,
  NormalizedGraphRules,
} from './rule-types';

export interface AddNormalizedRuleReferenceOptions {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  entry: unknown;
  findings: GraphFinding[];
  index: number;
  patterns?: string[];
  refs: Map<string, GraphRuleReference>;
  ruleField: string;
  ruleId: string;
  ruleKind: 'allow' | 'deny';
  universe: SourceConfigUniverse;
  onUnmatched?: NormalizationState['onUnmatched'];
}

interface ParsedRuleReferenceEntry {
  pathValue: string;
  reasonValue: string;
}

function getReferenceField(options: AddNormalizedRuleReferenceOptions): string {
  return `${options.ruleField}.${options.ruleKind}.refs[${options.index}]`;
}

function parseRuleReferenceRecord(options: {
  field: string;
  normalizedOptions: AddNormalizedRuleReferenceOptions;
  record: Record<string, unknown>;
}): ParsedRuleReferenceEntry | null {
  const pathValue = options.record.path;
  if (!isNonEmptyString(pathValue)) {
    addRuleEntryValueConfigFinding({
      config: options.normalizedOptions.config,
      field: `${options.field}.path`,
      findings: options.normalizedOptions.findings,
      reason: `${options.normalizedOptions.ruleKind}.refs path is required and must be a non-empty string.`,
      value: pathValue,
    });
    return null;
  }
  const reasonValue = options.record.reason;
  if (!isNonEmptyString(reasonValue)) {
    addRuleEntryValueConfigFinding({
      config: options.normalizedOptions.config,
      field: `${options.field}.reason`,
      findings: options.normalizedOptions.findings,
      reason: `${options.normalizedOptions.ruleKind}.refs reason is required and must be a non-empty string.`,
      value: reasonValue,
    });
    return null;
  }
  return { pathValue, reasonValue };
}

function parseRuleReferenceEntry(
  options: AddNormalizedRuleReferenceOptions,
  field: string,
): ParsedRuleReferenceEntry | null {
  if (!isPlainRecord(options.entry)) {
    addRuleEntryValueConfigFinding({
      config: options.config,
      field,
      findings: options.findings,
      reason: `${options.ruleKind}.refs entries must be objects with non-empty path and reason fields.`,
      value: options.entry,
    });
    return null;
  }
  return parseRuleReferenceRecord({
    field,
    normalizedOptions: options,
    record: options.entry,
  });
}

export function addNormalizedRuleReference(
  options: AddNormalizedRuleReferenceOptions,
): void {
  const field = getReferenceField(options);
  const parsed = parseRuleReferenceEntry(options, field);
  if (parsed === null) {
    return;
  }
  const trimmedPattern = parsed.pathValue.trim();
  const resolution = matchSourceConfigPattern({
    allowRawProjectPaths: options.allowRawProjectPaths,
    config: options.config,
    field: `${field}.path`,
    findings: options.findings,
    rawPattern: parsed.pathValue,
    universe: options.universe,
    onUnmatched: options.onUnmatched,
  });
  if (!resolution.valid) return;
  options.patterns?.push(trimmedPattern);
  const reason = parsed.reasonValue.trim();
  for (const sourceConfigPath of resolution.matched) {
    options.refs.set(sourceConfigPath, {
      path: sourceConfigPath,
      pattern: trimmedPattern,
      reason,
      ruleId: options.ruleId,
    });
  }
}

function toCanonicalSource(
  rules: NormalizedGraphRules,
  configPath: string,
): string {
  const normalized = normalizeAbsolutePath(configPath);
  return rules.dtsToSource.get(normalized) ?? normalized;
}

/**
Evaluate all graph rules matching `fromConfigPath` against `targetProjectPath`.
Within a single rule, `deny.refs` takes precedence over `allow.refs`.
Across multiple rules matching `fromConfigPath`, all rules must pass (AND conjunction).
*/
export function getDeniedReferenceRules(
  rules: NormalizedGraphRules,
  fromConfigPath: string,
  targetProjectPath: string,
): GraphRuleReferenceDeny[] {
  const fromSource = toCanonicalSource(rules, fromConfigPath);
  const toSource = toCanonicalSource(rules, targetProjectPath);
  if (fromSource === toSource) return [];
  const violations: GraphRuleReferenceDeny[] = [];
  for (const rule of rules.rules) {
    if (!rule.fromSources.has(fromSource)) continue;
    const denied = rule.denyRefs.get(toSource);
    if (denied !== undefined) {
      violations.push({ ...denied, kind: 'denied' });
      continue;
    }
    if (rule.allowRefs === undefined || rule.allowRefs.has(toSource)) continue;
    const allowedPatterns = rule.allowPatterns ?? [];
    const reason =
      allowedPatterns.length === 0
        ? 'Reference is not allowed because allow.refs permits no targets.'
        : `Reference is not allowed by allow.refs (allowed: ${allowedPatterns.join(', ')}).`;
    violations.push({
      kind: 'not-allowed',
      path: toSource,
      pattern: allowedPatterns.join(', '),
      reason,
      ruleId: rule.id,
    });
  }
  return violations;
}

export function getDeniedReferenceRule(
  rules: NormalizedGraphRules,
  fromConfigPath: string,
  targetProjectPath: string,
): GraphRuleReferenceDeny | null {
  return (
    getDeniedReferenceRules(rules, fromConfigPath, targetProjectPath)[0] ?? null
  );
}

export function getAllowedReferenceRule(
  rules: NormalizedGraphRules,
  fromConfigPath: string,
  targetProjectPath: string,
): GraphRuleReferenceAllow | null {
  const fromSource = toCanonicalSource(rules, fromConfigPath);
  const toSource = toCanonicalSource(rules, targetProjectPath);
  for (const rule of rules.rules) {
    if (!rule.fromSources.has(fromSource)) continue;
    if (rule.denyRefs.has(toSource)) return null;
    const allowed = rule.allowRefs?.get(toSource);
    if (allowed !== undefined) return allowed;
  }
  return null;
}
