import { createHash } from 'node:crypto';
import type { BigIntStats as FileSystemStats } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { normalizedJoinChild } from '../path';
import {
  lstatIfPresent,
  projectedCanonicalPath,
  statsIdentity,
} from './boundary-shared';
import {
  type MutationAuthority,
  MutationBoundaryError,
  type MutationNodeIdentity,
  type RegularFileMutationIdentity,
} from './boundary-types';

type FileHandle = Awaited<ReturnType<typeof open>>;

function isIdentitiesMatch(options: {
  after: FileSystemStats;
  before: FileSystemStats;
  expected: FileSystemStats;
}): boolean {
  return (
    options.expected.dev === options.before.dev &&
    options.expected.ino === options.before.ino &&
    options.before.dev === options.after.dev &&
    options.before.ino === options.after.ino
  );
}

function isFileMetadataMatches(
  before: FileSystemStats,
  after: FileSystemStats,
): boolean {
  return before.nlink === after.nlink && before.size === after.size;
}

function assertStableFileIdentity(options: {
  after: FileSystemStats;
  before: FileSystemStats;
  expected: FileSystemStats;
  targetPath: string;
}): void {
  if (
    !isIdentitiesMatch(options) ||
    !isFileMetadataMatches(options.before, options.after)
  ) {
    throw new MutationBoundaryError(
      `Regular file identity drifted while it was inspected: ${options.targetPath}.`,
    );
  }
}

async function readFileContents(
  handle: FileHandle,
  size: bigint,
): Promise<Buffer> {
  if (size <= 0n || size > 64n * 1024n) return handle.readFile();

  // Reuse the open handle's stat for small outputs. A positioned short read
  // leaves the cursor at zero for the full read.
  const buffer = Buffer.allocUnsafe(Number(size));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  return bytesRead === buffer.length ? buffer : handle.readFile();
}

async function readStableFile(options: {
  handle: FileHandle;
  pathStats: FileSystemStats;
  targetPath: string;
}): Promise<{ before: FileSystemStats; content: Buffer }> {
  const before = await options.handle.stat({ bigint: true });
  const content = await readFileContents(options.handle, before.size);
  const after = await options.handle.stat({ bigint: true });
  assertStableFileIdentity({
    after,
    before,
    expected: options.pathStats,
    targetPath: options.targetPath,
  });
  return { before, content };
}

async function captureRegularFileIdentity(
  targetPath: string,
  pathStats: FileSystemStats,
): Promise<RegularFileMutationIdentity> {
  const handle = await open(targetPath, 'r');

  try {
    const { before, content } = await readStableFile({
      handle,
      pathStats,
      targetPath,
    });
    return {
      ...statsIdentity(before),
      hash: createHash('sha256').update(content).digest('hex'),
      kind: 'file',
      length: content.byteLength,
      mode: Number(before.mode) & 0o7777,
      nlink: Number(before.nlink),
    };
  } finally {
    await handle.close();
  }
}

function createMissingIdentity(options: {
  authority: MutationAuthority;
  path: string;
}): MutationNodeIdentity {
  return {
    canonicalProjection: projectedCanonicalPath(
      options.authority,
      options.path,
    ),
    kind: 'missing',
    path: options.path,
  };
}

function createDirectoryIdentity(options: {
  authority: MutationAuthority;
  path: string;
  stats: FileSystemStats;
}): MutationNodeIdentity {
  return {
    ...statsIdentity(options.stats),
    canonicalPath: projectedCanonicalPath(options.authority, options.path),
    diagnosticNlink: Number(options.stats.nlink),
    kind: 'directory',
  };
}

function assertNotSymbolicLink(
  pathValue: string,
  stats: FileSystemStats,
): void {
  if (stats.isSymbolicLink()) {
    throw new MutationBoundaryError(
      `Mutation boundary contains a symbolic link or junction: ${pathValue}.`,
    );
  }
}

async function captureExistingNodeIdentity(options: {
  authority: MutationAuthority;
  path: string;
  stats: FileSystemStats;
}): Promise<MutationNodeIdentity> {
  assertNotSymbolicLink(options.path, options.stats);

  if (options.stats.isDirectory()) {
    return createDirectoryIdentity(options);
  }

  if (options.stats.isFile()) {
    return captureRegularFileIdentity(options.path, options.stats);
  }

  throw new MutationBoundaryError(
    `Mutation boundary contains an unsupported filesystem node: ${options.path}.`,
  );
}

export async function captureNodeIdentity(options: {
  authority: MutationAuthority;
  observedStats?: { readonly stats: FileSystemStats | undefined };
  path: string;
}): Promise<MutationNodeIdentity> {
  const stats =
    options.observedStats === undefined
      ? await lstatIfPresent(options.path)
      : options.observedStats.stats;
  return stats === undefined
    ? createMissingIdentity(options)
    : captureExistingNodeIdentity({ ...options, stats });
}

const snapshotEntryConcurrency = 16;

async function readDirectoryEntryPaths(rootPath: string): Promise<string[]> {
  const names = await readdir(rootPath);
  return names.map((name) => normalizedJoinChild(rootPath, name));
}

export async function walkDirectorySubtree(options: {
  authority: MutationAuthority;
  concurrency?: number;
  entries: Map<string, MutationNodeIdentity>;
  rootPath: string;
  verifiedDirectories: Map<string, boolean>;
}): Promise<void> {
  const entryConcurrency = options.concurrency ?? snapshotEntryConcurrency;
  const pendingEntries = await readDirectoryEntryPaths(options.rootPath);
  const completed = Promise.withResolvers<void>();
  let nextEntry = 0;
  let active = 0;
  let failure: { error: unknown } | undefined;

  async function visit(entryPath: string): Promise<void> {
    try {
      const identity = await captureNodeIdentity({
        authority: options.authority,
        path: entryPath,
      });
      options.entries.set(entryPath, identity);
      if (failure === undefined && identity.kind === 'directory') {
        options.verifiedDirectories.set(entryPath, true);
        const children = await readDirectoryEntryPaths(entryPath);
        for (const child of children) pendingEntries.push(child);
      }
    } catch (error) {
      failure ??= { error };
    } finally {
      active -= 1;
      schedule();
    }
  }

  function schedule(): void {
    while (failure === undefined && active < entryConcurrency) {
      const entryPath = pendingEntries[nextEntry];
      if (entryPath === undefined) break;
      nextEntry += 1;
      active += 1;
      visit(entryPath);
    }
    if (active > 0) return;
    if (failure === undefined) completed.resolve();
    else completed.reject(failure.error);
  }

  schedule();
  return completed.promise;
}
