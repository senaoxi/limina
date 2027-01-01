import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { copyOwnedBuffer, detachPooledBuffer } from '#utils/values';
import { workflowMode } from '#utils/workflow-mode';
import { deserialize } from 'node:v8';
import {
  constants,
  deflateRawSync,
  inflateRawSync,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib';
import { serializeEvidence } from './evidence-encoding';
import { currentEvidenceSpool } from './evidence-scope';
import type { EvidenceShard, EvidenceSpool } from './evidence-spool';

export interface CompressedEvidencePage {
  readonly bytes: Buffer | EvidenceShard;
  readonly compression: 'none' | 'deflate' | 'zstd';
  readonly expandedLength: number;
}

export function compressedEvidencePage(
  value: unknown,
  options?: { readonly trustedPlain?: boolean },
): CompressedEvidencePage {
  return compressEvidenceBytes(
    serializeEvidence(value, options),
    currentEvidenceSpool(),
  );
}

export function compressEvidenceBytes(
  raw: Buffer,
  spool: EvidenceSpool | undefined,
  options?: { readonly precompressed?: boolean },
): CompressedEvidencePage {
  const expandedLength = raw.length;
  if (options?.precompressed) {
    const owned = spool?.write(raw) ?? copyOwnedBuffer(raw);
    return {
      bytes: owned,
      compression: 'none',
      expandedLength,
    };
  }
  const compression = workflowMode() === 'active' ? 'zstd' : 'deflate';
  const reservation =
    compression === 'zstd'
      ? reserveEvidenceBytes('encode', 3 * expandedLength + 65_536)
      : undefined;
  try {
    const bytes =
      compression === 'zstd'
        ? zstdCompressSync(raw, {
            params: {
              [constants.ZSTD_c_compressionLevel]: 1,
            },
          })
        : deflateRawSync(raw, { level: 1 });
    return {
      bytes:
        spool?.write(bytes, { allowMemoryBuffer: true }) ??
        detachPooledBuffer(bytes),
      compression,
      expandedLength,
    };
  } finally {
    reservation?.release();
  }
}

export function decodeEvidencePage<T>(page: CompressedEvidencePage): T {
  return expandEvidenceBytes(page, (raw) => deserialize(raw) as T);
}

export function expandEvidenceBytes<T>(
  page: CompressedEvidencePage,
  consume: (raw: Buffer) => T,
): T {
  const { bytes, expandedLength } = page;
  if (page.compression === 'none') {
    const reservation =
      workflowMode() === 'active'
        ? reserveEvidenceBytes('decode', expandedLength)
        : undefined;
    try {
      const raw = Buffer.isBuffer(bytes) ? bytes : bytes.read();
      if (raw.length !== expandedLength)
        throw new Error('Incomplete evidence page.');
      return consume(raw);
    } finally {
      reservation?.release();
    }
  }
  const reservation =
    workflowMode() === 'active'
      ? reserveEvidenceBytes('decode', bytes.byteLength + 2 * expandedLength)
      : undefined;
  try {
    const expand =
      page.compression === 'zstd' ? zstdDecompressSync : inflateRawSync;
    const raw = expand(Buffer.isBuffer(bytes) ? bytes : bytes.read(), {
      maxOutputLength: expandedLength,
    });
    if (raw.length !== expandedLength)
      throw new Error('Incomplete evidence page.');
    return consume(raw);
  } finally {
    reservation?.release();
  }
}
