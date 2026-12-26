import type {
  PackageManifest,
  WorkspacePackage,
} from '#core/workspace/actions';
import { isNamedWorkspacePackage } from '#core/workspace/actions';
import { normalizeAbsolutePath } from '#utils/path';
import { isPlainRecord } from '#utils/values';
import path from 'pathe';
import {
  createDirectoryMap,
  getAncestorDirectories,
} from '../workspace/lookup/shared';
import {
  getPackageOwnerIdentity,
  type PackageOwnerIdentity,
} from '../workspace/owner-identity';
import type { ValidatedWorkspaceContext } from '../workspace/validated-context';

type DependencySectionName =
  | 'dependencies'
  | 'devDependencies'
  | 'peerDependencies'
  | 'optionalDependencies';

export interface WorkspaceDependencyDeclaration {
  dependencyName: string;
  importer: WorkspacePackage;
  importerIdentity: PackageOwnerIdentity;
  packageJsonPath: string;
  sectionName: DependencySectionName;
  specifier: string;
}

const dependencySectionNames: readonly DependencySectionName[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

function getDependencySection(
  manifest: PackageManifest,
  sectionName: DependencySectionName,
): Record<string, string> | null {
  const section = manifest[sectionName];

  return isPlainRecord(section)
    ? Object.fromEntries(
        Object.entries(section).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : null;
}

// Package arrays belong to one validated workspace. Share the same nearest-
// first chain between the compiler evidence and the client grant decision.
const packageIndexes = new WeakMap<
  readonly WorkspacePackage[],
  {
    directories: ReadonlyMap<string, WorkspacePackage>;
    chains: Map<string, readonly WorkspacePackage[]>;
  }
>();

export function workspacePackageAncestors(
  packages: readonly WorkspacePackage[],
  owner: string,
): readonly WorkspacePackage[] {
  let index = packageIndexes.get(packages);
  if (!index) {
    index = { directories: createDirectoryMap(packages), chains: new Map() };
    packageIndexes.set(packages, index);
  }
  const directory = normalizeAbsolutePath(owner);
  const previous = index.chains.get(directory);
  if (previous) return previous;

  const parents: WorkspacePackage[] = [];
  for (const ancestor of getAncestorDirectories(directory)) {
    if (ancestor === directory) continue;
    const item = index.directories.get(ancestor);
    if (item) parents.push(item);
  }
  index.chains.set(directory, parents);
  return parents;
}

export function createWorkspaceDependencyKey(
  importerIdentity: PackageOwnerIdentity,
  dependencyName: string,
): string {
  return `${importerIdentity}\0${dependencyName}`;
}

function getWorkspacePackageJsonPath(
  workspacePackage: WorkspacePackage,
): string {
  return path.join(workspacePackage.directory, 'package.json');
}

function collectImporterSectionDeclarations(options: {
  importer: WorkspacePackage;
  importerIdentity: PackageOwnerIdentity;
  sectionName: DependencySectionName;
  workspacePackageIdentities: ReadonlyMap<string, PackageOwnerIdentity>;
}): WorkspaceDependencyDeclaration[] {
  const section = getDependencySection(
    options.importer.manifest,
    options.sectionName,
  );

  if (section === null) {
    return [];
  }

  return Object.entries(section)
    .filter(
      ([dependencyName]) =>
        options.workspacePackageIdentities.has(dependencyName) &&
        options.workspacePackageIdentities.get(dependencyName) !==
          options.importerIdentity,
    )
    .map(([dependencyName, specifier]) => ({
      dependencyName,
      importer: options.importer,
      importerIdentity: options.importerIdentity,
      packageJsonPath: getWorkspacePackageJsonPath(options.importer),
      sectionName: options.sectionName,
      specifier,
    }));
}

function collectImporterDeclarations(
  importer: WorkspacePackage,
  importerIdentity: PackageOwnerIdentity,
  workspacePackageIdentities: ReadonlyMap<string, PackageOwnerIdentity>,
): WorkspaceDependencyDeclaration[] {
  return dependencySectionNames.flatMap((sectionName) =>
    collectImporterSectionDeclarations({
      importer,
      sectionName,
      importerIdentity,
      workspacePackageIdentities,
    }),
  );
}

function compareWorkspaceDeclarations(
  left: WorkspaceDependencyDeclaration,
  right: WorkspaceDependencyDeclaration,
): number {
  const pathDifference = left.packageJsonPath.localeCompare(
    right.packageJsonPath,
  );
  if (pathDifference !== 0) {
    return pathDifference;
  }

  const dependencyDifference = left.dependencyName.localeCompare(
    right.dependencyName,
  );
  return dependencyDifference === 0
    ? left.sectionName.localeCompare(right.sectionName)
    : dependencyDifference;
}

export function collectWorkspaceDependencyDeclarations(
  context: ValidatedWorkspaceContext,
): WorkspaceDependencyDeclaration[] {
  const namedWorkspacePackages = context.packages.filter(
    isNamedWorkspacePackage,
  );
  const workspacePackageIdentities = new Map(
    namedWorkspacePackages.map((entry) => [
      entry.name,
      getPackageOwnerIdentity(context, entry.directory),
    ]),
  );
  return context.packages
    .flatMap((importer) =>
      collectImporterDeclarations(
        importer,
        getPackageOwnerIdentity(context, importer.directory),
        workspacePackageIdentities,
      ),
    )
    .sort(compareWorkspaceDeclarations);
}

export function isDependencyAuthorized(
  manifest: PackageManifest,
  packageName: string,
): boolean {
  return dependencySectionNames.some((field) => {
    const section = manifest[field];
    return (
      isPlainRecord(section) &&
      Object.hasOwn(section, packageName) &&
      typeof section[packageName] === 'string'
    );
  });
}
