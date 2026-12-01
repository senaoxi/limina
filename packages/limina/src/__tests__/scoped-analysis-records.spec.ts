import { expect, it, vi } from 'vitest';
import type {
  NativeContextRecord,
  ResolutionRecord,
} from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import {
  materializePagedAnalysisSnapshot,
  PagedAnalysisRecords,
} from '../core/analysis-cache/paged-analysis-records';
import {
  packInvocationData,
  unpackInvocationData,
} from '../core/analysis-cache/project-row-page';
import { ScopedAnalysisRecords } from '../core/analysis-cache/scoped-records';
import { emptySnapshot } from '../core/analysis-cache/snapshot-records';
import { emptyRecords } from '../core/analysis-cache/snapshot-shards';

function context(configPath: string): NativeContextRecord {
  return {
    project: { configPath, options: {}, fileNames: [] },
    complete: true,
    typeEntries: [],
    sources: {},
    boundary: [],
    queryIds: [],
    dependencies: [],
    sharedEnvironment: { dependencies: [], queryIds: [], version: 'empty' },
    environment: {
      effectiveTypeRoots: [],
      dependencies: [],
      evidence: 'observed',
      policy: 'physical-type-roots-v1',
      typeRootsHash: 'empty',
    },
  };
}
function query(contextId: string): ResolutionRecord {
  return {
    contextId,
    file: 'index.ts',
    request: ['resolve'],
    result: { resolved: true },
    coverage: 'complete',
    dependencies: [],
  };
}
it('preserves mutable aliases acquired before or after project completion', () => {
  const store = new ScopedAnalysisRecords();
  store.write('contexts', 'a', context('a'));
  const external = query('a');
  store.write('queries', 'q', external);
  const alias = store.rows.queries.q!;
  const dependency = alias.dependencies;
  store.write('queries', 'later', query('a'));
  store.write('queries', 'deleted', query('a'));
  store.complete('a');
  dependency.push({ inputId: 'source', expectedVersion: 'edited' });
  const later = store.rows.queries.later!;
  later.coverage = 'unknown';
  delete store.rows.queries.deleted;
  store.rows.queries.added = query('absent');
  expect(new Set(store.scopes())).toEqual(new Set(['a', null]));
  const output = store.scopeRecords('a').queries;
  expect(output.q).toBe(alias);
  expect(output.q!.dependencies).toBe(dependency);
  expect(output.later).toBe(later);
  expect(output.later!.coverage).toBe('unknown');
  expect(output.deleted).toBeUndefined();
  expect(store.scopeRecords(null).queries.added).toBe(store.rows.queries.added);
});

it('retains borrowed opaque input and frozen data through a scope scan and subsequent writes', () => {
  const old = emptySnapshot('native', 'version');
  const previous = query('a');
  old.queries.same = previous;
  const store = new ScopedAnalysisRecords(old);
  const a = context('a');
  store.write('contexts', 'a', a);
  store.write('queries', 'same', previous);
  old.queries.same = query('replaced-in-caller');
  const request = { compilerOptions: { target: 'esnext' } };
  const frozen = Object.freeze({ nested: { witness: 'original' } });
  const item = {
    ...query('a'),
    request,
    result: { a: frozen, b: frozen, order: ['b', 'a'], optional: undefined },
  };
  store.write('queries', 'new', item);
  store.complete('a');
  request.compilerOptions.target = 'es2022';
  const rows = store.scopeRecords('a');
  expect(rows.queries.same).toBe(previous);
  expect(rows.queries.new).toEqual(item);
  expect(rows.queries.new!.request).toBe(request);
  expect((rows.queries.new!.result as typeof item.result).b).toBe(frozen);
  store.rows.queries.new = { ...query('a'), coverage: 'unknown' };
  expect(store.borrowed.queries.new!.coverage).toBe('unknown');
  delete store.rows.queries.new;
  expect(Object.keys(store.rows.queries)).toEqual(['same']);
});

it('keeps a non-data producer row observable without evaluating its accessor at completion', () => {
  const store = new ScopedAnalysisRecords();
  store.write('contexts', 'a', context('a'));
  let reads = 0;
  const item = {
    ...query('a'),
    result: {
      get value() {
        return ++reads;
      },
    },
  };
  store.write('queries', 'q', item);
  store.complete('a');
  expect(reads).toBe(0);
  expect(store.rows.queries.q).toBe(item);
});

