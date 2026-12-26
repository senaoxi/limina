import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from './validated-context';
import { canonicalProjectedPathSync } from './validated/shared';

declare const packageOwnerIdentityBrand: unique symbol;
export type PackageOwnerIdentity = string & {
  readonly [packageOwnerIdentityBrand]: true;
};

interface OwnerIdentities {
  byDirectory: Map<string, PackageOwnerIdentity>;
  canonical: Set<PackageOwnerIdentity>;
}

// Several rule projections map every package (and each Knip issue) back to
// the same immutable validation result. Never share an index across trees.
const indexes = new WeakMap<
  ValidatedWorkspaceContext['packageIdentities'],
  OwnerIdentities
>();

function ownerIdentities({ packageIdentities }: ValidatedWorkspaceContext) {
  const previous = indexes.get(packageIdentities);
  if (previous) return previous;
  const byDirectory = new Map<string, PackageOwnerIdentity>();
  const canonical = new Set<PackageOwnerIdentity>();
  for (const item of packageIdentities) {
    const owner = item.canonicalDirectory as PackageOwnerIdentity;
    canonical.add(owner);
    for (const key of [item.package.directory, owner])
      if (!byDirectory.has(key)) byDirectory.set(key, owner);
  }
  const result = { byDirectory, canonical };
  indexes.set(packageIdentities, result);
  return result;
}

/**
Only an already validated canonical package identity can become an owner key.
*/
export function getPackageOwnerIdentity(
  context: ValidatedWorkspaceContext,
  directory: string,
): PackageOwnerIdentity {
  const normalized = normalizeAbsolutePath(directory);
  const identity = ownerIdentities(context).byDirectory.get(normalized);
  if (identity === undefined)
    throw new Error(`No validated package owner at ${directory}.`);
  return identity;
}

/**
Knip paths are provenance inputs; resolve them against validated owners first.
*/
export function findPackageOwnerIdentity(
  context: ValidatedWorkspaceContext,
  manifestPath: string,
): PackageOwnerIdentity | undefined {
  if (path.basename(manifestPath) !== 'package.json') return undefined;
  // The manifest may itself be a symlink; its target does not relocate the package owner.
  const normalized = canonicalProjectedPathSync(path.dirname(manifestPath));
  const owner = normalized as PackageOwnerIdentity;
  return ownerIdentities(context).canonical.has(owner) ? owner : undefined;
}
/**
Keep source provenance on the validated owner's retained lexical path.
*/
export function projectToPackageOwnerPath(
  pathIndex: WorkspaceRegionPathIndex,
  filePath: string,
): string | null {
  const classification = pathIndex.classifyPath(filePath);
  const owner = classification.package;
  if (owner === null) return null;
  const canonicalOwner = pathIndex.classifyPath(owner.directory).canonicalPath;
  return normalizeAbsolutePath(
    path.join(
      owner.directory,
      path.relative(canonicalOwner, classification.canonicalPath),
    ),
  );
}
