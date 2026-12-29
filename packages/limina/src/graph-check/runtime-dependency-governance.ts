import type { ProjectInfo } from '#core/import-graph/context';
import { hasCoveredTypeScriptInputs } from '../core/build-graph/native-analysis-evidence';
import type {
  DependencyAnalysisResult,
  GovernedSourceUnit,
} from '../core/build-graph/types';
import type { CoreFactSession } from '../core/facts/session';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import { getWorkspaceConsumptionFailure } from '../core/project-dependencies/workspace-consumption';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { getResolvedWorkspacePackage } from '../governance/import-resolution';
import type { ExpectedReferenceCollectionContext } from './reference-types';
import { isAddWorkspaceConsumptionProblem } from './workspace-import-findings';

export interface GraphRuntimeChecks {
  reuse(unit: GovernedSourceUnit): boolean;
  remember(
    unit: GovernedSourceUnit,
    runtime: ProjectDependencyCollection,
  ): void;
}

// A reference edge cannot represent an empty project, an unresolved package
// request, or a target outside the source graph. Keep the full project check
// responsible for deciding which of those observations produce diagnostics.
export function requiresGraphProjectCheck(
  unit: GovernedSourceUnit,
  analysis: DependencyAnalysisResult | undefined,
  facts: CoreFactSession,
  workspaceLookup: WorkspaceLookupIndex,
  checks?: GraphRuntimeChecks,
): boolean {
  if (
    (unit.ownedFileNames.length === 0 &&
      unit.declarationFileNames.length === 0) ||
    facts.getSubscriptionPlan()?.products.includes('runtime-only') === false
  )
    return true;
  if (
    hasCoveredTypeScriptInputs(
      analysis,
      unit.configPath,
      unit.primaryCheckerName,
    )
  )
    return false;
  if (checks && !facts.hasGovernedRuntime(unit) && checks.reuse(unit))
    return false;
  const runtime = facts.getGovernedRuntime(unit);
  if (!runtime || runtime.failures.length > 0) return true;
  for (const consumption of runtime.observations) {
    if (
      consumption.kind !== 'unmapped-generated' &&
      getWorkspaceConsumptionFailure({ consumption, workspaceLookup }) !== null
    )
      return true;
  }
  for (const consumption of runtime.dependencies) {
    if (
      getWorkspaceConsumptionFailure({ consumption, workspaceLookup }) !== null
    )
      return true;
    const { checker } = consumption.evidence;
    if (
      consumption.targetKind === 'source' &&
      checker.kind === 'native' &&
      checker.fact.nativeEvidence?.coverage?.state === 'uncovered' &&
      getResolvedWorkspacePackage(
        consumption.resolvedFilePath,
        workspaceLookup,
      ) !== null
    )
      return true;
  }
  checks?.remember(unit, runtime);
  return false;
}

/**
 * Governance consumes source/runtime facts without creating reference edges.
 */
export function recordRuntimeDependencyGovernance(
  context: ExpectedReferenceCollectionContext,
  project: ProjectInfo,
  collection: ProjectDependencyCollection,
): void {
  for (const dependency of collection.dependencies) {
    isAddWorkspaceConsumptionProblem({
      context,
      project,
      consumption: dependency,
    });
  }
  for (const observation of collection.observations) {
    if (observation.kind === 'unmapped-generated') continue;
    isAddWorkspaceConsumptionProblem({
      context,
      project,
      consumption: observation,
    });
  }
}
