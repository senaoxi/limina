import type { CheckerSelectionResolution } from '#core';
import type {
  GeneratedTsconfigGraphResult,
  ProducerBuildPlan,
  SourceGovernanceGraph,
} from '#core/build-graph/runner';
import type {
  CheckerRouteSnapshotCollection,
  CollectCheckerGraphProjectRoutesResult,
  CollectSourceGraphProjectExtensionsResult,
} from '#core/tsconfig/actions';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import type { SourceGovernanceFacts } from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { MaterializationSlot } from './materialization';

export class PreflightGenerationCache {
  checkerEntryProjectRoutes?: Promise<CollectCheckerGraphProjectRoutesResult>;
  checkerRouteSnapshot?: Promise<CheckerRouteSnapshotCollection>;
  coreAnalysis?: Promise<CheckerSelectionResolution>;
  expectedSourceFiles?: Promise<Set<string>>;
  generatedGraph?: Promise<GeneratedTsconfigGraphResult>;
  sourceGraph?: Promise<SourceGovernanceGraph>;
  producerBuildPlan?: Promise<ProducerBuildPlan>;
  producerMaterializationSlot: MaterializationSlot;
  graphProjectRoutes?: Promise<CollectCheckerGraphProjectRoutesResult>;
  materializationSlot: MaterializationSlot;
  packageOwners?: Promise<PackageOwner[]>;
  sourceGovernance?: Promise<SourceGovernanceFacts>;
  sourceGraphProjectExtensions?: Promise<CollectSourceGraphProjectExtensionsResult>;
  validatedWorkspaceContext?: Promise<ValidatedWorkspaceContext>;
  workspaceDependencies?: Promise<WorkspaceDependencyDeclaration[]>;
  workspaceLookup?: Promise<WorkspaceLookupIndex>;
  workspacePackages?: Promise<WorkspacePackage[]>;

  constructor(
    generation: number,
    materializationSlot: MaterializationSlot = { generation },
  ) {
    this.materializationSlot = materializationSlot;
    this.producerMaterializationSlot = { generation };
  }
}
