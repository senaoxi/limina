import { channel } from 'node:diagnostics_channel';
import { serialize } from 'node:v8';
import { deflateRawSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import {
  compressedEvidencePage,
  expandEvidenceBytes,
} from '../core/analysis-cache/compressed-evidence-page';
import {
  packAnalysisRecord,
  packPublicationTable,
  unpackAnalysisRecord,
} from '../core/analysis-cache/record-payload';
import { packRecordTable } from '../core/analysis-cache/record-table';
import {
  EvidenceBudgetError,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'active'));

it('preserves v5 Brotli bytes and credits across a large ledger and a failed encoding', () => {
  const rows = Array.from({ length: 66_000 }, (_, index) => index);
  rows[rows.length + 2] = 0;
  const table = packRecordTable({
    roots: rows,
    labels: [null, true, false, -42, '\\漢😀\u{D800}\n'.repeat(10_000)],
  });
  const events = channel('limina:evidence-budget');
  let available = 0;
  const observe = (event: unknown) => {
    const { memory, memoryLimit } = event as {
      memory: number;
      memoryLimit: number;
    };
    available = memoryLimit - memory;
  };
  const expected = packAnalysisRecord(table, 'json', 'brotli');
  events.subscribe(observe);
  const loan = reserveEvidenceBytes('borrow', 0);
  const before = available;
  try {
    const room = 3 * 1024 ** 2;
    loan.resize(before - room);
    expect(() => packPublicationTable(table)).toThrow(EvidenceBudgetError);
    expect(available).toBe(room);
    loan.release();
    const encoded = packPublicationTable(table);
    expect(encoded).toEqual(expected);
    expect(JSON.stringify(unpackAnalysisRecord(encoded))).toBe(
      JSON.stringify(table),
    );
    expect(available).toBe(before);
  } finally {
    loan.release();
    events.unsubscribe(observe);
  }
});

it('refuses nested evidence before serialization can invoke live getters, then encodes unchanged bytes after release', () => {
  const channelName = channel('limina:evidence-budget');
  let available = 0;
  const observe = (message: unknown) => {
    const { memoryLimit, memory } = message as {
      memoryLimit: number;
      memory: number;
    };
    available = memoryLimit - memory;
  };
  channelName.subscribe(observe);
  const loan = reserveEvidenceBytes('borrow', 0);
  const initial = available;
  const read = vi.fn(() => 'one');
  const body = { name: '漢'.repeat(120_000) };
  const value = {
    get id() {
      return read();
    },
    body,
  };
  try {
    loan.resize(available - 131_072);
    expect(() => compressedEvidencePage(value)).toThrow(EvidenceBudgetError);
    expect(() => packAnalysisRecord(value, 'json')).toThrow(
      EvidenceBudgetError,
    );
    expect(read).not.toHaveBeenCalled();
    loan.release();
    const expected = { id: 'one', body };
    const bytes = expandEvidenceBytes(
      compressedEvidencePage(value),
      (raw) => raw,
    );
    expect(bytes.equals(serialize(expected))).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(expected);
    expect(packAnalysisRecord(value, 'json')).toEqual({
      format: 'json',
      compression: 'deflate',
      byteLength: Buffer.byteLength(text),
      analysisRecord: deflateRawSync(text).toString('base64'),
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(available).toBe(initial);
  } finally {
    loan.release();
    channelName.unsubscribe(observe);
  }
});

it('preserves V8 references, cycles and collections without expanding repeated objects', () => {
  const shared = { text: 'x'.repeat(100_000) };
  const value = new Map<unknown, unknown>([[shared, new Set([shared])]]);
  value.set(
    value,
    Array.from({ length: 10_000 }, () => shared),
  );
  const bytes = expandEvidenceBytes(
    compressedEvidencePage(value),
    (raw) => raw,
  );
  expect(bytes.equals(serialize(value))).toBe(true);
});
