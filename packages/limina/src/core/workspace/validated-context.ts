export {
  collectValidatedWorkspaceContext,
  collectWorkspaceInputSnapshot,
} from './validated/create';
export type { DirectoryReplay } from './validated/descriptors/types';
export { readWorkspaceTsconfigOutputRoot } from './validated/outputs/read';
export {
  WorkspaceRegionPathIndex,
  classifyPathWithinContext,
  isPathInsideValidatedPackage,
} from './validated/path-index';
export { bindWorkspaceSelection } from './validated/source-inventory';
export type {
  ReadableWorkspaceTsconfigCandidate,
  ValidatedWorkspaceContext,
  WorkspaceDescriptorCandidate,
  WorkspaceDescriptorKind,
  WorkspaceIndexMetricsRecorder,
  WorkspaceOutputMutationAuthority,
  WorkspacePackageIdentity,
  WorkspacePathClassification,
  WorkspaceTsconfigOutputRootRead,
} from './validated/types';
export { ignoredWatchNames, isIgnoredWatchPath } from './validated/watch-plan';
export {
  WorkspaceWatchScope,
  type WorkspaceSourceLink,
} from './validated/watch-scope';
