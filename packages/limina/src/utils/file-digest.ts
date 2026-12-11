import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';

// Synchronous hashing never re-enters, so one reusable buffer avoids per-file allocations.
const sharedDigestBuffer = Buffer.allocUnsafe(64 * 1024);

// Read every byte without retaining a complete executable in memory.
export function digestFile(file: string): { hash: string; length: number } {
  const descriptor = openSync(file, 'r');
  try {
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
    return { hash: hash.digest('hex'), length };
  } finally {
    closeSync(descriptor);
  }
}
