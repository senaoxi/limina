export { OutputTargetError } from '../../domain/analysis/output-target';
export {
  collectDirectMembers,
  type DirectProjectMembers,
} from './direct-members';
export {
  prepareGeneratedTsconfigGraph,
  prepareProducerBuildPlan,
  prepareSourceGovernanceGraph,
} from './prepare';
export {
  collectGeneratedSourceConfigPaths,
  collectGovernedSourceConfigPaths,
} from './result';
export { hasGovernedSources } from './types';
export type {
  AnalyzedTsconfigGraph,
  FrameworkCapabilityDescriptor,
  GeneratedBuildModule,
  GeneratedBuildModuleKind,
  GeneratedBuildModuleManifest,
  GeneratedDependencyEdge,
  GeneratedOutputDeclarationCopyContext,
  GeneratedTsconfigGraphManifest,
  GeneratedTsconfigGraphResult,
  GovernedSourceUnit,
  PrepareGeneratedTsconfigGraphOptions,
  PreparedTsconfigGraph,
  ProducerBuildPlan,
  SourceBuildProjection,
  SourceCheckGraph,
  SourceGovernanceGraph,
} from './types';
