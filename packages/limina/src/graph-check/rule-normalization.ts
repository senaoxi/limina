import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { GraphLogger } from '../logger';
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

interface GraphRuleOptions {
  config: ResolvedLiminaConfig;
  denyReferencesOnly?: boolean;
  findings: GraphFinding[];
  selectedSourceConfigPaths?: ReadonlySet<string>;
  warn?: (message: string) => void;
  warnOnUnmatched?: boolean;
}

export function normalizeGraphRules(
  options: GraphRuleOptions & {
    packages: WorkspacePackage[];
    projectPathAliases?: ReadonlyMap<string, string | readonly string[]>;
    projectPaths: string[];
    solutionConfigPaths?: ReadonlySet<string>;
    sourceConfigPaths?: Iterable<string>;
  },
): NormalizedGraphRules {
  return normalizeGraphRulesInScope(
    options,
    buildSourceConfigUniverse(options),
  );
}

export function normalizeGraphRulesInScope(
  options: GraphRuleOptions,
  {
    allowRawProjectPaths,
    universe,
  }: ReturnType<typeof buildSourceConfigUniverse>,
): NormalizedGraphRules {
  const state: NormalizationState = {
    allowRawProjectPaths,
    config: options.config,
    findings: options.findings,
    rules: [],
    selectedSourceConfigPaths: options.selectedSourceConfigPaths,
    universe,
    onUnmatched:
      options.warnOnUnmatched === false
        ? undefined
        : ({ field, pattern }) => {
            const warn = options.warn ?? GraphLogger.warn;
            warn(
              `Graph rule pattern "${pattern}" at ${field} matched 0 active source configs.`,
            );
          },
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
