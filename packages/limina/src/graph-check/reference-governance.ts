import type { ResolvedLiminaConfig } from '#config/runner';
import { createDeniedProjectReferenceFinding } from './access-denied';
import type { GraphFinding } from './findings';
import { getDeniedReferenceRules } from './reference-rules';
import { normalizeGraphRules } from './rule-normalization';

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

/**
Policy owner shared with graph:check. The caller supplies its actual reference scope.
*/
export function adjudicateReferences(options: {
  aliases: ReadonlyMap<string, string | readonly string[]>;
  config: ResolvedLiminaConfig;
  references: readonly GovernedReference[];
  solutionConfigPaths?: ReadonlySet<string>;
  sourceConfigPaths?: Iterable<string>;
}): ReferenceGovernanceVerdict {
  const findings: GraphFinding[] = [];
  if (
    options.references.length === 0 ||
    options.config.graph === undefined ||
    (Array.isArray(options.config.graph.rules) &&
      options.config.graph.rules.length === 0)
  ) {
    return { state: 'clear', findings };
  }
  const selectedSourceConfigPaths = new Set(
    options.references.map((reference) => reference.fromSourceConfigPath),
  );
  const rules = normalizeGraphRules({
    config: options.config,
    findings,
    include: { deps: false, refs: true },
    packages: [],
    projectPathAliases: options.aliases,
    projectPaths: options.aliases.values().toArray().flat(),
    selectedSourceConfigPaths,
    solutionConfigPaths: options.solutionConfigPaths,
    sourceConfigPaths: options.sourceConfigPaths,
    warnOnUnmatched: false,
  });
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
