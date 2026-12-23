import type { PackageOwner } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import type { SourceProjectEntry } from '../../core/facts/source-entries';
import { isDeclarationFile } from '../../core/import-graph/declaration-classifier';
import type { WorkspaceLookupIndex } from '../../core/workspace/lookup';
import {
  getPackageOwnerIdentity,
  projectToPackageOwnerPath,
} from '../../core/workspace/owner-identity';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../../core/workspace/validated-context';
import type { KnipSourceProject, OwnerSourceModuleSet } from './unused/types';

type SourceInput = Pick<SourceProjectEntry, 'fileNames'> &
  Partial<
    Pick<SourceProjectEntry, 'project' | 'checkerNames' | 'sourceConfigPath'>
  >;

function projectInput(
  entry: SourceInput,
  members: string[],
): KnipSourceProject | undefined {
  const project = entry.project;
  if (!project) return undefined;
  const { options } = project;
  const configPath = entry.sourceConfigPath ?? project.resolverConfigPath;
  const pathsBasePath: unknown = options.pathsBasePath;
  const base =
    options.baseUrl ??
    (typeof pathsBasePath === 'string'
      ? pathsBasePath
      : path.dirname(configPath));
  const paths = Object.fromEntries(
    Object.entries(options.paths ?? {}).map(([key, targets]) => [
      key,
      targets.map((target) =>
        normalizeAbsolutePath(path.resolve(base, target)),
      ),
    ]),
  );
  return {
    configPath,
    paths,
    members: members.sort(compareCodeUnits),
    configClosure: project.configClosure
      .map((item) => item.filePath)
      .sort(compareCodeUnits),
    checkers: entry.checkerNames ?? [],
    rootDir: options.rootDir,
    outDir: options.outDir,
  };
}

export function collectOwnerSourceModuleSets(options: {
  sourceProjectEntries: readonly SourceInput[];
  workspaceLookup: WorkspaceLookupIndex;
  workspaceContext: ValidatedWorkspaceContext;
  pathIndex: WorkspaceRegionPathIndex;
}): OwnerSourceModuleSet[] {
  const filesByOwner = new Map<PackageOwner, Set<string>>();
  const projects = new Map<PackageOwner, KnipSourceProject[]>();
  for (const entry of options.sourceProjectEntries) {
    const members = new Map<PackageOwner, string[]>();
    for (const name of entry.fileNames) {
      const file = projectToPackageOwnerPath(options.pathIndex, name);
      if (file === null) continue;
      const owner = options.workspaceLookup.findOwnerForFile(file);
      if (owner === null) continue;
      const inputs = members.get(owner) ?? [];
      inputs.push(file);
      members.set(owner, inputs);
      const files = filesByOwner.get(owner) ?? new Set<string>();
      if (!isDeclarationFile(file) && !file.endsWith('.json')) files.add(file);
      filesByOwner.set(owner, files);
    }
    for (const [owner, files] of members) {
      const input = projectInput(entry, files);
      if (!input) continue;
      const configs = projects.get(owner) ?? [];
      configs.push(input);
      projects.set(owner, configs);
    }
  }
  return [...filesByOwner]
    .map(([owner, files]) => ({
      files: [...files].sort(compareCodeUnits),
      owner,
      projects: (projects.get(owner) ?? []).sort((a, b) =>
        compareCodeUnits(a.configPath, b.configPath),
      ),
      ownerIdentity: getPackageOwnerIdentity(
        options.workspaceContext,
        owner.directory,
      ),
    }))
    .sort((a, b) => compareCodeUnits(a.ownerIdentity, b.ownerIdentity));
}
