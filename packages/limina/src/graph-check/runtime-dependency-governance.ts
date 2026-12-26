import type { ProjectInfo } from '#core/import-graph/context';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import type { ExpectedReferenceCollectionContext } from './reference-types';
import { isAddWorkspaceConsumptionProblem } from './workspace-import-findings';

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
