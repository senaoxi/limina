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
const checkDigests = new AsyncLocalStorage<DigestTable>();
const standaloneDigests: DigestTable = new Map();
const nodeExecutable = process.execPath;

interface NodeExecutableIdentity {
  path: string;
  runtime: string;
  stamp: string;
  mode: number;
}

// Only the running interpreter can use its live POSIX change stamp as a
// version. Scripts and other tools still need their full content digest.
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
export function digestAnalysisTool(file: string): FileDigest {
  return readDigest(file, checkDigests.getStore());
}

export function stampedDigestFile(file: string): FileDigest {
  const digests = checkDigests.getStore() ?? standaloneDigests;
  const cached = digests.get(file);
  return cached !== undefined && cached.stamp === liveConfigFileStamp(file)
    ? cached.content
    : readDigest(file, digests);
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
    if (before !== undefined && before === liveConfigFileStamp(descriptor))
      digests?.set(normalizeAbsolutePath(file), { stamp: before, content });
    return content;
  } finally {
    closeSync(descriptor);
  }
}
