import { expect, it } from 'vitest';
import { EvidenceSpool } from '../core/analysis-cache/evidence-spool';
import {
  availableEvidenceMemoryBytes,
  reserveEvidenceBytes,
} from '../utils/evidence-budget';
import { ResidentAnalysis, residentAnalysis } from '../utils/resident-analysis';

it('prevents work started before invalidation from reinserting stale evidence', () => {
  const observed = new Set<string>();
  const cache = new ResidentAnalysis((file) => observed.add(file));
  expect(residentAnalysis()).toBeUndefined();
  cache.run(() => {
    expect(residentAnalysis()).toBe(cache);
    cache.retain('project', 'old', 50, ['input', 'manifest']);
    cache.retain('unrelated', 'keep', 20, ['other']);
    cache.invalidate('input');
    cache.retain('project', 'obsolete', 50, ['input']);
  });
  expect(residentAnalysis()).toBeUndefined();
  expect(cache.get('project')).toBeUndefined();
  expect(cache.get('unrelated')).toBe('keep');
  expect(observed).toEqual(new Set(['input', 'manifest', 'other']));
  cache.run(() => cache.retain('project', 'new', 50, ['input']));
  cache.invalidate('manifest');
  expect(cache.get('project')).toBe('new');
  cache.invalidate('input');
  expect(cache.get('project')).toBeUndefined();
});

it('keeps recent entries within the session budget and drops owned references on clear', () => {
  const cache = new ResidentAnalysis(() => {});
  cache.run(() => {
    const cost = 50 * 1024 * 1024;
    cache.retain('used', 1, cost, ['a']);
    cache.retain('stale', 2, cost, ['b']);
    expect(cache.get('used')).toBe(1);
    cache.retain('new', 3, cost, ['c']);
    expect(cache.get('stale')).toBeUndefined();
    expect(cache.get('used')).toBe(1);
    expect(cache.get('new')).toBe(3);
    cache.clear();
    expect(cache.status()).toMatchObject({ bytes: 0, entries: 0 });
  });
});

it('keeps late continuations bound to their original generation', async () => {
  const cache = new ResidentAnalysis(() => {});
  const barrier = Promise.withResolvers<void>();
  const pending = cache.run(async () => {
    await barrier.promise;
    cache.retain('candidate', 'late', 1, []);
  });
  cache.clear();
  cache.run(() => cache.retain('candidate', 'fresh', 1, []));
  barrier.resolve();
  await pending;
  expect(cache.get('candidate')).toBe('fresh');
});

it('isolates temporary evidence and accounts for it until the last borrower releases it', () => {
  const cache = new ResidentAnalysis(() => {});
  const memory = availableEvidenceMemoryBytes();
  const spool = new EvidenceSpool();
  const input = Buffer.from('evidence');
  const [held, other] = cache.run(
    () => [spool.write(input), spool.write(input)] as const,
  );
  const release = held.borrow();
  try {
    input.fill(0);
    held.read().fill(1);
    expect(other.read().toString()).toBe('evidence');
    expect(availableEvidenceMemoryBytes()).toBe(memory - input.length);
    cache.clear();
    spool.dispose();
    expect(held.read().toString()).toBe('evidence');
    expect(() => other.read()).toThrow(/closed/u);
    expect(() => held.borrow()).toThrow(/closed/u);
    expect(cache.status().temporaryBytes).toBe(input.length);
  } finally {
    release();
    release();
    spool.dispose();
  }
  expect(() => held.verify()).toThrow(/closed/u);
  expect(availableEvidenceMemoryBytes()).toBe(memory);
  expect(cache.status().temporaryBytes).toBe(0);
});

it('spills excess evidence to disk when a different spool uses the temporary allowance', () => {
  const cache = new ResidentAnalysis(() => {});
  const first = new EvidenceSpool();
  const second = new EvidenceSpool();
  const full = Buffer.alloc(4 * 1024 * 1024, 42);
  try {
    cache.run(() => {
      const original = first.write(full);
      const overflow = second.write(Buffer.from('spill'));
      expect(cache.status().temporaryBytes).toBe(full.length);
      original.verify();
      first.dispose();
      expect(cache.status().temporaryBytes).toBe(0);
      expect(overflow.read().toString()).toBe('spill');
    });
  } finally {
    second.dispose();
    first.dispose();
  }
});

it('preserves resident entries and falls back to disk when either memory budget is full', () => {
  const cache = new ResidentAnalysis(() => {});
  const spool = new EvidenceSpool();
  try {
    cache.run(() => {
      cache.retain('existing', 1, 128 * 1024 * 1024 - 1024, []);
      const large = spool.write(Buffer.alloc(1024, 42));
      expect(cache.get('existing')).toBe(1);
      expect(cache.status().temporaryBytes).toBe(0);
      cache.clear();
      const reservation = reserveEvidenceBytes(
        'buffer',
        availableEvidenceMemoryBytes(),
      );
      try {
        const small = spool.write(Buffer.from('small'));
        expect(cache.status().temporaryBytes).toBe(0);
        expect(small.read().toString()).toBe('small');
      } finally {
        reservation.release();
      }
      large.verify();
    });
  } finally {
    spool.dispose();
  }
});

it('keeps evicted rows charged through the last reader and drops abandoned staging', async () => {
  const cache = new ResidentAnalysis(() => {});
  const barrier = Promise.withResolvers<void>();
  cache.run(() => cache.retain('facts', 'old', 1024, ['input']));
  const pending = cache.run(async () => {
    expect(cache.borrow('facts')).toBe('old');
    expect(cache.borrow('facts')).toBe('old');
    await barrier.promise;
  });
  const bytes = cache.status().bytes;
  cache.invalidate('input');
  expect(cache.status()).toMatchObject({ entries: 0, bytes });
  cache.run(() => {
    expect(cache.borrow('facts')).toBeUndefined();
    expect(cache.reserveStaging(128 * 1024 * 1024)).toBeUndefined();
    const release = cache.reserveStaging(1024)!;
    cache.clear();
    expect(cache.status().stagedBytes).toBe(1024);
    release();
    release();
  });
  barrier.resolve();
  await pending;
  expect(cache.status()).toMatchObject({ bytes: 0, stagedBytes: 0 });
});

it('reclaims only unborrowed history for staging and preserves entries on refusal', () => {
  const cache = new ResidentAnalysis(() => {});
  const unit = 1024 * 1024;
  cache.run(() => {
    cache.retain('pinned', 1, 60 * unit, []);
    cache.retain('history', 2, 50 * unit, []);
    expect(cache.borrow('pinned')).toBe(1);
    expect(cache.reserveStaging(70 * unit)).toBeUndefined();
    expect(cache.status()).toMatchObject({ entries: 2, evictions: 0 });
    const release = cache.reserveStaging(40 * unit)!;
    try {
      expect(cache.get('history')).toBeUndefined();
      expect(cache.get('pinned')).toBe(1);
      expect(cache.status()).toMatchObject({
        entries: 1,
        evictions: 1,
        stagedBytes: 40 * unit,
      });
    } finally {
      release();
    }
  });
  expect(cache.status()).toMatchObject({
    stagedBytes: 0,
    peakStagedBytes: 40 * unit,
  });
});
