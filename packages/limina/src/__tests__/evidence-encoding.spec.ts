import { channel } from 'node:diagnostics_channel';
import { serialize } from 'node:v8';
import { expect, it, vi } from 'vitest';
import {
  compressedEvidencePage,
  expandEvidenceBytes,
} from '../core/analysis-cache/compressed-evidence-page';
import {
  EvidenceBudgetError,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'active'));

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
    expect(read).not.toHaveBeenCalled();
    loan.release();
    const expected = { id: 'one', body };
    const bytes = expandEvidenceBytes(
      compressedEvidencePage(value),
      (raw) => raw,
    );
    expect(bytes.equals(serialize(expected))).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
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
