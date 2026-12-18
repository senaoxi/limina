import { formatUnknownValue } from '#utils/values';
import { addNormalizedRuleReference } from './reference-rules';
import {
  addConfigFinding,
  addUnknownFields,
  type NormalizationState,
} from './rule-normalization-shared';
import type { GraphRuleReference } from './rule-types';

const graphRuleAllowKeys = new Set(['refs']);
const graphRuleDenyKeys = new Set(['refs']);
const graphRuleDenyKnownKeys = new Set(['deps', 'refs']);
const movedDenyDependenciesReason =
  'deny.deps has moved to source.rules; configure dependency denials under source.rules[].deny instead.';

type RuleSection = 'allow' | 'deny';

export interface NormalizedDenySection {
  readonly refs: Map<string, GraphRuleReference>;
}

export interface NormalizedAllowSection {
  readonly patterns: string[] | undefined;
  readonly refs: Map<string, GraphRuleReference> | undefined;
}

function addInvalidArrayFinding(options: {
  field: string;
  reason: string;
  state: NormalizationState;
  value: unknown;
}): void {
  addConfigFinding({
    details: [
      `  field: ${options.field}`,
      `  value: ${formatUnknownValue(options.value)}`,
      `  reason: ${options.reason}`,
    ],
    reason: options.reason,
    state: options.state,
  });
}

function normalizeReferenceEntries(options: {
  entries: readonly unknown[];
  patterns?: string[];
  refs: Map<string, GraphRuleReference>;
  ruleField: string;
  ruleId: string;
  ruleKind: RuleSection;
  state: NormalizationState;
}): void {
  for (const [index, entry] of options.entries.entries()) {
    addNormalizedRuleReference({
      allowRawProjectPaths: options.state.allowRawProjectPaths,
      config: options.state.config,
      entry,
      findings: options.state.findings,
      index,
      patterns: options.patterns,
      refs: options.refs,
      ruleField: options.ruleField,
      ruleId: options.ruleId,
      ruleKind: options.ruleKind,
      universe: options.state.universe,
      warnOnUnmatched: options.state.warnOnUnmatched,
    });
  }
}

export function normalizeDenySection(options: {
  deny: Record<string, unknown> | undefined;
  ruleField: string;
  ruleId: string;
  state: NormalizationState;
}): NormalizedDenySection {
  const references = new Map<string, GraphRuleReference>();
  const { deny, ruleField, ruleId, state } = options;
  if (deny === undefined) {
    return { refs: references };
  }
  const hasMovedDependencies = Object.hasOwn(deny, 'deps');
  if (hasMovedDependencies) {
    addConfigFinding({
      details: [
        `  field: ${ruleField}.deny.deps`,
        `  value: ${formatUnknownValue(deny.deps)}`,
        `  reason: ${movedDenyDependenciesReason}`,
      ],
      reason: movedDenyDependenciesReason,
      state,
    });
  }
  addUnknownFields({
    allowedKeys: hasMovedDependencies
      ? graphRuleDenyKnownKeys
      : graphRuleDenyKeys,
    fieldPrefix: `${ruleField}.deny`,
    record: deny,
    reason: 'unknown graph rule deny field.',
    state,
  });
  if (deny.refs !== undefined) {
    if (Array.isArray(deny.refs)) {
      normalizeReferenceEntries({
        entries: deny.refs,
        refs: references,
        ruleField,
        ruleId,
        ruleKind: 'deny',
        state,
      });
    } else {
      addInvalidArrayFinding({
        field: `${ruleField}.deny.refs`,
        reason: 'deny.refs must be an array.',
        state,
        value: deny.refs,
      });
    }
  }
  return { refs: references };
}

export function normalizeAllowSection(options: {
  allow: Record<string, unknown> | undefined;
  ruleField: string;
  ruleId: string;
  state: NormalizationState;
}): NormalizedAllowSection {
  const { allow, ruleField, ruleId, state } = options;
  if (allow === undefined) {
    return { patterns: undefined, refs: undefined };
  }
  addUnknownFields({
    allowedKeys: graphRuleAllowKeys,
    fieldPrefix: `${ruleField}.allow`,
    record: allow,
    reason: 'unknown graph rule allow field.',
    state,
  });
  if (allow.refs === undefined) {
    return { patterns: undefined, refs: undefined };
  }
  if (!Array.isArray(allow.refs)) {
    addInvalidArrayFinding({
      field: `${ruleField}.allow.refs`,
      reason: 'allow.refs must be an array.',
      state,
      value: allow.refs,
    });
    return { patterns: undefined, refs: undefined };
  }
  const references = new Map<string, GraphRuleReference>();
  const patterns: string[] = [];
  normalizeReferenceEntries({
    entries: allow.refs,
    patterns,
    refs: references,
    ruleField,
    ruleId,
    ruleKind: 'allow',
    state,
  });
  return { patterns, refs: references };
}
