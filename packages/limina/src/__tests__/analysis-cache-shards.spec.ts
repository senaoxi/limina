import { readAnalysisInput } from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { readAnalysisRecord } from '../core/analysis-cache/analysis-record-origin';
import type { AnalysisSnapshot } from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import {
  packAnalysisRecord,
  unpackAnalysisRecord,
} from '../core/analysis-cache/record-payload';
import {
  packRecordTable,
  unpackRecordTable,
} from '../core/analysis-cache/record-table';
import {
  emptySnapshot,
  snapshotPublication,
} from '../core/analysis-cache/snapshot-records';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  analysisBlockDigest,
  type AnalysisSnapshotIndex,
  encodeAnalysisBlocks,
  encodeScopedAnalysisBlocks,
  readAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';
import { freezeNativeData } from '../domain/analysis/native-evidence-freeze';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { AnalysisCacheBlocks } from '../preflight/analysis-cache-blocks';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import {
  analysisBlockPath,
  readStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import { createFixturePathResolver } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it('encodes repeated private evidence within a bounded heap', () => {
  const encoder = new URL(
    '../core/analysis-cache/snapshot-receipts.ts',
    import.meta.url,
  ).href;
  const publication = new URL(
    '../domain/analysis/native-evidence-freeze.ts',
    import.meta.url,
  ).href;
  const script = `
    import { encodeAnalysisRecords, decodeAnalysisRecords } from ${JSON.stringify(encoder)};
    import { freezeNativeData } from ${JSON.stringify(publication)};
    const proof = freezeNativeData({
      dependencies: [{ inputId: 'proof-input', expectedVersion: 'proof-version' }],
      queryIds: ['proof-query', 'proof-query'],
      members: Array.from({ length: 1024 }, (_, index) => ({
        lexicalPath: '/fixture/source-' + index + '.ts',
        physical: { state: 'verified', inputVersion: 'version-' + index },
      })),
    });
    const records = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
      'context-' + index,
      { proof, dependencies: [{ inputId: 'input', expectedVersion: 'version-' + index }] },
    ]));
    const encoded = encodeAnalysisRecords({ contexts: records });
    const restored = decodeAnalysisRecords({
      ...encoded,
      contexts: { first: encoded.contexts['context-0'], last: encoded.contexts['context-1999'] },
    });
    console.log(JSON.stringify({
      count: Object.keys(encoded.contexts).length,
      first: restored.contexts.first.proof.members[0],
      last: restored.contexts.last.proof.members.at(-1),
      proofDependencies: restored.contexts.first.proof.dependencies,
      proofQueries: restored.contexts.last.proof.queryIds,
      versions: [restored.contexts.first, restored.contexts.last].map(record => record.dependencies[0].expectedVersion),
    }));
  `;
  expect(runWithBoundedHeap(script, 128)).toEqual({
    count: 2000,
    first: {
      lexicalPath: '/fixture/source-0.ts',
      physical: { state: 'verified', inputVersion: 'version-0' },
    },
    last: {
      lexicalPath: '/fixture/source-1023.ts',
      physical: { state: 'verified', inputVersion: 'version-1023' },
    },
    proofDependencies: [
      { inputId: 'proof-input', expectedVersion: 'proof-version' },
    ],
    proofQueries: ['proof-query', 'proof-query'],
    versions: ['version-0', 'version-1999'],
  });
});

it('packs repeated scope references within a bounded heap', () => {
  const packer = new URL(
    '../core/analysis-cache/shared-record-table.ts',
    import.meta.url,
  ).href;
  const reader = new URL(
    '../core/analysis-cache/record-table.ts',
    import.meta.url,
  ).href;
  const script = `
    import { packSharedRecordTables } from ${JSON.stringify(packer)};
    import { unpackRecordTable } from ${JSON.stringify(reader)};
    const values = ['left', 'right'].map(scope => Array.from(
      { length: 1500 },
      (_, index) => [...Array(2048).fill('common'), scope + '-' + index],
    ));
    const packed = packSharedRecordTables(values);
    const shared = unpackRecordTable(packed.shared);
    const decoded = packed.tables.map(table => unpackRecordTable(table, shared));
    console.log(JSON.stringify({
      rows: decoded.map(value => value.length),
      first: decoded[0][0].at(-1),
      last: decoded[1].at(-1).at(-1),
      repeated: decoded[1][0].slice(0, 2),
      width: decoded[1][0].length,
    }));
  `;
  expect(runWithBoundedHeap(script, 256)).toEqual({
    rows: [1500, 1500],
    first: 'left-0',
    last: 'right-1499',
    repeated: ['common', 'common'],
    width: 2049,
  });
});

it('keeps distinct packed entries whose fingerprints collide', () => {
  const first = { 'key-0dygmkt': true };
  const second = { 'key-07dj4c6': true };
  const values = [first, second, { ...first }, { ...second }];
  expect(unpackRecordTable(packRecordTable(values))).toEqual(values);
});

it('decodes inherited field names without changing prototypes or aliases', () => {
  const decoded = unpackRecordTable({
    version: 4,
    entries: [
      ['object', 'flag', true],
      ['object', 'child', 0, '__proto__', 0, 'constructor', false],
    ],
    root: 1,
  }) as Record<string, unknown>;
  expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  expect(Object.keys(decoded)).toEqual(['child', '__proto__', 'constructor']);
  expect(decoded.child).toEqual({ flag: true });
  expect(Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value).toBe(
    decoded.child,
  );
  expect(Object.isFrozen(decoded)).toBe(true);
  expect(Object.isFrozen(decoded.child)).toBe(true);
});

it('preserves the JSON representation of sparse reference slots', () => {
  const sparse: null[] = [];
  sparse.length = 2;
  const dense = [
    [null, null],
    [null, null],
    [true, null],
  ];
  const text = JSON.stringify(packRecordTable([sparse, ...dense.slice(1)]));
  expect(text).toBe(JSON.stringify(packRecordTable(dense)));
});

function runWithBoundedHeap(script: string, megabytes: number): unknown {
  const result = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${megabytes}`,
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      script,
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it('rejects incompatible storage and graph blocks before opening the generation', () => {
  const f = fixture();
  const snapshot = records(f.file);
  const encoded = [...encodeAnalysisBlocks(snapshot)];
  const contents = new Map(
    encoded.map((item) => [item.reference.digest, Buffer.from(item.text)]),
  );
  const blocks = encoded.map((item) => item.reference);
  const index = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: { version: ANALYSIS_STORAGE, blocks },
  };
  const current = parseAnalysisSnapshot(
    readAnalysisBlocks(index, (block) => contents.get(block.digest)!),
    'fixture',
  );
  expect(current?.contexts).toEqual(snapshot.contexts);
  for (const key of [
    'graphs',
    'contributions',
    'authorities',
    'resolvedConfigs',
  ])
    expect(current).not.toHaveProperty(key);
  const legacy = {
    ...index,
    storage: {
      ...index.storage,
      blocks: [...blocks, { ...blocks[0], kind: 'graph', scope: 'legacy' }],
    },
  };
  for (const obsolete of [
    legacy,
    { ...index, storage: { ...index.storage, version: 4 } },
  ]) {
    let reads = 0;
    expect(() =>
      readAnalysisBlocks(obsolete, (block) => {
        reads += 1;
        return contents.get(block.digest)!;
      }),
    ).toThrow();
    expect(reads).toBe(0);
  }
});

it.each([
  'length',
  'receipt-block',
  'receipt-input',
  'expected-version',
  'obsolete-group',
  'record-reference',
  'shared-reference',
  'duplicate-key',
] as const)(
  'rejects %s corruption inside a correctly hashed scope envelope',
  (fault) => {
    const f = fixture();
    const snapshot = records(f.file);
    const encoded = [...encodeAnalysisBlocks(snapshot)];
    const target = encoded.find(
      (block) => block.reference.scope === f.file('a', 'tsconfig.json'),
    )!;
    const block = JSON.parse(target.text);
    const sharedBlock = encoded.find((item) => item.reference.kind === 'pool')!;
    const sharedPayload = unpackAnalysisRecord(
      JSON.parse(sharedBlock.text).payload,
    );
    const shared = unpackRecordTable(sharedPayload) as readonly unknown[];
    if (fault === 'length') block.payload.byteLength += 1;
    else if (
      ['duplicate-key', 'record-reference', 'shared-reference'].includes(fault)
    ) {
      const table = unpackAnalysisRecord(block.payload) as {
        entries: unknown[];
        root: number;
      };
      if (fault === 'duplicate-key')
        table.entries.push(['object', '__proto__', false, '__proto__', null]);
      else
        table.root =
          fault === 'record-reference'
            ? Number.MAX_SAFE_INTEGER
            : Number.MIN_SAFE_INTEGER;
      block.payload = packAnalysisRecord(table, 'json', 'brotli');
    } else {
      const payload = structuredClone(
        unpackRecordTable(unpackAnalysisRecord(block.payload), shared),
      ) as {
        graphs?: Record<string, unknown>;
        queries: Record<string, { dependencies: unknown }>;
        receiptEncoding: {
          dependencies: { inputId: unknown; expectedVersion: string }[];
        };
      };
      switch (fault) {
        case 'receipt-block': {
          payload.queries['source-0']!.dependencies = {
            receiptBlocks: [Number.MAX_SAFE_INTEGER],
          };
          break;
        }
        case 'receipt-input': {
          payload.receiptEncoding.dependencies[0]!.inputId = 1;
          break;
        }
        case 'obsolete-group': {
          payload.graphs = { legacy: {} };
          break;
        }
        case 'expected-version': {
          payload.receiptEncoding.dependencies[0]!.expectedVersion = 'stale';
          break;
        }
      }
      block.payload = packAnalysisRecord(
        packRecordTable(payload),
        'json',
        'brotli',
      );
    }
    target.text = JSON.stringify(block);
    target.reference.digest = analysisBlockDigest(target.text);
    target.reference.bytes = Buffer.byteLength(target.text);
    const contents = new Map(
      encoded.map((item) => [item.reference.digest, Buffer.from(item.text)]),
    );
    const read = () =>
      readAnalysisBlocks(
        {
          header: snapshot.header,
          configModules: snapshot.configModules,
          storage: {
            version: ANALYSIS_STORAGE,
            blocks: encoded.map((item) => item.reference),
          },
        },
        (item) => contents.get(item.digest)!,
      );
    if (fault === 'expected-version')
      expect(parseAnalysisSnapshot(read(), 'fixture')).toBeUndefined();
    else expect(read).toThrow();
  },
);
function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-shards-'));
  const rootDirectory = realpathSync.native(temporary);
  roots.push(rootDirectory);
  const file = createFixturePathResolver(rootDirectory);
  writeFileSync(
    file('package.json'),
    '{"name":"fixture","private":true,"type":"module"}',
  );
  writeFileSync(file('limina.config.mjs'), 'export default {};');
  const namespace = createLiminaArtifactNamespace({
    rootDir: rootDirectory,
    generation: 0,
  });
  const options = {
    namespace,
    identity: 'fixture',
    configPath: file('limina.config.mjs'),
    configVersion: 'fixture-config',
  };
  const cache = () =>
    new NativeAnalysisCache('fixture', undefined, {
      configVersion: 'fixture-config',
    });
  return { file, options, cache };
}
function records(file: (...segments: string[]) => string): AnalysisSnapshot {
  const snapshot = emptySnapshot('fixture', 'fixture-config');
  const dependencies = Array.from({ length: 1025 }, (_, index) => {
    const inputId = `input-${index}`;
    const expectedVersion = `version-${index}`;
    snapshot.inputs[inputId] = {
      path: file('input', String(index)),
      kind: 'content',
      version: expectedVersion,
    };
    return { inputId, expectedVersion };
  });
  for (const [id, configPath] of [
    ['source', file('a', 'tsconfig.json')],
    ['declaration', file('b', 'tsconfig.dts.json')],
  ]) {
    snapshot.projects[id] = {
      roots: [],
      members: [],
      environment: [],
      references: [],
    };
    snapshot.contexts[id] = {
      project: {
        configPath,
        fileNames: [],
        options: {},
        admissionMode: 'full-program',
        analysisBinding: { phase: 'locked', checker: 'tsc' },
      },
      environment: {
        policy: 'physical-type-roots-v1',
        effectiveTypeRoots: [],
        typeRootsHash: 'empty',
        dependencies: [],
        evidence: 'observed',
      },
      sharedEnvironment: { dependencies: [], queryIds: [], version: 'empty' },
      dependencies: [],
      queryIds: [],
      boundary: [],
      sources: {},
      typeEntries: [],
      complete: true,
    };
    for (let index = 0; index < 40; index++) {
      const query = `${id}-${index}`;
      snapshot.queries[query] = {
        contextId: id,
        file: file(id, `${index}.ts`),
        request: ['module', 'fixture'],
        result: {},
        dependencies: [...dependencies, dependencies[index]!],
        coverage: 'complete',
      };
      snapshot.contexts[id]!.queryIds.push(query);
    }
  }
  return snapshot;
}
it('keeps scope payloads independent and losslessly shares long receipt sequences', () => {
  const f = fixture();
  const snapshot = records(f.file);
  const encoded = [...encodeAnalysisBlocks(snapshot)];
  expect(
    encoded
      .filter((block) => block.reference.kind === 'facts')
      .map((block) => block.reference.scope)
      .filter((scope) => scope !== null)
      .sort(compareCodeUnits),
  ).toEqual([f.file('a', 'tsconfig.json'), f.file('b', 'tsconfig.dts.json')]);
  const index = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: encoded.map((block) => block.reference),
    },
  };
  const contents = new Map(
    encoded.map((block) => [block.reference.digest, Buffer.from(block.text)]),
  );
  expect(
    readAnalysisBlocks(index, (block) => contents.get(block.digest)!),
  ).toEqual(snapshot);
  const restored = parseAnalysisSnapshot(
    readAnalysisBlocks(index, (block) => contents.get(block.digest)!),
    'fixture',
  );
  expect(restored).toBeDefined();
  expect(
    [...encodeAnalysisBlocks(restored!)].map((block) => block.reference),
  ).toEqual(encoded.map((block) => block.reference));
  const originalSize = Buffer.byteLength(JSON.stringify(snapshot));
  expect(
    encoded.reduce((sum, block) => sum + block.reference.bytes, 0),
  ).toBeLessThan(originalSize / 10);
  snapshot.queries['source-0']!.request = ['module', 'changed'];
  const changed = [...encodeAnalysisBlocks(snapshot)];
  for (const block of changed) {
    const prior = encoded.find(
      (item) => item.reference.scope === block.reference.scope,
    )!;
    if (block.reference.scope === f.file('a', 'tsconfig.json'))
      expect(block.reference.digest).not.toBe(prior.reference.digest);
    else expect(block.reference.digest).toBe(prior.reference.digest);
  }
});

it('publishes current rows without constructing an explicit whole-cache snapshot', async () => {
  const f = fixture();
  const cache = f.cache();
  const previous = records(f.file);
  const project = previous.projects.source!;
  cache.projects.source = project;
  cache.snapshotRecords = () => {
    throw new Error('Whole-cache materialization during durable publication.');
  };
  const store = new AnalysisCacheStore(f.options);
  store.read();
  await store.publish(cache);
  const snapshot = parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(store.path),
    'fixture',
  );
  expect(snapshot?.projects.source).toEqual(project);
});

it('publishes reachable rows across paged scopes using the existing v5 blocks', async () => {
  const f = fixture();
  const expected = records(f.file);
  const cache = f.cache();
  const source = expected.contexts.source!;
  const importer = {
    contextId: 'source',
    filePath: f.file('a.ts'),
    sourceVersion: 's',
    environmentVersion: 'e',
    membershipVersion: 'm',
    dependencies: [],
    queryIds: ['foreign'],
    occurrences: [],
    facts: {},
    coverage: 'complete' as const,
  };
  source.sources[importer.filePath] = 'member';
  expected.importers.member = importer;
  expected.queries.foreign = {
    ...expected.queries['source-0']!,
    contextId: 'declaration',
  };
  source.sharedEnvironment.queryIds = ['orphan'];
  expected.queries.orphan = {
    ...expected.queries.foreign,
    contextId: 'missing',
    dependencies: [{ inputId: 'orphan-input', expectedVersion: 'v' }],
  };
  expected.inputs['orphan-input'] = {
    path: f.file('orphan.ts'),
    kind: 'content',
    version: 'v',
  };
  expected.inputs.binding = {
    path: f.file('orphan.ts'),
    kind: 'binding',
    version: 'b',
  };
  expected.inputs['member-input'] = {
    path: f.file('member.ts'),
    kind: 'content',
    version: 'v',
  };
  expected.projects.unbound = {
    roots: [],
    members: [f.file('member.ts')],
    environment: [],
    references: [],
  };
  expected.runtimeQueries.runtime = {
    ...expected.queries.orphan,
    contextId: f.file('runtime', 'tsconfig.json'),
  };
  Object.assign(cache.inputs.records, expected.inputs, {
    unused: { path: f.file('unused'), kind: 'content', version: 'z' },
  });
  Object.assign(cache.contexts, expected.contexts);
  Object.assign(cache.importers, expected.importers, {
    stale: { ...importer, queryIds: ['stale-query'] },
  });
  Object.assign(cache.queries, expected.queries, {
    'stale-query': expected.queries.foreign,
  });
  Object.assign(cache.runtimeQueries, expected.runtimeQueries);
  Object.assign(cache.projects, expected.projects);
  cache.finishProjectRecords(source.project.configPath);
  cache.finishProjectRecords(expected.contexts.declaration!.project.configPath);
  const expectedBlocks = [...encodeAnalysisBlocks(expected)];
  const actual = [...encodeScopedAnalysisBlocks(snapshotPublication(cache))];
  expect(actual).toEqual(expectedBlocks);
  const store = new AnalysisCacheStore(f.options);
  const blocks = new AnalysisCacheBlocks(
    f.options.namespace,
    path.dirname(store.path),
  );
  const candidate = snapshotPublication(cache);
  expect(candidate.projectScopes.length).toBeGreaterThan(2);
  const publication = blocks.write(candidate);
  const original = source.project.fileNames;
  source.project.fileNames = [f.file('after-capture.ts')];
  const { index: published } = await publication;
  source.project.fileNames = original;
  expect(published.storage.blocks).toEqual(
    expectedBlocks.map((block) => block.reference),
  );
  for (const { reference, text } of expectedBlocks)
    expect(blocks.read(reference, 'read-block').toString()).toBe(text);
  expect((await blocks.write(candidate)).writtenBytes).toBe(0);
  const damaged = expectedBlocks.at(-1)!;
  writeFileSync(analysisBlockPath(store.path, damaged.reference), 'broken');
  expect((await blocks.write(candidate)).writtenBytes).toBe(
    damaged.reference.bytes,
  );
  expect(blocks.read(damaged.reference, 'read-block').toString()).toBe(
    damaged.text,
  );
  const index = {
    header: expected.header,
    configModules: expected.configModules,
    storage: { version: 5, blocks: actual.map((block) => block.reference) },
  };
  const bytes = new Map(
    actual.map((block) => [block.reference.digest, Buffer.from(block.text)]),
  );
  expect(
    readAnalysisBlocks(index, (block) => bytes.get(block.digest)!),
  ).toEqual(expected);
  const previous = emptySnapshot('fixture', 'fixture-config');
  previous.contexts.source = {
    ...source,
    queryIds: [],
    sharedEnvironment: { ...source.sharedEnvironment, queryIds: [] },
    sources: {},
  };
  previous.projects.source = expected.projects.source!;
  const clean = new NativeAnalysisCache('fixture', previous, {
    configVersion: 'fixture-config',
  });
  Object.assign(clean.contexts, previous.contexts);
  Object.assign(clean.projects, previous.projects);
  clean.finishProjectRecords(source.project.configPath);
  expect(clean.snapshot()).toBe(previous);
  delete cache.inputs.records['orphan-input'];
  expect(() => [
    ...encodeScopedAnalysisBlocks(snapshotPublication(cache)),
  ]).toThrow();
});

it('detaches an unpublished producer generation before consumers read its pages', () => {
  const f = fixture();
  const seed = records(f.file);
  const cache = f.cache();
  for (const query of Object.values(seed.queries)) query.dependencies = [];
  Object.assign(cache.contexts, seed.contexts);
  const item = { version: 'before' };
  const proof = freezeNativeData({ evidence: 'original' });
  const data = {
    item,
    mapping: new Map([['first', item]]),
    choices: new Set([item, undefined]),
    proof,
  };
  const query = seed.queries['source-0']!;
  query.request = { z: 1, a: 2 };
  query.result = { data };
  Object.assign(cache.queries, seed.queries);
  cache.snapshotRecords = () => {
    throw new Error('Unexpected eager producer handoff');
  };
  const store = new AnalysisCacheStore(f.options);
  const candidate = store.refresh(cache, 'producer-handoff')!;
  expect(store.candidateOrigin).toBe('invocation-memory');
  item.version = 'after';
  data.choices.clear();
  query.request = {};
  const row = candidate.queries['source-0']!;
  const copied = (row.result as { data: typeof data }).data;
  expect(Object.keys(row.request as object)).toEqual(['z', 'a']);
  expect(copied.proof).toBe(proof);
  expect(copied.item.version).toBe('before');
  expect(copied.item).not.toBe(item);
  expect(copied.mapping.get('first')).toBe(copied.item);
  expect([...copied.choices]).toEqual([copied.item, undefined]);
  expect(candidate.queries['declaration-0']).toBeDefined();
  expect(candidate.queries['source-0']).toBe(row);
  Object.freeze(candidate);
  const consumer = new NativeAnalysisCache(
    'fixture',
    candidate,
    'fixture-config',
  );
  Object.assign(consumer.contexts, candidate.contexts);
  Object.assign(consumer.inputs.records, candidate.inputs);
  for (const id of Object.keys(candidate.queries))
    consumer.queries[id] = readAnalysisRecord(candidate.queries, id)!;
  expect(consumer.isUnchanged()).toBe(true);
  const materialized = consumer.snapshot();
  expect(materialized === candidate).toBe(true);
  expect(materialized.queries['source-0']).toBe(row);
  expect(structuredClone(materialized).queries['source-0']).toEqual(row);
  expect(consumer.snapshot()).toBe(materialized);
  query.dependencies = [{ inputId: 'missing', expectedVersion: '1' }];
  expect(() => store.refresh(cache)).toThrow();
});

it('captures later project pairs and shares the evidence they introduce', () => {
  const f = fixture();
  const snapshot = records(f.file);
  const scope = (id: string) => f.file(id, 'tsconfig.json');
  const marker = f.file('shared', 'late.d.ts');
  for (const id of ['late-a', 'late-b', 'late-c', 'late-d']) {
    const context = structuredClone(snapshot.contexts.source!);
    context.project.configPath = scope(id);
    context.project.fileNames = [marker];
    context.queryIds = [];
    snapshot.contexts[id] = context;
  }
  const expected = structuredClone(snapshot);
  const generator = encodeAnalysisBlocks(snapshot);
  const pool = generator.next().value!;
  const common = unpackRecordTable(
    unpackAnalysisRecord(JSON.parse(pool.text).payload),
  );
  expect(common).toContain(marker);
  snapshot.contexts['late-d']!.project.fileNames = ['changed-after-capture'];
  const blocks = [pool, ...generator];
  const index = {
    ...snapshot,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: blocks.map((block) => block.reference),
    },
  };
  const bytes = new Map(
    blocks.map((block) => [block.reference.digest, Buffer.from(block.text)]),
  );
  const restored = readAnalysisBlocks(
    index,
    (block) => bytes.get(block.digest)!,
  );
  expect(restored).toEqual(expected);
  const opened: (string | null)[] = [];
  const subset = readAnalysisBlocks(
    index,
    (block) => {
      opened.push(block.scope);
      return bytes.get(block.digest)!;
    },
    { filter: { scopes: new Set([scope('late-d')]) } },
  );
  expect(opened).toEqual([pool.reference.scope, null, scope('late-d')]);
  expect(subset).toHaveProperty('contexts.late-d', expected.contexts['late-d']);
});

it('isolates later blocks from mutation after the first block is encoded', () => {
  const f = fixture();
  const snapshot = records(f.file);
  const expected = structuredClone(snapshot);
  const blocks = encodeAnalysisBlocks(snapshot);
  const first = blocks.next();
  expect(first.done).toBe(false);
  snapshot.queries['source-0']!.request = ['module', 'mutated'];
  snapshot.contexts.source!.queryIds.length = 0;
  const encoded = [first.value!, ...blocks];
  const index = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: encoded.map((block) => block.reference),
    },
  };
  const bytes = new Map(
    encoded.map((block) => [block.reference.digest, Buffer.from(block.text)]),
  );
  expect(
    readAnalysisBlocks(index, (block) => bytes.get(block.digest)!),
  ).toEqual(expected);
});

it.each(['missing', 'corrupt', 'traversal'] as const)(
  'rejects a %s block after a positive restoration control',
  async (fault) => {
    const f = fixture();
    const store = new AnalysisCacheStore(f.options);
    store.read();
    await store.publish(f.cache());
    expect(
      parseAnalysisSnapshot(readStoredAnalysisSnapshot(store.path), 'fixture'),
    ).toBeDefined();
    const index = JSON.parse(
      readFileSync(store.path, 'utf8'),
    ) as AnalysisSnapshotIndex;
    const block = index.storage.blocks[0]!;
    const target = analysisBlockPath(store.path, block);
    switch (fault) {
      case 'missing': {
        rmSync(target);
        break;
      }
      case 'corrupt': {
        writeFileSync(target, '{corrupt');
        break;
      }
      case 'traversal': {
        block.digest = '../../outside';
        writeFileSync(store.path, JSON.stringify(index));
        break;
      }
    }
    expect(() => readStoredAnalysisSnapshot(store.path)).toThrow();
    const cold = new AnalysisCacheStore(f.options);
    expect(cold.read()).toBeUndefined();
    await cold.publish(f.cache());
    expect(
      parseAnalysisSnapshot(readStoredAnalysisSnapshot(store.path), 'fixture'),
    ).toBeDefined();
  },
);

it('publishes the index last and preserves shared block bytes on a forced refresh', async () => {
  const f = fixture();
  const store = new AnalysisCacheStore(f.options);
  store.read();
  await store.publish(f.cache());
  const before = readFileSync(store.path);
  const index = JSON.parse(before.toString()) as AnalysisSnapshotIndex;
  const target = analysisBlockPath(
    store.path,
    index.storage.blocks.find((block) => block.scope === null)!,
  );
  const bytes = readFileSync(target);
  const mtime = statSync(target).mtimeMs;
  const forced = new AnalysisCacheStore(f.options);
  const observer = new AnalysisObserver('forced-cache', performance.now());
  await runWithProfile(observer, async () => {
    expect(forced.read({ restore: false })).toBeUndefined();
    await forced.publish(f.cache());
  });
  expect(readFileSync(store.path)).not.toEqual(before);
  expect(readFileSync(target)).toEqual(bytes);
  expect(statSync(target).mtimeMs).toBe(mtime);
  const metrics = new Map(
    observer.snapshot().metrics.map(({ key, value }) => [key, value]),
  );
  const blockSizes = index.storage.blocks.map(
    (block) => statSync(analysisBlockPath(store.path, block)).size,
  );
  expect(metrics.get('snapshot.read-bytes.bytes')).toBe(before.length);
  expect(metrics.get('snapshot.check-baseline.calls')).toBe(2);
  expect(metrics.get('snapshot.check-baseline.bytes')).toBe(2 * before.length);
  expect(metrics.get('snapshot.check-block.calls')).toBe(blockSizes.length);
  expect(metrics.get('snapshot.check-block.bytes')).toBe(
    blockSizes.reduce((total, size) => total + size, 0),
  );
  expect(metrics.has('snapshot.read-block.calls')).toBe(false);
  expect(metrics.has('snapshot.write-block.calls')).toBe(false);
  expect(metrics.get('snapshot.write-index.calls')).toBe(1);
  expect(metrics.get('snapshot.write-index.bytes')).toBe(
    statSync(store.path).size,
  );
  expect(metrics.get('snapshot.write.calls')).toBe(1);
  const stable = readFileSync(store.path);
  const failing = new AnalysisCacheStore(f.options);
  failing.read({ restore: false });
  const cache = f.cache();
  mkdirSync(f.file('input'));
  writeFileSync(f.file('input', 'file'), 'before');
  const file = f.file('input', 'file');
  const discovery = f.file('workspace.json');
  writeFileSync(discovery, '{"projects":["input"]}');
  cache.epoch.run(() => {
    readAnalysisInput(
      file,
      () => cache.inputs.sourceDigest(file),
      'source-digest',
    );
    readAnalysisInput(discovery, () => readFileSync(discovery, 'utf8'));
  });
  const originalBlocks = readdirSync(path.dirname(target)).length;
  await expect(
    failing.publish(cache, () => {
      if (readdirSync(path.dirname(target)).length > originalBlocks)
        writeFileSync(discovery, '{"projects":["input", "new"]}');
      return cache.epoch.assertStable();
    }),
  ).rejects.toThrow(`Analysis input changed during analysis: ${discovery}`);
  expect(readFileSync(store.path)).toEqual(stable);
  expect(
    parseAnalysisSnapshot(readStoredAnalysisSnapshot(store.path), 'fixture'),
  ).toBeDefined();
});
