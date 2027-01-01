import type { ResolvedLiminaInputs } from '#config/runner';
import { readAnalysisInput } from '#utils/analysis-input';
import { hasManifestEntry } from '#utils/governance-manifest';
import { normalizeAbsolutePath } from '#utils/path';
import path from 'pathe';
import { currentIncrementalTrace } from '../../application/analysis/incremental-trace';
import { currentProfile } from '../../application/analysis/observability';
import { observeAsyncWork } from '../analysis-profile';
import { expandPackageGlobs } from './expand-package-globs';
import { getManifestPackageName, readJsonFile } from './package-manifest';
import type {
  PackageManifest,
  PackageOwner,
  WorkspacePackage,
} from './package-types';
import { isNamedWorkspacePackage } from './package-types';
import { collectWorkspaceRegionTopology } from './regions';
import { workspacePackageManagerAdapters } from './selection-policy';

function createWorkspacePackage(
  packageJsonPath: string,
  manifest = readJsonFile<PackageManifest>(packageJsonPath),
): WorkspacePackage {
  const name = getManifestPackageName(manifest);
  return {
    directory: normalizeAbsolutePath(path.dirname(packageJsonPath)),
    manifest,
    ...(name !== null && { name }),
  };
}

// Foreground admission and cold discovery must apply the same manager policy,
// including ordered exclusions, lexical aliases and missing manifests.
export async function workspacePackageDirectories(
  config: ResolvedLiminaInputs,
): Promise<Set<string>> {
  const trace = currentIncrementalTrace();
  const started = trace?.now();
  const workspace = config.governanceRoot;
  const members = new Set([workspace.rootDir]);
  let candidates = 0;
  let outcome: 'completed' | 'failed' = 'failed';
  try {
    if (workspace.kind !== 'single-package') {
      const policy =
        await workspacePackageManagerAdapters[
          workspace.packageManager
        ].readSelectionPolicy(workspace);
      const directories = await expandPackageGlobs({
        ...policy,
        rootDir: workspace.rootDir,
      });
      candidates = directories.length;
      for (const directory of directories) {
        if (
          directory !== workspace.rootDir &&
          hasManifestEntry(path.join(directory, 'package.json'))
        )
          members.add(directory);
      }
    }
    outcome = 'completed';
    return members;
  } finally {
    trace?.emit({
      kind: 'workspace-discovery',
      candidates,
      members: members.size,
      outcome,
      durationUs: trace.elapsed(started),
    });
  }
}

async function collectDeclaredWorkspacePackages(
  config: ResolvedLiminaInputs,
): Promise<WorkspacePackage[]> {
  const workspace = config.governanceRoot;
  const directories = await workspacePackageDirectories(config);
  return Array.from(directories, (directory) =>
    directory === workspace.rootDir
      ? createWorkspacePackage(workspace.manifestPath, workspace.manifest)
      : createWorkspacePackage(path.join(directory, 'package.json')),
  );
}

function compareNamedPriority(
  isLeftNamed: boolean,
  isRightNamed: boolean,
): number | null {
  if (isLeftNamed === isRightNamed) {
    return null;
  }

  return isLeftNamed ? -1 : 1;
}

function getWorkspacePackageSortKey(
  workspacePackage: WorkspacePackage,
): string {
  return workspacePackage.name ?? workspacePackage.directory;
}

function compareWorkspacePackages(
  left: WorkspacePackage,
  right: WorkspacePackage,
): number {
  const namedPriority = compareNamedPriority(
    isNamedWorkspacePackage(left),
    isNamedWorkspacePackage(right),
  );

  if (namedPriority !== null) {
    return namedPriority;
  }

  const keyOrder = getWorkspacePackageSortKey(left).localeCompare(
    getWorkspacePackageSortKey(right),
  );

  return keyOrder === 0
    ? left.directory.localeCompare(right.directory)
    : keyOrder;
}

function mergeWorkspacePackages(
  packages: readonly WorkspacePackage[],
): WorkspacePackage[] {
  const byDirectory = new Map(
    packages.map((workspacePackage) => [
      workspacePackage.directory,
      workspacePackage,
    ]),
  );
  return byDirectory.values().toArray().sort(compareWorkspacePackages);
}

export interface WorkspaceSelection {
  readonly rootDir: string;
  readonly packages: readonly WorkspacePackage[];
  readonly active: ReadonlySet<string>;
}

// Replay the admitted selection within a computation. Active manifests remain
// independent inputs, including dependency and package name changes.
export function readSelectedWorkspacePackages(
  selection: WorkspaceSelection,
): WorkspacePackage[] {
  const current: WorkspacePackage[] = [];
  for (const member of selection.packages) {
    if (!selection.active.has(member.directory)) {
      current.push(member);
      continue;
    }
    const file = path.join(member.directory, 'package.json');
    try {
      current.push(createWorkspacePackage(file));
    } catch (error) {
      if (
        member.directory === selection.rootDir ||
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        readAnalysisInput(file, () => hasManifestEntry(file), 'file')
      )
        throw error;
    }
  }
  return mergeWorkspacePackages(current);
}

export async function collectRawWorkspacePackages(
  config: ResolvedLiminaInputs,
): Promise<WorkspacePackage[]> {
  const observer = currentProfile();
  return observer === undefined
    ? mergeWorkspacePackages(await collectDeclaredWorkspacePackages(config))
    : observeAsyncWork(observer, 'workspace-package-discovery', async () =>
        mergeWorkspacePackages(await collectDeclaredWorkspacePackages(config)),
      );
}

export async function collectWorkspacePackages(
  config: ResolvedLiminaInputs,
): Promise<WorkspacePackage[]> {
  const rawPackages = await collectRawWorkspacePackages(config);
  const topology = await collectWorkspaceRegionTopology(config, {
    provider: collectRawWorkspacePackages,
    rawPackages,
  });
  return topology.packages;
}

function toPackageOwner(workspacePackage: WorkspacePackage): PackageOwner {
  return {
    directory: workspacePackage.directory,
    manifest: workspacePackage.manifest,
    ...(workspacePackage.name !== undefined && {
      name: workspacePackage.name,
    }),
    packageJsonPath: normalizeAbsolutePath(
      path.join(workspacePackage.directory, 'package.json'),
    ),
  };
}

export async function collectPackageOwners(
  config: ResolvedLiminaInputs,
): Promise<PackageOwner[]> {
  const packages = await collectWorkspacePackages(config);
  return packages
    .map(toPackageOwner)
    .sort((left, right) => right.directory.length - left.directory.length);
}
