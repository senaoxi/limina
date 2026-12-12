import type { ResolvedLiminaConfig } from '#config/runner';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import { isDependencyAuthorized } from '../core/packages/authority';
import { findMatchingWorkspaceRootDependencyGrant } from './import-authority-grants';
import type {
  PackageImportAuthorizationResolution,
  PackageImportValidationOptions,
} from './source-types';

export function getWorkspacePackageJsonPath(
  workspacePackage: WorkspacePackage,
): string {
  return normalizeAbsolutePath(
    path.join(workspacePackage.directory, 'package.json'),
  );
}

function collectIntermediateWorkspacePackages(options: {
  config: ResolvedLiminaConfig;
  owner: PackageOwner;
  packages: WorkspacePackage[];
}): WorkspacePackage[] {
  const ownerDirectory = normalizeAbsolutePath(options.owner.directory);
  const rootDirectory = normalizeAbsolutePath(options.config.rootDir);

  return options.packages
    .filter((workspacePackage) => {
      const directory = normalizeAbsolutePath(workspacePackage.directory);
      return (
        directory !== ownerDirectory &&
        directory !== rootDirectory &&
        isPathInsideDirectory(ownerDirectory, directory)
      );
    })
    .sort(
      (left, right) =>
        normalizeAbsolutePath(right.directory).length -
        normalizeAbsolutePath(left.directory).length,
    );
}

export function findWorkspaceRootPackage(options: {
  config: ResolvedLiminaConfig;
  packages: WorkspacePackage[];
}): WorkspacePackage | null {
  const rootDirectory = normalizeAbsolutePath(options.config.rootDir);

  return (
    options.packages.find(
      (workspacePackage) =>
        normalizeAbsolutePath(workspacePackage.directory) === rootDirectory,
    ) ?? null
  );
}

export function resolvePackageImportAuthorization(
  options: PackageImportValidationOptions,
  packageName: string,
): PackageImportAuthorizationResolution {
  const { owner, rootPackage } = options;
  const authorityManifestPaths = [owner.packageJsonPath];
  if (isDependencyAuthorized(owner.manifest, packageName)) {
    return { authorityManifestPaths, authorized: true };
  }

  const matchedGrant = findMatchingWorkspaceRootDependencyGrant(
    options,
    packageName,
  );
  if (
    !matchedGrant ||
    !rootPackage ||
    normalizeAbsolutePath(rootPackage.directory) ===
      normalizeAbsolutePath(owner.directory)
  ) {
    return {
      authorityManifestPaths,
      authorized: false,
      ...(matchedGrant && { matchedGrant }),
    };
  }

  const intermediatePackages = collectIntermediateWorkspacePackages(options);
  for (const entry of intermediatePackages)
    authorityManifestPaths.push(getWorkspacePackageJsonPath(entry));
  authorityManifestPaths.push(getWorkspacePackageJsonPath(rootPackage));
  const intermediateDependencyPackage = intermediatePackages.find((entry) =>
    isDependencyAuthorized(entry.manifest, packageName),
  );
  if (intermediateDependencyPackage) {
    return {
      authorityManifestPaths,
      authorized: false,
      intermediateDependencyPackage,
      matchedGrant,
    };
  }
  return {
    authorityManifestPaths,
    authorized: isDependencyAuthorized(rootPackage.manifest, packageName),
    matchedGrant,
  };
}
