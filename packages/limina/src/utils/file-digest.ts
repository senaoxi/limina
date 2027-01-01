import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import {
  formatConfigFileStamp,
  liveConfigFileStamp,
} from './config-file-stamp';
import { normalizeAbsolutePath } from './path';

interface FileDigest {
  hash: string;
  length: number;
}

type DigestTable = Map<string, { stamp: string; content: FileDigest }>;
const MAX_STANDALONE_DIGESTS = 4096;
const checkDigests = new AsyncLocalStorage<DigestTable>();
const standaloneDigests: DigestTable = new Map();
const nodeExecutable = process.execPath;

interface NodeExecutableIdentity {
  path: string;
  runtime: string;
  stamp: string;
  mode: number;
}

// For managed execution only the running interpreter can use its live
// POSIX stamp. The analysis cache qualifies its own inputs separately.
export function nodeExecutableIdentity(
  file: string,
): NodeExecutableIdentity | null {
  if (file !== nodeExecutable || process.platform === 'win32') return null;
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || stat.dev === 0n || stat.nlink !== 1n) return null;
  const stamp = formatConfigFileStamp(stat);
  if (stamp === undefined || realpathSync.native(file) !== file) return null;
  return {
    path: file,
    runtime: process.version,
    stamp,
    mode: Number(stat.mode),
  };
}

export async function withCheckFileDigests<T>(
  run: () => Promise<T>,
): Promise<T> {
  const digests: DigestTable = new Map();
  try {
    return await checkDigests.run(digests, run);
  } finally {
    digests.clear();
  }
}

export function digestFile(file: string): FileDigest {
  return readDigest(file);
}

// A content digest starts with a fresh read. Only later reads in this check can reuse it.
export function digestCheckInput(file: string): FileDigest {
  return readDigest(file, checkDigests.getStore());
}

// Source may share bytes read in this check, never a standalone tool entry.
// A replay round can hold an earlier path stat. Confirm the live binding too.
export function verifiedCheckFileDigest(
  file: string,
  stamp: string,
): string | undefined {
  const cached = checkDigests.getStore()?.get(file);
  return cached?.stamp === stamp && liveConfigFileStamp(file) === stamp
    ? cached.content.hash
    : undefined;
}

export function stampedDigestFile(file: string): FileDigest {
  const digests = checkDigests.getStore() ?? standaloneDigests;
  const key = normalizeAbsolutePath(file);
  const cached = digests.get(key);
  if (cached !== undefined && cached.stamp === liveConfigFileStamp(file)) {
    if (digests === standaloneDigests) {
      digests.delete(key);
      digests.set(key, cached);
    }
    return cached.content;
  }
  return readDigest(file, digests);
}

// Synchronous hashing never re-enters, so one reusable buffer avoids per-file allocations.
const sharedDigestBuffer = Buffer.allocUnsafe(64 * 1024);

// Read every byte without retaining a complete executable in memory.
function readDigest(file: string, digests?: DigestTable): FileDigest {
  const descriptor = openSync(file, 'r');
  try {
    // The path may switch targets and back while the descriptor is open.
    const before =
      digests === undefined ? undefined : liveConfigFileStamp(descriptor);
    const hash = createHash('sha256');
    let length = 0;
    let count = readSync(
      descriptor,
      sharedDigestBuffer,
      0,
      sharedDigestBuffer.length,
      null,
    );
    while (count > 0) {
      hash.update(sharedDigestBuffer.subarray(0, count));
      length += count;
      count = readSync(
        descriptor,
        sharedDigestBuffer,
        0,
        sharedDigestBuffer.length,
        null,
      );
    }
    const content = { hash: hash.digest('hex'), length };
    if (
      digests !== undefined &&
      before !== undefined &&
      before === liveConfigFileStamp(descriptor)
    ) {
      const key = normalizeAbsolutePath(file);
      if (digests === standaloneDigests) {
        digests.delete(key);
        if (digests.size >= MAX_STANDALONE_DIGESTS) {
          const oldest = digests.keys().next().value;
          if (oldest !== undefined) digests.delete(oldest);
        }
      }
      digests.set(key, {
        stamp: before,
        content: Object.freeze(content),
      });
    }
    return content;
  } finally {
    closeSync(descriptor);
  }
}
