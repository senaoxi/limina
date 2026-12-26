import type { PackageOwner } from '#core/workspace/actions';

export interface TsconfigScopeFacts {
  readonly configPath: string;
  // A reference-only solution has no owner requirement. A missing owner on
  // an ordinary config is an observed null and must still be diagnosed.
  readonly owner?: Pick<PackageOwner, 'name' | 'packageJsonPath'> | null;
  readonly files: readonly (readonly [string, string | null])[];
}

export interface TsconfigGovernanceCollection {
  scopes: TsconfigScopeFacts[];
}
