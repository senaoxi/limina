import { tsconfigNamePattern } from '#core/tsconfig/actions';
import { normalizeAbsolutePath } from '#utils/path';
import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'pathe';
import { skippedDiscoveryDirectories } from '../../../discovery-patterns';
import { descriptorStamp } from '../descriptor-stamp';
import { createDescriptorCandidate, isMissingFsError } from '../shared';
import { isAddPackageDescriptor, isAddWorkspaceDescriptor } from './boundaries';
import type {
  DirectoryEntries,
  DirectoryEntryStats,
  IslandWalkContext,
} from './types';

function hasChildPackageRoot(options: {
  childRoots: readonly string[];
  directory: string;
}): boolean {
  const directory = normalizeAbsolutePath(options.directory);
  return options.childRoots.some(
    (childRoot) => normalizeAbsolutePath(childRoot) === directory,
  );
}

async function isCrossesChildPackageBoundary(
  context: IslandWalkContext,
  directory: string,
): Promise<boolean> {
  return (
    (context.childRoots.length > 0 &&
      hasChildPackageRoot({ childRoots: context.childRoots, directory })) ||
    (context.canonicalChildRoots.size > 0 &&
      context.canonicalChildRoots.has(
        normalizeAbsolutePath(await realpath(directory)),
      ))
  );
}

async function readDirectoryOrNull(
  directory: string,
): Promise<Dirent[] | null> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
}

function isBoundaryDescriptorName(name: string): boolean {
  return name === 'package.json' || name === 'pnpm-workspace.yaml';
}

function isKnownDirentKind(entry: Dirent): boolean {
  return (
    entry.isFile() ||
    entry.isDirectory() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice() ||
    entry.isFIFO() ||
    entry.isSocket()
  );
}

async function addDirectoryEntry(
  names: DirectoryEntries,
  directory: string,
  entry: Dirent,
): Promise<void> {
  if (entry.isSymbolicLink()) {
    if (!isBoundaryDescriptorName(entry.name)) return;
    names.set(
      entry.name,
      await readDescriptorTarget(path.join(directory, entry.name)),
    );
    return;
  }
  if (isKnownDirentKind(entry)) {
    names.set(entry.name, entry);
    return;
  }
  names.set(entry.name, await lstat(path.join(directory, entry.name)));
}

async function readDescriptorTarget(
  entryPath: string,
): Promise<DirectoryEntryStats> {
  const target = await stat(entryPath);
  if (!target.isFile()) {
    throw new Error(`Workspace descriptor is not a regular file: ${entryPath}`);
  }
  return target;
}

async function readDirectoryEntries(
  directory: string,
): Promise<DirectoryEntries | null> {
  const entries = await readDirectoryOrNull(directory);
  if (entries === null) return null;
  const names: DirectoryEntries = new Map();
  for (const entry of entries) {
    await addDirectoryEntry(names, directory, entry);
  }
  return names;
}

function isTsconfigEntry(name: string, stats: DirectoryEntryStats): boolean {
  return stats.isFile() && tsconfigNamePattern.test(name);
}

async function addTsconfigDescriptors(options: {
  context: IslandWalkContext;
  directory: string;
  names: ReadonlyMap<string, DirectoryEntryStats>;
}): Promise<void> {
  const configNames = [...options.names]
    .filter(([name, stats]) => isTsconfigEntry(name, stats))
    .map(([name]) => name);
  const descriptors = await Promise.all(
    configNames.map((name) =>
      createDescriptorCandidate({
        config: options.context.config,
        kind: 'tsconfig',
        ownerDirectory: options.context.ownerRootDir,
        path: path.join(options.directory, name),
        rootDir: options.directory,
      }),
    ),
  );
  options.context.result.descriptors.push(...descriptors);
}

function isWalkableDirectory(
  name: string,
  stats: DirectoryEntryStats,
): boolean {
  return stats.isDirectory() && !skippedDiscoveryDirectories.has(name);
}

async function walkChildren(options: {
  context: IslandWalkContext;
  directory: string;
  names: ReadonlyMap<string, DirectoryEntryStats>;
}): Promise<void> {
  const childNames = [...options.names]
    .filter(([name, stats]) => isWalkableDirectory(name, stats))
    .map(([name]) => name)
    .sort((left, right) => left.localeCompare(right));
  for (const name of childNames) {
    await walkPackageIsland(
      options.context,
      path.join(options.directory, name),
      false,
    );
  }
}

async function isProcessDirectoryDescriptors(options: {
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  names: DirectoryEntries;
}): Promise<boolean> {
  const isWorkspaceBoundary = await isAddWorkspaceDescriptor(options);
  // A workspace descriptor may stop descent in a directory that also has a
  // package manifest. Retain both descriptors for package-scope invalidation.
  const isPackageBoundary = await isAddPackageDescriptor({
    ...options,
    workspaceBoundary: isWorkspaceBoundary,
  });
  return isWorkspaceBoundary || isPackageBoundary;
}

async function isBlockedChildDirectory(options: {
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
}): Promise<boolean> {
  return (
    !options.isOwnerRoot &&
    isCrossesChildPackageBoundary(options.context, options.directory)
  );
}

async function prepareDirectoryWalk(options: {
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
}): Promise<DirectoryEntries | null> {
  const isBlocked = await isBlockedChildDirectory(options);
  if (isBlocked) return null;
  const { directory, context } = options;
  context.result.descriptorStamps.set(directory, descriptorStamp(directory));
  const entries = await readDirectoryEntries(directory);
  for (const name of ['package.json', 'pnpm-workspace.yaml']) {
    if (!entries?.has(name)) continue;
    const file = path.join(directory, name);
    context.result.descriptorStamps.set(file, descriptorStamp(file));
  }
  return entries;
}

async function processDirectoryWalk(options: {
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  names: DirectoryEntries;
}): Promise<void> {
  const isBoundary = await isProcessDirectoryDescriptors(options);
  if (isBoundary) return;
  await addTsconfigDescriptors(options);
  await walkChildren(options);
}

export async function walkPackageIsland(
  context: IslandWalkContext,
  directory: string,
  isOwnerRoot: boolean,
): Promise<void> {
  const names = await prepareDirectoryWalk({ context, directory, isOwnerRoot });
  if (names === null) return;
  await processDirectoryWalk({ context, directory, isOwnerRoot, names });
}
