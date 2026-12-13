import { expect, it } from 'vitest';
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
