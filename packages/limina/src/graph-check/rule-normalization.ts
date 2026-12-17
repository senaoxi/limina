import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { GraphFinding } from './findings';
import { getRulesList } from './rule-findings';
import {
  addUnknownFields,
  buildSourceConfigUniverse,
  getRuleRecord,
  getRuleSection,
  type NormalizationState,
  normalizeGraphRuleFromField,
} from './rule-normalization-shared';
import {
  normalizeAllowSection,
  normalizeDenySection,
} from './rule-section-normalization';
import type { NormalizedGraphRules } from './rule-types';

const graphRuleKeys = new Set(['allow', 'deny', 'from']);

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

  const from = normalizeGraphRuleFromField({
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
