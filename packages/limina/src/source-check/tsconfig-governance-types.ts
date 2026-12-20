import type { CheckerProjectParseContext } from '#checkers';
import type { PackageOwner } from '#core/workspace/actions';
import type { TsconfigOwnershipResolution } from './source-types';

export interface TsconfigScopeFacts {
  readonly configPath: string;
  // A reference-only solution has no owner requirement. A missing owner on
  // an ordinary config is an observed null and must still be diagnosed.
  readonly owner?: Pick<PackageOwner, 'name' | 'packageJsonPath'> | null;
  readonly files: readonly (readonly [string, string | null])[];
}

export interface GovernanceUnits {
  readonly configPaths: string[];
  readonly packageManifestPaths: string[];
  readonly ownerRootDir: string;
}

export interface TsconfigOverlapFacts {
  readonly fileName: string;
  readonly configPaths: string[];
  readonly packageManifestPaths: string[];
  readonly resolution?: TsconfigOwnershipResolution;
}

export interface TsconfigGovernanceCollection {
  context: CheckerProjectParseContext;
  governanceUnitsByFile: Map<string, GovernanceUnits>;
  projectFileSetsByConfigPath: Map<string, Set<string>>;
  scopes: TsconfigScopeFacts[];
}
