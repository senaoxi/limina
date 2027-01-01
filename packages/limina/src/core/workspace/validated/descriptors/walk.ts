import { normalizeAbsolutePath, normalizedJoinChild } from '#utils/path';
import { realpath } from 'node:fs/promises';
import { currentProfile } from '../../../../application/analysis/observability';
import { descriptorStamp } from '../descriptor-stamp';
import { createDescriptorCandidate } from '../shared';
import { isAddPackageDescriptor, isAddWorkspaceDescriptor } from './boundaries';
import { readDirectoryListing } from './listing';
import type { IslandWalkContext, PackageIslandCollection } from './types';

export function createIslandResult(): PackageIslandCollection {
  return {
    boundaries: [],
    descriptors: [],
    extendedScopes: [],
    descriptorStamps: new Map(),
    sourceCandidates: [],
    sourceDirectories: [],
    workspaceBoundaries: [],
  };
}

function mergeIslandResult(
  target: PackageIslandCollection,
  child: PackageIslandCollection,
): void {
  for (const [key, value] of child.descriptorStamps) {
    target.descriptorStamps.set(key, value);
  }
  for (const item of child.boundaries) target.boundaries.push(item);
  for (const item of child.descriptors) target.descriptors.push(item);
  for (const item of child.extendedScopes) target.extendedScopes.push(item);
  for (const item of child.sourceCandidates) target.sourceCandidates.push(item);
  for (const item of child.sourceDirectories)
    target.sourceDirectories.push(item);
  for (const item of child.workspaceBoundaries)
    target.workspaceBoundaries.push(item);
}

async function isCrossesChildPackageBoundary(
  context: IslandWalkContext,
  directory: string,
  physical?: string,
): Promise<boolean> {
  return (
    context.childRoots.has(normalizeAbsolutePath(directory)) ||
    (context.canonicalChildRoots.size > 0 &&
      context.canonicalChildRoots.has(
        physical ?? normalizeAbsolutePath(await realpath(directory)),
      ))
  );
}

async function addTsconfigDescriptors(
  context: IslandWalkContext,
  directory: string,
  canonicalDirectory: string | undefined,
  configs: readonly string[],
): Promise<void> {
  if (configs.length === 0) return;
  const descriptors = await Promise.all(
    configs.map((name) =>
      createDescriptorCandidate({
        ...(canonicalDirectory !== undefined && {
          canonicalPath: normalizedJoinChild(canonicalDirectory, name),
        }),
        config: context.config,
        kind: 'tsconfig',
        ownerDirectory: context.ownerRootDir,
        path: normalizedJoinChild(directory, name),
        rootDir: directory,
      }),
    ),
  );
  context.result.descriptors.push(...descriptors);
}

async function isProcessDirectoryDescriptors(options: {
  canonicalDirectory?: string;
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  markers: ReadonlySet<string>;
  symlinkMarkers?: ReadonlySet<string>;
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

export async function walkPackageIsland(
  context: IslandWalkContext,
  directory: string,
  isOwnerRoot: boolean,
  canonicalDirectory?: string,
): Promise<void> {
  const previous = context.replay?.previous?.get(directory);
  const covered = previous && context.replay?.coveredDirectory?.(directory);
  const physical = covered ?? canonicalDirectory;
  // A listing is shared across the walk. A child package's own listing
  // never authorizes a parent to cross its lexical or physical cut.
  if (
    !isOwnerRoot &&
    (await isCrossesChildPackageBoundary(context, directory, physical))
  )
    return;

  const runIo = context.runIo ?? ((operation) => operation());
  const children = await runIo(async () => {
    const stamp = covered ? previous.stamp : descriptorStamp(directory);
    context.result.descriptorStamps.set(directory, stamp);
    const read = await readDirectoryListing(directory, stamp, context.replay);
    if (read === null) return null;
    const {
      markers,
      symlinkMarkers,
      sources,
      children: subDirectories,
      configs,
    } = read.listing;
    for (const name of markers) {
      const file = normalizedJoinChild(directory, name);
      context.result.descriptorStamps.set(file, descriptorStamp(file));
    }
    if (
      await isProcessDirectoryDescriptors({
        ...(physical !== undefined && { canonicalDirectory: physical }),
        context,
        directory,
        isOwnerRoot,
        markers,
        symlinkMarkers,
      })
    )
      return null;
    // A completed listing without a package cut owns future members, even
    // when it contains no source or config yet. Outputs are projected later.
    context.result.sourceDirectories.push(directory);
    currentProfile()?.metric(
      read.reused
        ? 'workspace.descriptor.source-candidates-reused'
        : 'workspace.descriptor.source-candidates',
      ['invocation'],
      'items',
      sources.length,
    );
    for (const file of sources) context.result.sourceCandidates.push(file);
    await addTsconfigDescriptors(context, directory, physical, configs);
    return subDirectories;
  });

  if (children === null || children.length === 0) return;
  if (children.length === 1) {
    const name = children[0]!;
    await walkPackageIsland(
      context,
      normalizedJoinChild(directory, name),
      false,
      physical === undefined ? undefined : normalizedJoinChild(physical, name),
    );
    return;
  }

  // Run child subtrees concurrently while merging results in sorted order to
  // preserve deterministic pre-order DFS output.
  const childResults = await Promise.all(
    children.map(async (name) => {
      const childResult = createIslandResult();
      await walkPackageIsland(
        { ...context, result: childResult },
        normalizedJoinChild(directory, name),
        false,
        physical === undefined
          ? undefined
          : normalizedJoinChild(physical, name),
      );
      return childResult;
    }),
  );
  for (const childResult of childResults) {
    mergeIslandResult(context.result, childResult);
  }
}
