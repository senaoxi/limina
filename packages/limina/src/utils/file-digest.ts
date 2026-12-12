import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { liveConfigFileStamp } from './config-file-stamp';
import { normalizeAbsolutePath } from './path';

interface FileDigest {
  hash: string;
  length: number;
}

type DigestTable = Map<string, { stamp: string; content: FileDigest }>;
const checkDigests = new AsyncLocalStorage<DigestTable>();
const standaloneDigests: DigestTable = new Map();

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

// Preflight always reads the bytes. Only later reads in this check can reuse them.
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
