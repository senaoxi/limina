import { workflowMode } from '#utils/workflow-mode';
import { expect, it, vi } from 'vitest';
import { readAnalysisRecord } from '../core/analysis-cache/analysis-record-origin';
import type {
  ModuleProjectionRecord,
  NativeContextRecord,
  ResolutionRecord,
} from '../core/analysis-cache/contracts';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { analysisHash } from '../core/analysis-cache/identity';
import {
  moduleProjectionScope,
  readModuleProjection,
  retainModuleProjection,
} from '../core/analysis-cache/module-projection-records';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import {
  materializePagedAnalysisSnapshot,
  PagedAnalysisRecords,
} from '../core/analysis-cache/paged-analysis-records';
import {
  NonDataCacheRecordError,
  packInvocationData,
  unpackInvocationData,
} from '../core/analysis-cache/project-row-page';
import { ResolutionQueries } from '../core/analysis-cache/resolution-queries';
import { ScopedAnalysisRecords } from '../core/analysis-cache/scoped-records';
import { emptySnapshot } from '../core/analysis-cache/snapshot-records';
import { markStoredSnapshot } from '../core/analysis-cache/snapshot-schema';
import { emptyRecords } from '../core/analysis-cache/snapshot-shards';
import { StoredHashIndex } from '../core/analysis-cache/stored-key-index';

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

it('reopens completed subscriptions in order and keeps live file sets attached', () => {
  const { inputs, metrics } = new NativeAnalysisCache('subscriptions');
  const routes = new ResolutionQueries({
    inputs,
    metrics,
    dirty: new Set(),
    previous: {},
  });
  const record = query('a');
  const id = analysisHash([record.contextId, record.file, record.request]);
  routes.restore(id, record);
  routes.restore('other', { ...record, file: 'other.ts' });
  routes.restore('second', record);
  routes.complete(['a']);
  routes.evict('other');
  routes.complete(['a']);
  expect(
    routes.query({
      contextId: record.contextId,
      file: record.file,
      identity: record.request,
      prepare() {
        throw new Error('The current receipt was lost.');
      },
    }),
  ).toEqual(record.result);
  routes.restore('late', record);
  routes.complete(['a']);
  const files = routes.byFile('a');
  const keys = files.get(record.file)!;
  expect([...files]).toEqual([
    [record.file, new Set([id, 'second', 'late'])],
    ['other.ts', new Set()],
  ]);
  routes.complete(['a']);
  routes.evict(id);
  routes.restore(id, record);
  expect(routes.byFile('a')).toBe(files);
  expect(files.get(record.file)).toBe(keys);
  expect([...keys]).toEqual(['second', 'late', id]);
});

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

it('binds each sealed query to its own key through substitution and reopening', () => {
  const store = new ScopedAnalysisRecords();
  store.write('contexts', 'a', context('a'));
  for (const key of ['z', '7', 'q'])
    store.write('queries', key, { ...query('a'), file: key });
  store.complete('a');
  const borrowed = store.borrowed.queries.z!;
  expect(store.matches('queries', 'z', borrowed)).toBe(true);
  expect(store.matches('queries', '7', borrowed)).toBe(false);
  store.write('queries', '7', borrowed, true);
  store.write('queries', 'late', query('a'));
  store.complete('a');
  expect(store.borrowed.queries['7']).toBe(borrowed);
  expect(store.matches('queries', 'z', borrowed)).toBe(true);
  const scope = store.scopeRecords('a', true);
  expect(scope.queries.q?.file).toBe('q');
  expect(scope.queries.z?.file).toBe('z');
  const exposed = store.rows.queries;
  const replacement = query('other');
  exposed.z = replacement;
  expect(store.matches('queries', 'z', borrowed)).toBe(false);
  expect(store.borrowed.queries.z).toBe(replacement);
  expect(exposed['7']).toBe(borrowed);
  expect(exposed.q?.file).toBe('q');
  expect(Object.keys(exposed)).toEqual(['7', 'z', 'q', 'late']);
});

