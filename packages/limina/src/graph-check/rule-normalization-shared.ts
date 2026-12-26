import type { ResolvedLiminaConfig } from '#config/runner';
import { formatUnknownValue, isPlainRecord } from '#utils/values';
import {
  matchSourceConfigPattern as matchSharedSourceConfigPattern,
  normalizeFromPatterns,
  type SourceConfigUniverse,
} from '../governance/source-config-rules';
import { GraphLogger } from '../logger';
import type { GraphFinding } from './findings';
import { addRuleEntryConfigFinding } from './rule-findings';
import type { NormalizedGraphRule } from './rule-types';

export {
  buildSourceConfigUniverse,
  type SourceConfigUniverse,
} from '../governance/source-config-rules';

export interface NormalizationState {
  readonly allowRawProjectPaths: boolean;
  readonly config: ResolvedLiminaConfig;
  readonly findings: GraphFinding[];
  readonly rules: NormalizedGraphRule[];
  readonly selectedSourceConfigPaths: ReadonlySet<string> | undefined;
  readonly universe: SourceConfigUniverse;
  readonly warnOnUnmatched: boolean;
}

export function warnUnmatchedGraphRulePattern(info: {
  field: string;
  pattern: string;
}): void {
  GraphLogger.warn(
    `Graph rule pattern "${info.pattern}" at ${info.field} matched 0 active source configs.`,
  );
}

export function matchSourceConfigPattern(options: {
  allowRawProjectPaths: boolean;
  config: ResolvedLiminaConfig;
  field: string;
  findings: GraphFinding[];
  rawPattern: string;
  universe: SourceConfigUniverse;
  warnOnUnmatched: boolean;
}): { readonly matched: readonly string[]; readonly valid: boolean } {
  return matchSharedSourceConfigPattern({
    allowRawProjectPaths: options.allowRawProjectPaths,
    config: options.config,
    field: options.field,
    onInvalid: ({ field, rawPattern, reason }) => {
      addRuleEntryConfigFinding({
        config: options.config,
        details: [
          `  field: ${field}`,
          `  path: ${rawPattern}`,
          `  reason: ${reason}`,
        ],
        findings: options.findings,
        reason,
      });
    },
    onUnmatched: warnUnmatchedGraphRulePattern,
    rawPattern: options.rawPattern,
    universe: options.universe,
    warnOnUnmatched: options.warnOnUnmatched,
  });
}

export function normalizeGraphRuleFromField(options: {
  rawFrom: unknown;
  ruleField: string;
  state: NormalizationState;
}): {
  readonly fromPatterns: string[];
  readonly fromSources: Set<string>;
  readonly valid: boolean;
} {
  const { rawFrom, ruleField, state } = options;
  return normalizeFromPatterns({
    allowRawProjectPaths: state.allowRawProjectPaths,
    config: state.config,
    emptyReason:
      'graph rule from must be a non-empty string or non-empty array of strings.',
    onInvalidField: ({ field, reason, value }) => {
      addConfigFinding({
        details: [
          `  field: ${field}`,
          `  value: ${formatUnknownValue(value)}`,
          `  reason: ${reason}`,
        ],
        reason,
        state,
      });
    },
    onInvalidPattern: ({ field, rawPattern, reason }) => {
      addConfigFinding({
        details: [
          `  field: ${field}`,
          `  path: ${rawPattern}`,
          `  reason: ${reason}`,
        ],
        reason,
        state,
      });
    },
    onUnmatched: warnUnmatchedGraphRulePattern,
    rawFrom,
    ruleField,
    universe: state.universe,
    warnOnUnmatched: state.warnOnUnmatched,
  });
}

export function addConfigFinding(options: {
  details: readonly string[];
  reason: string;
  state: NormalizationState;
}): void {
  addRuleEntryConfigFinding({
    config: options.state.config,
    details: options.details,
    findings: options.state.findings,
    reason: options.reason,
  });
}

export function addUnknownFields(options: {
  allowedKeys: ReadonlySet<string>;
  fieldPrefix: string;
  record: Record<string, unknown>;
  reason: string;
  state: NormalizationState;
}): void {
  for (const [key, value] of Object.entries(options.record)) {
    if (options.allowedKeys.has(key)) {
      continue;
    }
    addConfigFinding({
      details: [
        `  field: ${options.fieldPrefix}.${key}`,
        `  value: ${formatUnknownValue(value)}`,
        `  reason: ${options.reason}`,
      ],
      reason: options.reason,
      state: options.state,
    });
  }
}

export function getRuleRecord(options: {
  field: string;
  rawRule: unknown;
  state: NormalizationState;
}): Record<string, unknown> | null {
  if (isPlainRecord(options.rawRule)) {
    return options.rawRule;
  }
  const reason = 'each graph rule must be an object.';
  addConfigFinding({
    details: [
      `  field: ${options.field}`,
      `  value: ${formatUnknownValue(options.rawRule)}`,
      `  reason: ${reason}`,
    ],
    reason,
    state: options.state,
  });
  return null;
}

export function getRuleSection(options: {
  ruleField: string;
  rawRule: Record<string, unknown>;
  section: 'allow' | 'deny';
  state: NormalizationState;
}): Record<string, unknown> | undefined {
  const value = options.rawRule[options.section];
  if (value === undefined) {
    return undefined;
  }
  if (isPlainRecord(value)) {
    return value;
  }
  const reason = `graph rule ${options.section} must be an object.`;
  addConfigFinding({
    details: [
      `  field: ${options.ruleField}.${options.section}`,
      `  value: ${formatUnknownValue(value)}`,
      `  reason: ${reason}`,
    ],
    reason,
    state: options.state,
  });
  return undefined;
}
