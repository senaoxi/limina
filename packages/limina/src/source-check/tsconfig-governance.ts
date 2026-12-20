import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { CheckCounter } from '../execution/stats';
import type { SourceFinding } from './findings';
import {
  addGovernanceOverlapFindings,
  collectTsconfigOverlap,
} from './governance-overlap-findings';
import {
  addTsconfigScopeFindings,
  collectTsconfigGovernance,
} from './tsconfig-governance-collection';

export async function addTsconfigGovernanceProblems(options: {
  checks: CheckCounter;
  config: ResolvedLiminaConfig;
  configPaths: string[];
  findings: SourceFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  projectConfigCache?: CheckerProjectConfigCache;
  workspaceLookup: WorkspaceLookupIndex;
}): Promise<void> {
  const collection = collectTsconfigGovernance(options);

  for (const scope of collection.scopes)
    addTsconfigScopeFindings({ ...options, scope });
  addGovernanceOverlapFindings({
    ...options,
    overlap: collectTsconfigOverlap({ ...options, ...collection }),
  });
}