it('groups restored module projections without opening pages and preserves public replacements', () => {
  const load = vi.fn((scope: string | null) => {
    const records = emptyRecords();
    if (scope !== null)
      records.moduleProjections[scope] = Object.freeze({
        sourceConfig: scope,
        identity: scope,
        resolutions: [],
        reads: [],
        stagedFiles: [],
      });
    return records;
  });
  const publish = vi.fn();
  const pages = new PagedAnalysisRecords(load, publish);
  const ids = ['a', 'b', 'c', 'd'];
  for (const id of ids) pages.register(id, { moduleProjections: [id] });
  const previous = markStoredSnapshot(
    pages.snapshot(emptySnapshot('native', 'version')),
  );
  const rows: Record<string, ModuleProjectionRecord> = {};
  for (const id of ids)
    retainModuleProjection(
      rows,
      previous,
      id,
      readAnalysisRecord(previous.moduleProjections, id)!,
    );
  expect(
    Object.keys(rows).map((id) => moduleProjectionScope(rows, id)),
  ).toEqual(ids);
  expect(load).toHaveBeenCalledTimes(ids.length);
  const first = readModuleProjection(rows, 'a')!;
  expect(load).toHaveBeenCalledTimes(
    ids.length + (workflowMode() === 'active' ? 1 : 0),
  );
  expect(publish).not.toHaveBeenCalled();
  expect(rows.a).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  const replacement = { ...first, sourceConfig: 'changed' };
  rows.b = replacement;
  delete rows.c;
  expect(Object.keys(rows)).toEqual(['a', 'b', 'd']);
  expect(moduleProjectionScope(rows, 'b')).toBe('changed');
  expect(readModuleProjection(rows, 'b')).toBe(replacement);
  expect(readModuleProjection(rows, 'c')).toBeUndefined();
  materializePagedAnalysisSnapshot(previous);
  expect(rows.a).toBe(first);
  expect(readModuleProjection(rows, 'd')).toEqual(previous.moduleProjections.d);
});

it('keeps complete stored query IDs distinct in both storage and adoption order', () => {
  const scope = new EvidenceScope();
  try {
    scope.run(() => {
      const ids = Array.from({ length: 300 }, (_, index) =>
        analysisHash(index),
      );
      const first = ids[0]!;
      const last = first.slice(0, -1) + (first.endsWith('a') ? 'b' : 'a');
      ids.push(last);
      const pages = new PagedAnalysisRecords((key) => {
        const rows = emptyRecords();
        if (key !== null)
          for (const id of ids)
            rows.queries[id] = { ...query('a'), result: id };
        return rows;
      });
      for (const key of [null, 'a'])
        pages.registerStored(key, pages.readScope(key));
      const prior = pages.snapshot(emptySnapshot('native', 'version'));
      const store = new ScopedAnalysisRecords(prior);
      const { inputs, metrics } = new NativeAnalysisCache('subscriptions');
      const routes = new ResolutionQueries({
        inputs,
        metrics,
        dirty: new Set(),
        previous: prior.queries,
        write: (id, value) => store.write('queries', id, value, true),
      });
      const adopted = ids.toReversed();
      for (const id of adopted)
        routes.restore(id, readAnalysisRecord(prior.queries, id)!);
      routes.complete(['a']);
      expect([...routes.byFile('a').get('index.ts')!]).toEqual(adopted);
      expect(Object.keys(prior.queries)).toEqual(ids);
      const borrowed = store.borrowed.queries;
      expect(Object.keys(borrowed)).toEqual(adopted);
      expect(borrowed[first]!.result).toBe(first);
      expect(borrowed[last]!.result).toBe(last);
      delete borrowed[first];
      const replacement = query('new');
      store.rows.queries[first] = replacement;
      expect(borrowed[first]).toBe(replacement);
      expect(borrowed[last]!.result).toBe(last);
    });
  } finally {
    scope.dispose();
  }
});

it('bounds decoded page retention by configured byte weight while preserving at least two pages', () => {
  const loaded: string[] = [];
  const pages = new PagedAnalysisRecords(
    (scope) => {
      if (scope !== null) loaded.push(scope);
      return emptyRecords();
    },
    undefined,
    {
      maxLoadedScopes: 64,
      maxLoadedBytes: 10,
      scopeBytes: () => 4,
    },
  );
  pages.readScope('a');
  pages.readScope('b');
  pages.readScope('c');
  expect(loaded).toEqual(['a', 'b', 'c']);
  pages.readScope('b');
  expect(loaded).toEqual(['a', 'b', 'c']);
  pages.readScope('a');
  expect(loaded).toEqual(['a', 'b', 'c', 'a']);
  const heavyLoaded: string[] = [];
  const heavy = new PagedAnalysisRecords(
    (scope) => {
      if (scope !== null) heavyLoaded.push(scope);
      return emptyRecords();
    },
    undefined,
    {
      maxLoadedScopes: 64,
      maxLoadedBytes: 10,
      scopeBytes: () => 20,
    },
  );
  heavy.readScope('x');
  heavy.readScope('y');
  heavy.readScope('x');
  expect(heavyLoaded).toEqual(['x', 'y']);
  heavy.readScope('z');
  heavy.readScope('y');
  expect(heavyLoaded).toEqual(['x', 'y', 'z', 'y']);
  heavy.close();
  expect(() => heavy.readScope('x')).toThrow(
    'Stored analysis pages are closed.',
  );
});

