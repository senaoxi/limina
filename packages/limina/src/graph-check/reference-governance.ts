import type { ResolvedLiminaConfig } from '#config/runner';
import { createDeniedProjectReferenceFinding } from './access-denied';
import type { GraphFinding } from './findings';
import { getDeniedReferenceRules } from './reference-rules';
import { normalizeGraphRulesInScope } from './rule-normalization';
import { buildSourceConfigUniverse } from './rule-normalization-shared';

export interface GovernedReference {
  checkerName: string;
  from: string;
  fromSourceConfigPath: string;
  to: string;
}

export interface ReferenceGovernanceVerdict {
  state: 'clear' | 'denied' | 'unavailable';
  findings: GraphFinding[];
}

export function hasReferenceRules(config: ResolvedLiminaConfig): boolean {
  const rules = config.graph?.rules;
  return rules !== undefined && (!Array.isArray(rules) || rules.length > 0);
}

interface ReferencePaths {
  aliases: ReadonlyMap<string, string | readonly string[]>;
  config: ResolvedLiminaConfig;
  solutionConfigPaths?: ReadonlySet<string>;
  sourceConfigPaths?: Iterable<string>;
}

function referenceRuleScope(paths: ReferencePaths) {
  return buildSourceConfigUniverse({
    config: paths.config,
    projectPathAliases: paths.aliases,
    projectPaths: [],
    solutionConfigPaths: paths.solutionConfigPaths,
    sourceConfigPaths: paths.sourceConfigPaths,
  });
}

type SharedReferenceRuleScope = ReturnType<typeof buildSourceConfigUniverse> & {
  readonly aliases: ReferencePaths['aliases'];
};

export function sharedReferenceRuleScope(
  paths: ReferencePaths,
): SharedReferenceRuleScope {
  const { allowRawProjectPaths, universe } = referenceRuleScope(paths);
  return {
    aliases: paths.aliases,
    allowRawProjectPaths,
    universe: {
      ...universe,
      globMatches: new Map<string, readonly string[]>(),
    },
  };
}

/**
Policy owner shared with graph:check. The caller supplies its actual reference scope.
*/
export function adjudicateReferences(
  options: ReferencePaths & {
    references: readonly GovernedReference[];
    scope?: SharedReferenceRuleScope;
  },
): ReferenceGovernanceVerdict {
  const findings: GraphFinding[] = [];
  if (options.references.length === 0 || !hasReferenceRules(options.config)) {
    return { state: 'clear', findings };
  }
  const selectedSourceConfigPaths = new Set(
    options.references.map((reference) => reference.fromSourceConfigPath),
  );
  const rules = normalizeGraphRulesInScope(
    {
      config: options.config,
      findings,
      selectedSourceConfigPaths,
      warnOnUnmatched: false,
    },
    options.scope?.aliases === options.aliases
      ? options.scope
      : referenceRuleScope(options),
  );
  if (findings.length > 0) return { state: 'unavailable', findings };
  for (const reference of options.references) {
    const violations = getDeniedReferenceRules(
      rules,
      reference.fromSourceConfigPath,
      reference.to,
    );
    for (const rule of violations) {
      findings.push(
        createDeniedProjectReferenceFinding(
          {
            config: options.config,
            project: { configPath: reference.from },
            projectCheckerNamesByPath: new Map([
              [reference.from, reference.checkerName],
            ]),
          },
          reference.to,
          rule,
        ),
      );
    }
  }
  return { state: findings.length > 0 ? 'denied' : 'clear', findings };
}
