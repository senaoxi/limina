import type { ResolvedLiminaConfig } from '#config/runner';
import { isDtsProjectConfig } from '#core/import-graph/context';
import { normalizeAbsolutePath } from '#utils/path';
import { isNonEmptyString, isPlainRecord } from '#utils/values';
import path from 'pathe';
import type { GraphFinding } from './findings';
import {
  addRuleEntryConfigFinding,
  addRuleEntryValueConfigFinding,
} from './rule-findings';
import type {
  GraphRuleReference,
  GraphRuleReferenceAllow,
  GraphRuleReferenceDeny,
  LabelSelection,
  NormalizedGraphRules,
} from './rule-types';
export interface AddNormalizedRuleReferenceOptions {
  config: ResolvedLiminaConfig;
  entry: unknown;
  index: number;
  label: string;
  findings: GraphFinding[];
  projectPathAliases?: ReadonlyMap<string, string | readonly string[]>;
  projectPathSet: Set<string>;
  refsByLabel: Map<string, Map<string, GraphRuleReference>>;
  ruleKind: 'allow' | 'deny';
}
function getReferenceField(options: AddNormalizedRuleReferenceOptions): string {
  return `graph.rules.${options.label}.${options.ruleKind}.refs[${options.index}]`;
}
function resolveNormalizedReferencePath(
  options: AddNormalizedRuleReferenceOptions,
  pathValue: string,
): readonly string[] {
  const referencePath = normalizeAbsolutePath(
    path.resolve(options.config.rootDir, pathValue),
  );
  return options.projectPathSet.has(referencePath)
    ? [referencePath]
    : referenceAliases(options, referencePath);
}
function referenceAliases(
  options: AddNormalizedRuleReferenceOptions,
  referencePath: string,
): readonly string[] {
  const aliases = options.projectPathAliases?.get(referencePath);
  return aliases === undefined ? [] : asReferencePaths(aliases);
}
function asReferencePaths(
  aliases: string | readonly string[],
): readonly string[] {
  return typeof aliases === 'string' ? [aliases] : aliases;
}
function addInvalidPathFinding(options: {
  field: string;
  normalizedOptions: AddNormalizedRuleReferenceOptions;
  pathValue: string;
  reason: string;
}): void {
  addRuleEntryConfigFinding({
    config: options.normalizedOptions.config,
    details: [
      `  field: ${options.field}.path`,
      `  path: ${options.pathValue}`,
      `  reason: ${options.reason}`,
    ],
    findings: options.normalizedOptions.findings,
    reason: options.reason,
  });
}
function storeNormalizedReference(options: {
  normalizedOptions: AddNormalizedRuleReferenceOptions;
  normalizedRefPath: string;
  reason: string;
}): void {
  const references =
    options.normalizedOptions.refsByLabel.get(
      options.normalizedOptions.label,
    ) ?? new Map<string, GraphRuleReference>();
  references.set(options.normalizedRefPath, {
    path: options.normalizedRefPath,
    reason: options.reason.trim(),
  });
  options.normalizedOptions.refsByLabel.set(
    options.normalizedOptions.label,
    references,
  );
}
function isReachableReferencePath(
  normalizedReferencePath: string | undefined,
  options: AddNormalizedRuleReferenceOptions,
): normalizedReferencePath is string {
  return (
    normalizedReferencePath !== undefined &&
    options.projectPathSet.has(normalizedReferencePath)
  );
}
function validateResolvedReference(options: {
  field: string;
  normalizedOptions: AddNormalizedRuleReferenceOptions;
  pathValue: string;
  reasonValue: string;
}): void {
  const paths = resolveNormalizedReferencePath(
    options.normalizedOptions,
    options.pathValue,
  );
  if (!hasReachablePaths(paths, options.normalizedOptions)) {
    addInvalidPathFinding({
      ...options,
      reason: `${options.normalizedOptions.ruleKind}.refs path must point to a source tsconfig or generated declaration project reachable from a checker entry.`,
    });
    return;
  }
  if (
    paths.some(
      (file) =>
        !isDtsProjectConfig(file, options.normalizedOptions.config.rootDir),
    )
  ) {
    addInvalidPathFinding({
      ...options,
      reason: `${options.normalizedOptions.ruleKind}.refs path must point to a tsconfig*.dts.json declaration leaf.`,
    });
    return;
  }
  storeResolvedReferences(paths, options);
}
function storeResolvedReferences(
  paths: readonly string[],
  options: {
    normalizedOptions: AddNormalizedRuleReferenceOptions;
    reasonValue: string;
  },
): void {
  for (const file of paths)
    storeNormalizedReference({
      normalizedOptions: options.normalizedOptions,
      normalizedRefPath: file,
      reason: options.reasonValue,
    });
}
function hasReachablePaths(
  paths: readonly string[],
  options: AddNormalizedRuleReferenceOptions,
): boolean {
  return (
    paths.length > 0 &&
    paths.every((file) => isReachableReferencePath(file, options))
  );
}
interface ParsedRuleReferenceEntry {
  pathValue: string;
  reasonValue: string;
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
  validateResolvedReference({
    field,
    normalizedOptions: options,
    pathValue: parsed.pathValue,
    reasonValue: parsed.reasonValue,
  });
}
function getSelectedLabels(labels: LabelSelection): readonly string[] {
  if (labels === null) {
    return [];
  }
  return typeof labels === 'string' ? [labels] : labels;
}
function getLabelReferenceRule<T extends GraphRuleReference>(
  referencesByLabel: Map<string, Map<string, T>>,
  label: string,
  targetProjectPath: string,
): T | null {
  const references = referencesByLabel.get(label);
  return references === undefined
    ? null
    : (references.get(targetProjectPath) ?? null);
}
function getReferenceRule<T extends GraphRuleReference>(
  referencesByLabel: Map<string, Map<string, T>>,
  labels: LabelSelection,
  targetProjectPath: string,
): T | null {
  for (const label of getSelectedLabels(labels)) {
    const rule = getLabelReferenceRule(
      referencesByLabel,
      label,
      targetProjectPath,
    );
    if (rule !== null) {
      return rule;
    }
  }
  return null;
}
export function getDeniedReferenceRule(
  rules: NormalizedGraphRules,
  labels: LabelSelection,
  targetProjectPath: string,
): GraphRuleReferenceDeny | null {
  return getReferenceRule(rules.refsByLabel, labels, targetProjectPath);
}
export function getAllowedReferenceRule(
  rules: NormalizedGraphRules,
  labels: LabelSelection,
  targetProjectPath: string,
): GraphRuleReferenceAllow | null {
  return getReferenceRule(rules.allowRefsByLabel, labels, targetProjectPath);
}