it('matches exact lowercase hex digests in StoredHashIndex without accepting uppercase, non-hex, or near-miss keys', () => {
  const scope = new EvidenceScope();
  try {
    scope.run(() => {
      const ids = Array.from({ length: 300 }, (_, index) =>
        analysisHash(`stored-index-${index}`),
      );
      const map = new Map<string, string | null>(
        ids.map((id, index) => [id, `scope-${index % 7}`]),
      );
      const index = StoredHashIndex.capture({}, map)!;
      expect(index).toBeDefined();
      for (const [ordinal, id] of ids.entries()) {
        expect(index.position(id)).toBe(ordinal);
        expect(index.get(id)).toBe(`scope-${ordinal % 7}`);
      }
      const sample = ids[0]!;
      const flip = (pos: number) =>
        `${sample.slice(0, pos)}${sample[pos] === 'a' ? 'b' : 'a'}${sample.slice(pos + 1)}`;
      expect(index.position(flip(0))).toBeUndefined();
      expect(index.position(flip(31))).toBeUndefined();
      expect(index.position(flip(63))).toBeUndefined();
      expect(index.position(sample.toUpperCase())).toBeUndefined();
      expect(index.position(`g${sample.slice(1)}`)).toBeUndefined();
      expect(index.position(`${sample.slice(0, 63)}z`)).toBeUndefined();
      expect(index.position(sample.slice(0, 63))).toBeUndefined();
      expect(index.position(`${sample}0`)).toBeUndefined();
    });
  } finally {
    scope.dispose();
  }
});

it('preserves sparse arrays, extra array keys, and __proto__ while rejecting non-data descriptors', () => {
  const sparse: unknown[] = [];
  sparse.length = 3;
  sparse[2] = { nested: 'ok' };
  const annotated = Object.assign(sparse, { extra: 'tag' });
  const prototypeCarrier: Record<string, unknown> = {};
  Object.defineProperty(prototypeCarrier, '__proto__', {
    value: { own: true },
    enumerable: true,
    writable: true,
    configurable: true,
  });

  const restored = unpackInvocationData<{
    annotated: unknown[] & { extra: string };
    prototypeCarrier: Record<string, unknown>;
  }>(packInvocationData({ annotated, prototypeCarrier }));

  expect(restored.annotated).toHaveLength(3);
  expect(0 in restored.annotated).toBe(false);
  expect(1 in restored.annotated).toBe(false);
  expect(restored.annotated[2]).toEqual({ nested: 'ok' });
  expect(restored.annotated.extra).toBe('tag');
  expect(Object.getPrototypeOf(restored.prototypeCarrier)).toBe(
    Object.prototype,
  );
  expect(
    Object.getOwnPropertyDescriptor(restored.prototypeCarrier, '__proto__')
      ?.value,
  ).toEqual({ own: true });

  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'hidden', {
    value: 1,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  expect(() => packInvocationData(nonEnumerable)).toThrow(
    NonDataCacheRecordError,
  );

  const nonWritable = {};
  Object.defineProperty(nonWritable, 'fixed', {
    value: 1,
    enumerable: true,
    writable: false,
    configurable: true,
  });
  expect(() => packInvocationData(nonWritable)).toThrow(
    NonDataCacheRecordError,
  );

  const withSymbol = { [Symbol('tag')]: 1 };
  expect(() => packInvocationData(withSymbol)).toThrow(NonDataCacheRecordError);

  let reads = 0;
  const withGetter = {
    get value() {
      return ++reads;
    },
  };
  expect(() => packInvocationData(withGetter)).toThrow(NonDataCacheRecordError);
  expect(reads).toBe(0);
});
