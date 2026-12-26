import { normalizeAbsolutePath } from '#utils/path';
import { realpath } from 'node:fs/promises';
import path from 'pathe';
import { currentProfile } from '../../../../application/analysis/observability';
import { descriptorStamp } from '../descriptor-stamp';
import { createDescriptorCandidate } from '../shared';
import { isAddPackageDescriptor, isAddWorkspaceDescriptor } from './boundaries';
import { readDirectoryListing } from './listing';
import type { IslandWalkContext } from './types';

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
  configs: readonly string[],
): Promise<void> {
  const descriptors = await Promise.all(
    configs.map((name) =>
      createDescriptorCandidate({
        config: context.config,
        kind: 'tsconfig',
        ownerDirectory: context.ownerRootDir,
        path: path.join(directory, name),
        rootDir: directory,
      }),
    ),
  );
  context.result.descriptors.push(...descriptors);
}

async function isProcessDirectoryDescriptors(options: {
  context: IslandWalkContext;
  directory: string;
  isOwnerRoot: boolean;
  markers: ReadonlySet<string>;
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
): Promise<void> {
  const previous = context.replay?.previous?.get(directory);
  const covered = previous && context.replay?.coveredDirectory?.(directory);
  // A listing is shared across the walk. A child package's own listing
  // never authorizes a parent to cross its lexical or physical cut.
  if (
    !isOwnerRoot &&
    (await isCrossesChildPackageBoundary(context, directory, covered))
  )
    return;
  const stamp = covered ? previous.stamp : descriptorStamp(directory);
  context.result.descriptorStamps.set(directory, stamp);
  const read = await readDirectoryListing(directory, stamp, context.replay);
  if (read === null) return;
  const { markers, sources, children, configs } = read.listing;
  for (const name of markers) {
    const file = path.join(directory, name);
    context.result.descriptorStamps.set(file, descriptorStamp(file));
  }
  if (
    await isProcessDirectoryDescriptors({
      context,
      directory,
      isOwnerRoot,
      markers,
    })
  )
    return;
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
  await addTsconfigDescriptors(context, directory, configs);
  for (const name of children)
    await walkPackageIsland(context, path.join(directory, name), false);
}
