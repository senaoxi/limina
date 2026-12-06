import {
  type EvidenceReservation,
  reserveEvidenceBytes,
} from '#utils/evidence-budget';
import { isPlainRecord } from '#utils/values';
import { workflowMode } from '#utils/workflow-mode';
import { constants } from 'node:buffer';
import {
  brotliCompressSync,
  brotliDecompressSync,
  deflateRawSync,
  inflateRawSync,
  constants as zlibConstants,
} from 'node:zlib';
import { z } from 'zod';
import { decodeData, encodeData } from './data-codec';
import { withEvidenceEncoding } from './evidence-encoding';
import type { RecordEntry, RecordReference, RecordTable } from './record-table';

const payloadSchema = z.strictObject({
  analysisRecord: z.string(),
  byteLength: z.number().int().min(1).max(constants.MAX_STRING_LENGTH),
  format: z.enum(['json', 'data']),
  compression: z.enum(['deflate', 'brotli']).optional(),
});

export function packAnalysisRecord(
  value: unknown,
  format: 'json' | 'data',
  compression: 'deflate' | 'brotli' = 'deflate',
): unknown {
  return withEvidenceEncoding(value, format, (budget) => {
    const text = recordText(value, format);
    if (text.length < 1024) return value;
    const byteLength = Buffer.byteLength(text);
    budget?.resize(5 * byteLength);
    return {
      analysisRecord: compress(text, compression).toString('base64'),
      byteLength,
      format,
      compression,
    };
  });
}
function recordText(value: unknown, format: 'json' | 'data'): string {
  return JSON.stringify(format === 'data' ? encodeData(value) : value);
}
function compress(
  text: string | Buffer,
  compression: 'deflate' | 'brotli',
): Buffer {
  return compression === 'brotli'
    ? brotliCompressSync(text, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      })
    : deflateRawSync(text);
}

// Only tables freshly built by the block writer have this flat grammar.
// A single fields array can contain every input ID in a workspace.
function publicationBytes(
  table: RecordTable,
  budget: EvidenceReservation,
): Buffer {
  const parts: Buffer[] = [];
  const chunk = 32_768;
  const scratch = 64 * chunk;
  let length = 0;
  let text = '';
  budget.resize(scratch);
  function flush(): void {
    if (text.length === 0) return;
    const part = Buffer.from(text);
    parts.push(part);
    length += part.length;
    budget.resize(length + scratch);
    text = '';
  }
  function scalar(value: RecordReference | string): void {
    if (typeof value === 'number') {
      text += value;
    } else if (value === null) {
      text += 'null';
    } else if (typeof value === 'boolean') {
      text += value ? 'true' : 'false';
    } else {
      if (value.length > chunk) {
        // JSON may escape each UTF-16 code unit into six ASCII characters.
        budget.resize(length + scratch + 18 * value.length);
      }
      text += JSON.stringify(value);
    }
    if (text.length >= chunk) flush();
  }
  function write(entry: RecordEntry): void {
    if (!Array.isArray(entry)) {
      scalar(entry);
      return;
    }
    text += '[';
    for (const [index, field] of entry.entries()) {
      if (index > 0) text += ',';
      scalar(field ?? null);
    }
    text += ']';
    if (text.length >= chunk) flush();
  }
  text = '{"version":4,"entries":[';
  for (const [index, entry] of table.entries.entries()) {
    if (index > 0) text += ',';
    write(entry);
  }
  text += `],"root":${JSON.stringify(table.root)}}`;
  flush();
  budget.resize(6 * length + scratch);
  return Buffer.concat(parts, length);
}

export function packPublicationTable(table: RecordTable): unknown {
  if (workflowMode() !== 'active' || table.entries.length < 65_536)
    return packAnalysisRecord(table, 'json', 'brotli');
  const budget = reserveEvidenceBytes('encode', 0);
  try {
    const bytes = publicationBytes(table, budget);
    return {
      analysisRecord: compress(bytes, 'brotli').toString('base64'),
      byteLength: bytes.length,
      format: 'json',
      compression: 'brotli',
    };
  } finally {
    budget.release();
  }
}

export function unpackAnalysisRecord(value: unknown): unknown {
  if (!isPlainRecord(value)) return value;
  return Object.hasOwn(value, 'analysisRecord') ? unpack(value) : value;
}

function unpack(value: unknown): unknown {
  const payload = payloadSchema.parse(value);
  const decompress = decompressor(payload.compression);
  const reservation =
    workflowMode() === 'active'
      ? reserveEvidenceBytes(
          'decode',
          payload.analysisRecord.length + 4 * payload.byteLength,
        )
      : undefined;
  try {
    const bytes = decompress(Buffer.from(payload.analysisRecord, 'base64'), {
      maxOutputLength: payload.byteLength,
    });
    if (bytes.length !== payload.byteLength)
      throw new Error('Incomplete analysis record payload.');
    const decoded: unknown = JSON.parse(bytes.toString('utf8'));
    return payload.format === 'data' ? decodeData(decoded) : decoded;
  } finally {
    reservation?.release();
  }
}
function decompressor(
  compression: 'deflate' | 'brotli' | undefined,
): typeof inflateRawSync {
  return compression === 'brotli' ? brotliDecompressSync : inflateRawSync;
}

export function mapAnalysisRecords(
  groups: Record<string, unknown>,
  transform: (record: unknown) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(groups).map(([key, records]) => [
      key,
      mapGroup(records, transform),
    ]),
  );
}

function mapGroup(
  value: unknown,
  transform: (record: unknown) => unknown,
): unknown {
  return isPlainRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, record]) => [key, transform(record)]),
      )
    : value;
}
