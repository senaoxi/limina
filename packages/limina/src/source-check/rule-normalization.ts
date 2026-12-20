import type { ResolvedLiminaConfig } from '#config/runner';
import { isNonEmptyString, isPlainRecord } from '#utils/values';
import type { CheckCounter } from '../execution/stats';
import {
  buildSourceConfigUniverse,
  normalizeFromPatterns,
  type SourceConfigFieldInvalid,
  type SourceConfigPatternInvalid,
  type SourceConfigUniverse,
} from '../governance/source-config-rules';
import { SourceLogger } from '../logger';
import { createNormalizedDependency } from './dependency-rules';
import type { SourceFinding } from './findings';
import {
  addSourceRuleConfigFinding,
  addSourceRuleValueConfigFinding,
} from './rule-findings';
import type {
  NormalizedSourceRule,
  NormalizedSourceRules,
  SourceRuleDependencyDeny,
} from './rule-types';

const sourceRuleKeys = new Set(['deny', 'from']);
const sourceRuleDenyKeys = new Set(['dep', 'reason']);

interface SourceNormalizationState {
  readonly allowRawProjectPaths: boolean;
  readonly config: ResolvedLiminaConfig;
  readonly findings: SourceFinding[];
  readonly rules: NormalizedSourceRule[];
  readonly universe: SourceConfigUniverse;
  readonly warn: (message: string) => void;
  readonly warnOnUnmatched: boolean;
}

function addUnknownFields(options: {
  allowedKeys: ReadonlySet<string>;
  fieldPrefix: string;
  reason: string;
  record: Record<string, unknown>;
  state: SourceNormalizationState;
}): void {
  for (const [key, value] of Object.entries(options.record)) {
    if (options.allowedKeys.has(key)) continue;
    addSourceRuleValueConfigFinding({
      config: options.state.config,
      field: `${options.fieldPrefix}.${key}`,
      findings: options.state.findings,
      reason: options.reason,
      value,
    });
  }
}

function normalizeDenyEntry(options: {
  deny: SourceRuleDependencyDeny[];
  entry: unknown;
  index: number;
  ruleField: string;
  ruleId: string;
  state: SourceNormalizationState;
}): void {
  const { state } = options;
  const field = `${options.ruleField}.deny[${options.index}]`;
  if (!isPlainRecord(options.entry)) {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field,
      findings: state.findings,
      reason:
        'deny entries must be objects with non-empty dep and reason fields.',
      value: options.entry,
    });
    return;
  }
  addUnknownFields({
    allowedKeys: sourceRuleDenyKeys,
    fieldPrefix: field,
    reason: 'unknown source rule deny entry field.',
    record: options.entry,
    state,
  });
  const dependencyValue = options.entry.dep;
  if (!isNonEmptyString(dependencyValue)) {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field: `${field}.dep`,
      findings: state.findings,
      reason: 'deny dep is required and must be a non-empty string.',
      value: dependencyValue,
    });
    return;
  }
  const reasonValue = options.entry.reason;
  if (!isNonEmptyString(reasonValue)) {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field: `${field}.reason`,
      findings: state.findings,
      reason: 'deny reason is required and must be a non-empty string.',
      value: reasonValue,
    });
    return;
  }
  const trimmedDependency = dependencyValue.trim();
  const normalized = createNormalizedDependency(
    trimmedDependency,
    reasonValue.trim(),
    options.ruleId,
  );
  if (normalized === null) {
    const reason =
      'deny dep must be a package root, a package.json imports specifier such as "#internal/*", or a Node builtin such as "fs", "node:fs", or "node:*".';
    addSourceRuleConfigFinding({
      config: state.config,
      details: [
        `  field: ${field}.dep`,
        `  dep: ${trimmedDependency}`,
        `  reason: ${reason}`,
      ],
      field: `${field}.dep`,
      findings: state.findings,
      reason,
      value: trimmedDependency,
    });
    return;
  }
  options.deny.push(normalized);
}

