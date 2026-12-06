import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { constants as bufferConstants } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib';
import { ANALYSIS_SCHEMA } from './contracts';

export const SHARD_STORAGE_VERSION = 6;
export const SHARD_HEADER_BYTES = 45;
const SHARD_MAGIC = Buffer.from('LMNA', 'ascii');
const COMPRESSION_THRESHOLD_BYTES = 256;

export const ShardCompression = {
  None: 0,
  Zstd: 1,
  Brotli: 2,
} as const;
export type ShardCompression =
  (typeof ShardCompression)[keyof typeof ShardCompression];

export interface ShardContainerHeader {
  readonly format: number;
  readonly schema: number;
  readonly compression: ShardCompression;
  readonly rawByteLength: number;
  readonly rawSha256: Buffer;
}

function sha256Bytes(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

function compressPayload(raw: Buffer): {
  compression: ShardCompression;
  body: Buffer;
} {
  if (raw.length < COMPRESSION_THRESHOLD_BYTES)
    return { compression: ShardCompression.None, body: raw };
  if (typeof zstdCompressSync === 'function') {
    return {
      compression: ShardCompression.Zstd,
      body: zstdCompressSync(raw, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
      }),
    };
  }
  return {
    compression: ShardCompression.Brotli,
    body: brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    }),
  };
}

function decompressPayload(
  compression: ShardCompression,
  body: Buffer,
  rawByteLength: number,
): Buffer {
  switch (compression) {
    case ShardCompression.None: {
      if (body.length !== rawByteLength)
        throw new Error('Corrupt uncompressed analysis shard length.');
      return body;
    }
    case ShardCompression.Zstd: {
      if (typeof zstdDecompressSync !== 'function')
        throw new Error('Zstd decompression is unavailable in this runtime.');
      return zstdDecompressSync(body, { maxOutputLength: rawByteLength });
    }
    case ShardCompression.Brotli: {
      return brotliDecompressSync(body, { maxOutputLength: rawByteLength });
    }
    default: {
      throw new Error('Unsupported analysis shard compression codec.');
    }
  }
}

export function inspectShardContainerHeader(
  bytes: Buffer,
): ShardContainerHeader {
  if (bytes.length < SHARD_HEADER_BYTES)
    throw new Error('Truncated analysis shard header.');
  if (
    bytes[0] !== SHARD_MAGIC[0] ||
    bytes[1] !== SHARD_MAGIC[1] ||
    bytes[2] !== SHARD_MAGIC[2] ||
    bytes[3] !== SHARD_MAGIC[3]
  )
    throw new Error('Invalid analysis shard magic.');
  const format = bytes.readUInt16BE(4);
  const schema = bytes.readUInt16BE(6);
  const compression = bytes.readUInt8(8) as ShardCompression;
  const rawByteLength = bytes.readUInt32BE(9);
  if (rawByteLength < 1 || rawByteLength > bufferConstants.MAX_STRING_LENGTH)
    throw new Error('Invalid analysis shard payload length.');
  const rawSha256 = bytes.subarray(13, 45);
  return { format, schema, compression, rawByteLength, rawSha256 };
}

/**
 * Encodes a v6 shard payload into the self-verifying `LMNA` binary container
 * (`Magic 4B | Format u16 | Schema u16 | Codec u8 | RawLen u32 | SHA-256 32B | Body`).
 */
export function encodeShardContainer(payload: unknown): Buffer {
  const reservation =
    workflowMode() === 'active' ? reserveEvidenceBytes('encode', 0) : undefined;
  try {
    const text = JSON.stringify(payload);
    if (text === undefined) throw new Error('Non-JSON analysis shard payload.');
    const rawByteLength = Buffer.byteLength(text, 'utf8');
    if (rawByteLength < 1 || rawByteLength > bufferConstants.MAX_STRING_LENGTH)
      throw new Error('Analysis shard payload exceeds size limits.');
    reservation?.resize(3 * rawByteLength);
    const raw = Buffer.from(text, 'utf8');
    const digest = sha256Bytes(raw);
    const { compression, body } = compressPayload(raw);
    const envelope = Buffer.allocUnsafe(SHARD_HEADER_BYTES + body.length);
    SHARD_MAGIC.copy(envelope, 0);
    envelope.writeUInt16BE(SHARD_STORAGE_VERSION, 4);
    envelope.writeUInt16BE(ANALYSIS_SCHEMA, 6);
    envelope.writeUInt8(compression, 8);
    envelope.writeUInt32BE(raw.length, 9);
    digest.copy(envelope, 13);
    body.copy(envelope, SHARD_HEADER_BYTES);
    return envelope;
  } finally {
    reservation?.release();
  }
}

export function decodeShardContainer(bytes: Buffer): unknown {
  const header = inspectShardContainerHeader(bytes);
  if (header.format !== SHARD_STORAGE_VERSION)
    throw new Error('Incompatible analysis shard format version.');
  if (header.schema !== ANALYSIS_SCHEMA)
    throw new Error('Incompatible analysis shard schema version.');
  const reservation =
    workflowMode() === 'active'
      ? reserveEvidenceBytes('decode', bytes.length + 3 * header.rawByteLength)
      : undefined;
  try {
    const body = bytes.subarray(SHARD_HEADER_BYTES);
    const raw = decompressPayload(
      header.compression,
      body,
      header.rawByteLength,
    );
    if (raw.length !== header.rawByteLength)
      throw new Error('Incomplete analysis shard payload.');
    if (!sha256Bytes(raw).equals(header.rawSha256))
      throw new Error('Analysis shard payload digest mismatch.');
    return JSON.parse(raw.toString('utf8'));
  } finally {
    reservation?.release();
  }
}
