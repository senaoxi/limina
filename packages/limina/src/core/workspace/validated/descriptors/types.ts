import type { ResolvedLiminaInputs } from '#config/runner';
import type {
  ExtendedPackageScope,
  PackageScopeRegionBoundary,
  WorkspaceRootRegionBoundary,
} from '../../regions';
import type { CompiledExclusionRule } from '../exclusions';
import type { WorkspaceDescriptorCandidate } from '../types';

export interface PackageIslandCollection {
  descriptorStamps: Map<string, string | undefined>;
  boundaries: PackageScopeRegionBoundary[];
  descriptors: WorkspaceDescriptorCandidate[];
  extendedScopes: ExtendedPackageScope[];
  workspaceBoundaries: WorkspaceRootRegionBoundary[];
}

export interface IslandWalkContext {
  canonicalChildRoots: ReadonlySet<string>;
  childRoots: readonly string[];
  config: ResolvedLiminaInputs;
  ownerRootDir: string;
  result: PackageIslandCollection;
  rules: readonly CompiledExclusionRule[];
}

export interface DirectoryEntryStats {
  isDirectory(): boolean;
  isFile(): boolean;
}
export type DirectoryEntries = Map<string, DirectoryEntryStats>;
