import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { formatUnknownValue, isNonEmptyString } from '#utils/values';
import type { GraphFinding } from './findings';
import { getRulesList } from './rule-findings';
import {
  addConfigFinding,
  addUnknownFields,
  buildSourceConfigUniverse,
  getRuleRecord,
  getRuleSection,
  matchSourceConfigPattern,
  type NormalizationState,
} from './rule-normalization-shared';
import {
  normalizeAllowSection,
  normalizeDenySection,
} from './rule-section-normalization';
import type {
  GraphRuleKindSelection,
  NormalizedGraphRules,
} from './rule-types';

const graphRuleKeys = new Set(['allow', 'deny', 'from']);

function normalizeFromField(options: {
  rawFrom: unknown;
  ruleField: string;
  state: NormalizationState;
}): {
  readonly fromPatterns: string[];
  readonly fromSources: Set<string>;
  readonly valid: boolean;
} {
  const { rawFrom, ruleField, state } = options;
  const field = `${ruleField}.from`;
  const report = (reason: string, value: unknown) => {
    addConfigFinding({
      details: [
        `  field: ${field}`,
        `  value: ${formatUnknownValue(value)}`,
        `  reason: ${reason}`,
      ],
      reason,
      state,
    });
    return { fromPatterns: [], fromSources: new Set<string>(), valid: false };
  };

  let rawPatterns: unknown[];
  if (typeof rawFrom === 'string') {
    rawPatterns = [rawFrom];
  } else if (Array.isArray(rawFrom)) {
    if (rawFrom.length === 0) {
      return report(
        'graph rule from must be a non-empty string or non-empty array of strings.',
        rawFrom,
      );
    }
    rawPatterns = rawFrom;
  } else {
    return report(
      'graph rule from must be a non-empty string or non-empty array of strings.',
      rawFrom,
    );
  }

  const fromPatterns: string[] = [];
  const fromSources = new Set<string>();
  let isAllValid = true;
  for (const [index, entry] of rawPatterns.entries()) {
    const entryField = Array.isArray(rawFrom) ? `${field}[${index}]` : field;
    if (!isNonEmptyString(entry)) {
      addConfigFinding({
        details: [
          `  field: ${entryField}`,
          `  value: ${formatUnknownValue(entry)}`,
          '  reason: from entries must be non-empty strings.',
        ],
        reason: 'from entries must be non-empty strings.',
        state,
      });
      isAllValid = false;
      continue;
    }
    const resolution = matchSourceConfigPattern({
      allowRawProjectPaths: state.allowRawProjectPaths,
      config: state.config,
      field: entryField,
      findings: state.findings,
      rawPattern: entry,
      universe: state.universe,
      warnOnUnmatched: state.warnOnUnmatched,
    });
    if (!resolution.valid) {
      isAllValid = false;
      continue;
    }
    fromPatterns.push(entry.trim());
    for (const source of resolution.matched) fromSources.add(source);
  }
  return { fromPatterns, fromSources, valid: isAllValid };
}

function normalizeRule(options: {
  denyReferencesOnly?: boolean;
  index: number;
  rawRule: unknown;
  state: NormalizationState;
}): void {
  const { index, rawRule, state } = options;
  const ruleId = `rules[${index}]`;
  const ruleField = `graph.${ruleId}`;
  const rule = getRuleRecord({ field: ruleField, rawRule, state });
  if (rule === null) return;

  if (options.denyReferencesOnly !== true) {
    addUnknownFields({
      allowedKeys: graphRuleKeys,
      fieldPrefix: ruleField,
      record: rule,
      reason: 'unknown graph rule field.',
      state,
    });
  }

  const from = normalizeFromField({
    rawFrom: rule.from,
    ruleField,
    state,
  });
  if (
    state.selectedSourceConfigPaths !== undefined &&
    from.valid &&
    [...from.fromSources].every(
      (source) => !state.selectedSourceConfigPaths!.has(source),
    )
  ) {
    return;
  }

  const deny = getRuleSection({
    ruleField,
    rawRule: rule,
    section: 'deny',
    state,
  });
  const normalizedDeny = normalizeDenySection({
    deny,
    ruleField,
    ruleId,
    state,
  });

  const allow =
    options.denyReferencesOnly === true
      ? undefined
      : getRuleSection({
          ruleField,
          rawRule: rule,
          section: 'allow',
          state,
        });
  const normalizedAllow = normalizeAllowSection({
    allow,
    ruleField,
    ruleId,
    state,
  });

  state.rules.push({
    allowPatterns: normalizedAllow.patterns,
    allowRefs: normalizedAllow.refs,
    denyDeps: normalizedDeny.deps,
    denyRefs: normalizedDeny.refs,
    fromPatterns: from.fromPatterns,
    fromSources: from.fromSources,
    id: ruleId,
    index,
  });
}

export function normalizeGraphRules(options: {
  config: ResolvedLiminaConfig;
  denyReferencesOnly?: boolean;
  findings: GraphFinding[];
  include?: GraphRuleKindSelection;
  packages: WorkspacePackage[];
  projectPathAliases?: ReadonlyMap<string, string | readonly string[]>;
  projectPaths: string[];
  selectedSourceConfigPaths?: ReadonlySet<string>;
  solutionConfigPaths?: ReadonlySet<string>;
  sourceConfigPaths?: Iterable<string>;
  warnOnUnmatched?: boolean;
}): NormalizedGraphRules {
  const { allowRawProjectPaths, universe } = buildSourceConfigUniverse({
    config: options.config,
    projectPathAliases: options.projectPathAliases,
    projectPaths: options.projectPaths,
    solutionConfigPaths: options.solutionConfigPaths,
    sourceConfigPaths: options.sourceConfigPaths,
  });
  const state: NormalizationState = {
    allowRawProjectPaths,
    config: options.config,
    findings: options.findings,
    include: options.include,
    rules: [],
    selectedSourceConfigPaths: options.selectedSourceConfigPaths,
    universe,
    warnOnUnmatched: options.warnOnUnmatched !== false,
  };
  const list = getRulesList(options.config, options.findings);
  for (const [index, rawRule] of list.entries()) {
    normalizeRule({
      denyReferencesOnly: options.denyReferencesOnly,
      index,
      rawRule,
      state,
    });
  }
  return {
    dtsToSource: universe.dtsToSource,
    rules: state.rules,
  };
}
