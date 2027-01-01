import type { ResolvedLiminaInputs } from '#config/runner';
import type { PackageManifest } from '../../actions';
import type {
  ExtendedPackageScope,
  PackageScopeRegionBoundary,
  WorkspaceRootRegionBoundary,
} from '../../regions';
import type { CompiledExclusionRule } from '../exclusions';
import type { WorkspaceDescriptorCandidate } from '../types';

export interface DirectoryListing {
  readonly markers: ReadonlySet<string>;
  readonly symlinkMarkers?: ReadonlySet<string>;
  readonly children: readonly string[];
  readonly configs: readonly string[];
  readonly sources: readonly string[];
}

interface StampedListing {
  readonly watchFiles?: readonly string[];
  readonly stamp: string;
  readonly listing: DirectoryListing;
}

export interface DirectoryReplay {
  readonly nestedManifests?:
    | Map<string, { text: string; manifest: PackageManifest }>
    | undefined;
  // Available only to a healthy daemon generation for covered directories.
  readonly coveredDirectory?: (directory: string) => string | undefined;
  readonly previous?: ReadonlyMap<string, StampedListing>;
  readonly current: Map<string, StampedListing>;
}

export interface PackageIslandCollection {
  descriptorStamps: Map<string, string | undefined>;
  sourceCandidates: string[];
  sourceDirectories: string[];
  boundaries: PackageScopeRegionBoundary[];
  descriptors: WorkspaceDescriptorCandidate[];
  extendedScopes: ExtendedPackageScope[];
  workspaceBoundaries: WorkspaceRootRegionBoundary[];
}

export interface IslandWalkContext {
  canonicalChildRoots: ReadonlySet<string>;
  childRoots: ReadonlySet<string>;
  replay?: DirectoryReplay;
  runIo?: <T>(operation: () => Promise<T>) => Promise<T>;
  config: ResolvedLiminaInputs;
  ownerRootDir: string;
  result: PackageIslandCollection;
  rules: readonly CompiledExclusionRule[];
  workspacePackageRoots: ReadonlySet<string>;
}
