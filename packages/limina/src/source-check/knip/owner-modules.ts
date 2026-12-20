import type { PackageOwner } from '#core/workspace/actions';
import type { WorkspaceLookupIndex } from '../../core/workspace/lookup';
import {
  getPackageOwnerIdentity,
  projectToPackageOwnerPath,
} from '../../core/workspace/owner-identity';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../../core/workspace/validated-context';
import type { OwnerSourceModuleSet } from './unused/types';

export function collectOwnerSourceModuleSets(options: {
  sourceProjectEntries: readonly { fileNames: string[] }[];
  workspaceLookup: WorkspaceLookupIndex;
  workspaceContext: ValidatedWorkspaceContext;
  pathIndex: WorkspaceRegionPathIndex;
}): OwnerSourceModuleSet[] {
  const filesByOwner = new Map<PackageOwner, Set<string>>();
  for (const entry of options.sourceProjectEntries) {
    for (const fileName of entry.fileNames) {
      const file = projectToPackageOwnerPath(options.pathIndex, fileName);
      if (file === null) continue;
      const owner = options.workspaceLookup.findOwnerForFile(file);
      if (owner === null) continue;
      let files = filesByOwner.get(owner);
      if (files === undefined) {
        files = new Set();
        filesByOwner.set(owner, files);
      }
      files.add(file);
    }
  }
  return filesByOwner
    .entries()
    .map(([owner, files]) => ({
      checkUnusedFiles: Object.hasOwn(owner.manifest, 'exports'),
      files: [...files].sort((left, right) => left.localeCompare(right)),
      owner,
      ownerIdentity: getPackageOwnerIdentity(
        options.workspaceContext,
        owner.directory,
      ),
    }))
    .toArray()
    .sort((left, right) =>
      left.owner.packageJsonPath.localeCompare(right.owner.packageJsonPath),
    );
}