function normalizeSourceRule(options: {
  index: number;
  rawRule: unknown;
  state: SourceNormalizationState;
}): void {
  const { index, rawRule, state } = options;
  const ruleId = `rules[${index}]`;
  const ruleField = `source.${ruleId}`;
  if (!isPlainRecord(rawRule)) {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field: ruleField,
      findings: state.findings,
      reason: 'each source rule must be an object.',
      value: rawRule,
    });
    return;
  }
  addUnknownFields({
    allowedKeys: sourceRuleKeys,
    fieldPrefix: ruleField,
    reason: 'unknown source rule field.',
    record: rawRule,
    state,
  });
  const onInvalidField = (info: SourceConfigFieldInvalid) => {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field: info.field,
      findings: state.findings,
      reason: info.reason,
      value: info.value,
    });
  };
  const onInvalidPattern = (info: SourceConfigPatternInvalid) => {
    addSourceRuleConfigFinding({
      config: state.config,
      details: [
        `  field: ${info.field}`,
        `  path: ${info.rawPattern}`,
        `  reason: ${info.reason}`,
      ],
      field: info.field,
      findings: state.findings,
      reason: info.reason,
      value: info.rawPattern,
    });
  };
  const from = normalizeFromPatterns({
    allowRawProjectPaths: state.allowRawProjectPaths,
    config: state.config,
    emptyReason:
      'source rule from must be a non-empty string or non-empty array of strings.',
    onInvalidField,
    onInvalidPattern,
    onUnmatched: ({ field, pattern }) => {
      state.warn(
        `Source rule pattern "${pattern}" at ${field} matched 0 active source configs.`,
      );
    },
    rawFrom: rawRule.from,
    ruleField,
    universe: state.universe,
    warnOnUnmatched: state.warnOnUnmatched,
  });

  const deny: SourceRuleDependencyDeny[] = [];
  if (Array.isArray(rawRule.deny)) {
    for (const [entryIndex, entry] of rawRule.deny.entries()) {
      normalizeDenyEntry({
        deny,
        entry,
        index: entryIndex,
        ruleField,
        ruleId,
        state,
      });
    }
  } else {
    addSourceRuleValueConfigFinding({
      config: state.config,
      field: `${ruleField}.deny`,
      findings: state.findings,
      reason: 'source rule deny must be an array.',
      value: rawRule.deny,
    });
  }

  state.rules.push({
    deny,
    fromPatterns: from.fromPatterns,
    fromSources: from.fromSources,
    id: ruleId,
    index,
  });
}

export function normalizeSourceRules(options: {
  checks?: CheckCounter;
  config: ResolvedLiminaConfig;
  findings: SourceFinding[];
  projectPathAliases?: ReadonlyMap<string, string | readonly string[]>;
  projectPaths: readonly string[];
  solutionConfigPaths?: ReadonlySet<string>;
  sourceConfigPaths?: Iterable<string>;
  warn?: (message: string) => void;
  warnOnUnmatched?: boolean;
}): NormalizedSourceRules {
  const rawRules: unknown = options.config.source?.rules;
  if (rawRules === undefined) {
    return { dtsToSource: new Map(), rules: [] };
  }
  if (!Array.isArray(rawRules)) {
    options.checks?.add();
    addSourceRuleValueConfigFinding({
      config: options.config,
      field: 'source.rules',
      findings: options.findings,
      reason: 'source.rules must be an array of source rule objects.',
      value: rawRules,
    });
    return { dtsToSource: new Map(), rules: [] };
  }
  const { allowRawProjectPaths, universe } = buildSourceConfigUniverse({
    config: options.config,
    projectPathAliases: options.projectPathAliases,
    projectPaths: options.projectPaths,
    solutionConfigPaths: options.solutionConfigPaths,
    sourceConfigPaths: options.sourceConfigPaths,
  });
  const state: SourceNormalizationState = {
    allowRawProjectPaths,
    config: options.config,
    findings: options.findings,
    rules: [],
    universe,
    warn: options.warn ?? SourceLogger.warn,
    warnOnUnmatched: options.warnOnUnmatched !== false,
  };
  for (const [index, rawRule] of rawRules.entries()) {
    options.checks?.add();
    normalizeSourceRule({ index, rawRule, state });
  }
  return {
    dtsToSource: universe.dtsToSource,
    rules: state.rules,
  };
}
