import { workflowMode } from '#utils/workflow-mode';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import type { BoundArtifactByteSource } from '../../domain/artifacts/content';
import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '../../utils/evidence-budget';
import {
  type CompressedEvidencePage,
  compressEvidenceBytes,
  expandEvidenceBytes,
} from '../analysis-cache/compressed-evidence-page';

const incumbentReservations = new FinalizationRegistry<EvidenceReservation>(
  (reservation) => reservation.release(),
);

const readArtifactBufferSize = 64 * 1024;
const sharedReadBufferState = {
  buffer: Buffer.allocUnsafe(readArtifactBufferSize),
  inUse: false,
};

export function* readArtifactBytes(file: string): Generator<Buffer> {
  const size = readArtifactBufferSize;
  const isUseShared = !sharedReadBufferState.inUse;
  const reservation =
    !isUseShared && workflowMode() === 'active'
      ? reserveEvidenceBytes('buffer', size)
      : undefined;
  if (isUseShared) sharedReadBufferState.inUse = true;
  try {
    const fd = openSync(file, 'r');
    try {
      const buffer = isUseShared
        ? sharedReadBufferState.buffer
        : Buffer.allocUnsafe(size);
      for (;;) {
        const bytes = readSync(fd, buffer);
        if (bytes === 0) return;
        yield buffer.subarray(0, bytes);
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    if (isUseShared) sharedReadBufferState.inUse = false;
    reservation?.release();
  }
}

export function artifactDigest(chunks: Iterable<string | Uint8Array>): string {
  const hash = createHash('sha256');
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest('hex');
}

export function captureIncumbentManifest(file: string): {
  digest: string;
  source: BoundArtifactByteSource;
} {
  const pages: CompressedEvidencePage[] = [];
  const hash = createHash('sha256');
  const reservation = reserveEvidenceBytes('buffer', 0);
  let retained = 0;
  try {
    for (const chunk of readArtifactBytes(file)) {
      hash.update(chunk);
      const page = compressEvidenceBytes(chunk, undefined);
      if (!Buffer.isBuffer(page.bytes))
        throw new Error('Incumbent manifest pages must be resident.');
      const temporary = reserveEvidenceBytes(
        'buffer',
        page.bytes.buffer.byteLength,
      );
      try {
        retained += page.bytes.byteLength;
        reservation.resize(retained);
        const bytes = Buffer.allocUnsafeSlow(page.bytes.byteLength);
        page.bytes.copy(bytes);
        pages.push({ ...page, bytes });
      } finally {
        temporary.release();
      }
    }
    const digest = hash.digest('hex');
    const verify = (bytes: Iterable<string | Uint8Array>) => {
      if (artifactDigest(bytes) !== digest)
        throw new Error(
          'Incumbent generated manifest changed before the producer handoff.',
        );
    };
    incumbentReservations.register(pages, reservation);
    return {
      digest,
      source: {
        *chunks() {
          for (const page of pages) {
            const decoded = reserveEvidenceBytes('buffer', page.expandedLength);
            try {
              const chunk = expandEvidenceBytes(page, (bytes) => bytes);
              decoded.resize(chunk.buffer.byteLength);
              yield chunk;
            } finally {
              decoded.release();
            }
          }
        },
        assertCurrent() {
          verify(readArtifactBytes(file));
        },
        verify,
      },
    };
  } catch (error) {
    reservation.release();
    throw error;
  }
}