it('recognizes a borrowed binding after another page is read and rejects replacement', () => {
  const store = new ScopedAnalysisRecords();
  for (const id of ['a', 'b']) {
    store.write('contexts', id, context(id));
    store.write('queries', id, query(id));
    store.complete(id);
  }
  const a = store.borrowed.queries.a!;
  expect(store.borrowed.queries.b!.contextId).toBe('b');
  expect(store.matches('queries', 'a', a)).toBe(true);
  const external = query('a');
  store.write('queries', 'a', external, true);
  store.complete('a');
  external.coverage = 'unknown';
  expect(store.matches('queries', 'a', a)).toBe(false);
  expect(store.rows.queries.a).toBe(external);
  expect(store.rows.queries.a!.coverage).toBe('unknown');
});

it('retains the adopted query when the prior generation is materialized or a tagged row is placed in an eager table', () => {
  const row = query('a');
  const page = new PagedAnalysisRecords(() => ({
    ...emptyRecords(),
    queries: { q: row },
  }));
  page.register('a', { queries: ['q'] });
  const prior = page.snapshot(emptySnapshot('native', 'version'));
  const adopted = prior.queries.q!;
  const store = new ScopedAnalysisRecords(prior);
  store.write('queries', 'q', adopted);
  const eager = emptySnapshot('native', 'version');
  eager.queries.q = adopted;
  const fromEager = new ScopedAnalysisRecords(eager);
  fromEager.write('queries', 'q', adopted);
  materializePagedAnalysisSnapshot(prior).queries.q = query('changed prior');
  eager.queries.q = query('changed eager');
  expect(store.rows.queries.q).toBe(adopted);
  expect(fromEager.rows.queries.q).toBe(adopted);
});

it('keeps a sealed public dictionary cloneable and honors property descriptors and key order', () => {
  const store = new ScopedAnalysisRecords();
  for (const scope of ['a', 'b']) {
    store.write('contexts', scope, context(scope));
    store.write('queries', scope, query(scope));
    store.complete(scope);
  }
  const rows = store.rows.queries;
  expect(Object.keys(rows)).toEqual(['a', 'b']);
  expect(structuredClone(rows)).toEqual({ a: query('a'), b: query('b') });
  const replacement = query('b');
  Object.defineProperty(rows, 'a', {
    get: () => replacement,
    configurable: true,
    enumerable: false,
  });
  expect(store.borrowed.queries.a).toBe(replacement);
  expect(Object.keys(rows)).toEqual(['b']);
  delete rows.a;
  rows.a = replacement;
  expect(Object.keys(rows)).toEqual(['b', 'a']);
  expect(store.rows.queries).toBe(rows);
});

it('publishes and invalidates scoped records without opening public row dictionaries', () => {
  const cache = new NativeAnalysisCache('scoped-reads');
  const reads = (['queries', 'importers', 'projects', 'contexts'] as const).map(
    (group) => vi.spyOn(cache, group, 'get'),
  );
  const item = context('a');
  item.queryIds = ['q'];
  cache.writeProjectRecord('contexts', 'a', item);
  cache.restoreQuery('q', query('a'));
  cache.finishProjectRecords('a');
  expect(structuredClone(cache.snapshot()).contexts.a).toEqual(item);
  cache.invalidateSourceConfig('a');
  expect(cache.borrowedProjectRecords.contexts.a).toBeUndefined();
  expect(reads.map((read) => read.mock.calls.length)).toEqual([0, 0, 0, 0]);
});

it('restores owned anchors used as both a Map key and a value', () => {
  const anchor = Object.freeze({ id: 'input' });
  const map = new Map<object, object>([[anchor, anchor]]);
  map.set(map, anchor);
  const restored = unpackInvocationData<typeof map>(packInvocationData(map));
  const keys = restored.keys().toArray();
  expect(keys[0]).toBe(anchor);
  expect(keys[1]).toBe(restored);
  expect(restored.get(anchor)).toBe(anchor);
  expect(restored.get(restored)).toBe(anchor);
});

it('keeps separate query identities when warm rows share a prior table and project', () => {
  const first = query('shared');
  const second = query('shared');
  const previousRows = new PagedAnalysisRecords(() => ({
    ...emptyRecords(),
    queries: { first, second },
  }));
  previousRows.register('shared', { queries: ['first', 'second'] });
  const previous = previousRows.snapshot(emptySnapshot('native', 'version'));
  const store = new ScopedAnalysisRecords(previous);
  store.write('queries', 'first', previous.queries.first!);
  store.write('queries', 'second', previous.queries.second!);
  expect(store.matches('queries', 'first', second)).toBe(false);
  expect(store.matches('queries', 'second', first)).toBe(false);
  expect(store.rows.queries.first).toBe(first);
  const replacement = query('changed');
  store.rows.queries.first = replacement;
  expect(store.rows.queries.second).toBe(second);
  expect(store.borrowed.queries.first).toBe(replacement);
});
