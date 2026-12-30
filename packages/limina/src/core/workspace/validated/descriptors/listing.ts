import { tsconfigNamePattern } from '#core/tsconfig/actions';
import { normalizedJoinChild } from '#utils/path';
import type { Dirent } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { currentProfile } from '../../../../application/analysis/observability';
import { skippedDiscoveryDirectories } from '../../../discovery-patterns';
import { descriptorStamp } from '../descriptor-stamp';
import { isMissingFsError } from '../shared';
import { isJavaScriptCandidate, isSourceCandidate } from '../source-inventory';
import type { DirectoryListing, DirectoryReplay } from './types';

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

async function readListing(directory: string, watchFiles?: string[]) {
  const entries = await readDirectoryOrNull(directory);
  if (entries === null) return null;
  const markers = new Set<string>();
  let symlinkMarkers: Set<string> | undefined;
  const children: string[] = [];
  const configs: string[] = [];
  const sources: string[] = [];
  let isReusable = true;
  for (const entry of entries) {
    const { name } = entry;
    const kind =
      entry.isSymbolicLink() || isKnownDirentKind(entry)
        ? entry
        : await lstat(normalizedJoinChild(directory, name));
    if (kind.isSymbolicLink()) {
      if (!isBoundaryDescriptorName(name)) {
        watchFiles?.push(name);
        continue;
      }
      // The target can change kind without touching the containing directory.
      isReusable = false;
      const file = normalizedJoinChild(directory, name);
      if (!(await stat(file)).isFile()) {
        throw new Error(`Workspace descriptor is not a regular file: ${file}`);
      }
      markers.add(name);
      (symlinkMarkers ??= new Set()).add(name);
    } else if (kind.isDirectory()) {
      if (!skippedDiscoveryDirectories.has(name)) children.push(name);
    } else if (kind.isFile()) {
      if (isBoundaryDescriptorName(name)) markers.add(name);
      if (tsconfigNamePattern.test(name)) configs.push(name);
      if (isSourceCandidate(name))
        sources.push(normalizedJoinChild(directory, name));
      else if (watchFiles && isJavaScriptCandidate(name)) watchFiles.push(name);
    }
  }
  children.sort((left, right) => left.localeCompare(right));
  return {
    listing: {
      markers,
      ...(symlinkMarkers !== undefined && { symlinkMarkers }),
      children,
      configs,
      sources,
    },
    isReusable,
  };
}

// Only names and kinds survive a command. Every pass still evaluates current
// package boundaries, config selection, output roots and Checker families.
export async function readDirectoryListing(
  directory: string,
  stamp: string | undefined,
  replay?: DirectoryReplay,
): Promise<{ listing: DirectoryListing; reused: boolean } | null> {
  const cached = replay?.previous?.get(directory);
  if (cached && cached.stamp === stamp) {
    replay?.current.set(directory, cached);
    currentProfile()?.metric(
      'workspace.descriptor.directories-reused',
      ['invocation'],
      'items',
      1,
    );
    return { listing: cached.listing, reused: true };
  }
  currentProfile()?.metric(
    'workspace.descriptor.directories',
    ['invocation'],
    'items',
    1,
  );
  const watchFiles: string[] | undefined = replay ? [] : undefined;
  const result = await readListing(directory, watchFiles);
  if (!result) return null;
  if (
    replay &&
    stamp !== undefined &&
    result.isReusable &&
    stamp === descriptorStamp(directory)
  ) {
    replay.current.set(directory, {
      stamp,
      listing: result.listing,
      ...(watchFiles?.length && { watchFiles }),
    });
  }
  return { listing: result.listing, reused: false };
}
