import type { ResolvedLiminaConfig } from '#config/runner';
import type { SourceCheckGraph } from '#core/build-graph/runner';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import { hashGovernanceInput } from '../governance/digests';
import type { SourceVerdictCacheData } from '../governance/verdict-cache';
import type { SourceFinding } from './findings';
import {
  addTsconfigScopeFindings,
  collectTsconfigGovernance,
} from './tsconfig-governance-collection';

type ScopeResults = NonNullable<SourceVerdictCacheData['tsconfigGovernance']>;

export function addTsconfigGovernanceProblems(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  configPaths: string[];
  findings: SourceFinding[];
  generatedGraph: SourceCheckGraph;
  previous?: ScopeResults;
  next: ScopeResults;
  workspaceLookup: WorkspaceLookupIndex;
}): number {
  const { checks, findings, next, previous } = options;
  const trace = currentIncrementalTrace();
  let checked = 0;
  for (const scope of collectTsconfigGovernance(options).scopes) {
    const digest = hashGovernanceInput(scope);
    const entry = previous?.[scope.configPath];
    trace?.emit({
      kind: 'client-source-project',
      rule: 'source:tsconfig-scope',
      config: trace.path(scope.configPath),
      outcome: entry?.digest === digest ? 'local-reuse' : 'evaluated',
    });
    if (entry?.digest === digest) {
      next[scope.configPath] = entry;
      checks.add(entry.checks);
      continue;
    }
    checked++;
    const before = checks.value;
    const start = findings.length;
    addTsconfigScopeFindings({ ...options, scope });
    if (start === findings.length)
      next[scope.configPath] = {
        checks: checks.value - before,
        digest,
        findings: [],
      };
  }
  return checked;
}
