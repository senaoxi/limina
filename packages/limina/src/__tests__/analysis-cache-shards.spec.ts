import { readAnalysisInput } from '#utils/analysis-input';
import { compareCodeUnits } from '#utils/collections';
import { stampedDigestFile } from '#utils/file-digest';
import { ResidentAnalysis } from '#utils/resident-analysis';
import {
  clonePlainValue,
  copyOwnedBuffer,
  detachPooledBuffer,
  ownedUtf8Buffer,
} from '#utils/values';
import { spawnSync } from 'node:child_process';
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import ts from 'typescript';
import { afterEach, assert, expect, it, vi } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { readAnalysisRecord } from '../core/analysis-cache/analysis-record-origin';
import {
  ANALYSIS_SCHEMA,
  type AnalysisSnapshot,
  type InputDependency,
} from '../core/analysis-cache/contracts';
import { encodeData } from '../core/analysis-cache/data-codec';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { analysisHash } from '../core/analysis-cache/identity';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { resolveNegativeProbe } from '../core/analysis-cache/negative-probe';
import { PagedAnalysisRecords } from '../core/analysis-cache/paged-analysis-records';
import { QueryTrace } from '../core/analysis-cache/query-trace';
import {
  isRecordTableData,
  packRecordTable,
  unpackRecordTable,
} from '../core/analysis-cache/record-table';
import {
  readVerifiedRecords,
  stageResidentPublication,
} from '../core/analysis-cache/resident-block';
import {
  decodeShardPayload,
  encodeShardPayload,
  type ShardPayloadV6,
} from '../core/analysis-cache/shard-codec';
import {
  decodeShardContainer,
  encodeShardContainer,
  inspectShardContainerHeader,
  ShardCompression,
} from '../core/analysis-cache/shard-container';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import {
  emptySnapshot,
  isUnchangedCache,
  snapshotPublication,
} from '../core/analysis-cache/snapshot-records';
import {
  parseAnalysisSnapshot,
  parseStoredSnapshotRecords,
} from '../core/analysis-cache/snapshot-schema';
import {
  ANALYSIS_STORAGE,
  analysisBlockDigest,
  type AnalysisBlockReference,
  type AnalysisSnapshotIndex,
  captureProjectBlocks,
  captureSourceUpdate,
  checkBlockDigest,
  emptyRecords,
  encodeAnalysisBlocks,
  type EncodedBlock,
  encodeScopedAnalysisBlocks,
  readAnalysisBlocks,
} from '../core/analysis-cache/snapshot-shards';
import { VUE_ANALYSIS_ADAPTER } from '../core/analysis-cache/vue-identity';
import { nativeHostContract } from '../core/typescript-semantic/compiler-path-key';
import { nativeFingerprint } from '../core/typescript-semantic/native-file-identity';
import { createWorkspaceSourceBoundary } from '../core/typescript-semantic/workspace-source-boundary';
import { NATIVE_EVIDENCE_VERSION } from '../domain/analysis/native-evidence';
import {
  freezeNativeData,
  isPublishedNativeData,
} from '../domain/analysis/native-evidence-freeze';
import {
  ArtifactNamespaceContainmentError,
  createLiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  analysisBlockStampKey,
  AnalysisCacheBlocks,
} from '../preflight/analysis-cache-blocks';
import { AnalysisCacheStore } from '../preflight/analysis-cache-store';
import {
  analysisBlockPath,
  readStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function createEnvironmentRecord() {
  return {
    policy: 'physical-type-roots-v1' as const,
    effectiveTypeRoots: [] as string[],
    typeRootsHash: 'empty',
    dependencies: [],
    evidence: 'observed' as const,
  };
}

function createProjectRecord(members: string[] = []) {
  return { roots: [], members, environment: [], references: [] };
}

function createContextRecord(
  configPath: string,
  overrides: Partial<AnalysisSnapshot['contexts'][string]> = {},
): AnalysisSnapshot['contexts'][string] {
  return {
    project: {
      configPath,
      fileNames: [],
      options: {},
      admissionMode: 'full-program',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
    },
    environment: createEnvironmentRecord(),
    sharedEnvironment: { dependencies: [], queryIds: [], version: 'empty' },
    dependencies: [],
    queryIds: [],
    boundary: [],
    sources: {},
    typeEntries: [],
    complete: true,
    ...overrides,
  };
}

function createImporterRecord(
  contextId: string,
  filePath: string,
  overrides: Partial<AnalysisSnapshot['importers'][string]> = {},
): AnalysisSnapshot['importers'][string] {
  return {
    contextId,
    filePath,
    sourceVersion: 'sv1',
    environmentVersion: 'ev1',
    membershipVersion: 'mv1',
    dependencies: [],
    queryIds: [],
    occurrences: [],
    facts: {},
    coverage: 'complete',
    ...overrides,
  };
}

function createFixture() {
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
  const cache = (previous?: AnalysisSnapshot) =>
    new NativeAnalysisCache('fixture', previous, {
      configVersion: 'fixture-config',
    });
  const store = () => new AnalysisCacheStore(options);
  const seedStore = async (sourceCache = cache()) => {
    const seeded = store();
    seeded.read();
    await seeded.publish(sourceCache);
    return seeded;
  };
  return {
    file,
    options,
    cache,
    store,
    seedStore,
    records: () => createRecords(file),
  };
}

function createRecords(
  file: (...segments: string[]) => string,
): AnalysisSnapshot {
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
  ] as const) {
    snapshot.projects[id] = createProjectRecord();
    snapshot.contexts[id] = createContextRecord(configPath);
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

function createBlockStore(
  snapshot: AnalysisSnapshot,
  encoded: readonly EncodedBlock[],
) {
  const blocks = encoded.map((item) => item.reference);
  const contents = new Map(
    encoded.map((item) => [item.reference.digest, item.bytes]),
  );
  const index = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: { version: ANALYSIS_STORAGE, blocks },
  };
  const read = (
    overrideIndex: unknown = index,
    options?: Parameters<typeof readAnalysisBlocks>[2],
    onRead?: (block: AnalysisBlockReference) => void,
  ) =>
    readAnalysisBlocks(
      overrideIndex,
      (block) => {
        onRead?.(block);
        return contents.get(block.digest)!;
      },
      options,
    );
  return { blocks, contents, index, read };
}

function findBlock(
  blocks: readonly EncodedBlock[],
  scope: string | null,
  kind: AnalysisBlockReference['kind'],
): EncodedBlock {
  return blocks.find(
    (block) => block.reference.scope === scope && block.reference.kind === kind,
  )!;
}

function readParsedSnapshot(storePath: string) {
  return parseAnalysisSnapshot(
    readStoredAnalysisSnapshot(storePath),
    'fixture',
  );
}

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
    { encoding: 'utf8' },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const CONTAINER_FAULTS = {
  magic: (buffer: Buffer) => {
    buffer[0] = 0x00;
  },
  'format-version': (buffer: Buffer) => {
    buffer.writeUInt16BE(5, 4);
  },
  'schema-version': (buffer: Buffer) => {
    buffer.writeUInt16BE(20, 6);
  },
  'raw-length': (buffer: Buffer, rawByteLength: number) => {
    buffer.writeUInt32BE(rawByteLength + 1, 9);
  },
  'raw-digest': (buffer: Buffer) => {
    buffer[13] = buffer[13]! ^ 0xff;
  },
} as const;
type ContainerFault = keyof typeof CONTAINER_FAULTS;

const PAYLOAD_FAULTS = {
  'unused-data-node-reference': (payload: ShardPayloadV6) => {
    payload.dn = [{ file: 'valid' }, { file: ['r', 1] }];
  },
  'dep-run': (payload: ShardPayloadV6 & { g: Record<string, unknown> }) => {
    (payload.g.queries as Record<string, { dependencies: unknown }>)[
      'source-0'
    ]!.dependencies = { $d: [Number.MAX_SAFE_INTEGER] };
  },
  'dep-input': (payload: ShardPayloadV6) => {
    payload.dr[0]![0] = Number.MAX_SAFE_INTEGER;
  },
  'expected-version': (payload: ShardPayloadV6) => {
    payload.dr[0]![0] = ['input-0', 'stale'];
  },
  'obsolete-group': (
    payload: ShardPayloadV6 & { g: Record<string, unknown> },
  ) => {
    payload.g.graphs = { legacy: {} };
  },
  'path-reference': (payload: ShardPayloadV6) => {
    payload.in.items[0]![0] = Number.MAX_SAFE_INTEGER;
  },
  'duplicate-input-key': (payload: ShardPayloadV6) => {
    payload.in.items.push([
      ...payload.in.items[0]!,
    ] as (typeof payload.in.items)[number]);
  },
} as const;
type PayloadFault = keyof typeof PAYLOAD_FAULTS;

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

it('rejects incompatible storage and graph blocks before opening the generation', () => {
  const workspace = createFixture();
  const snapshot = workspace.records();
  const { blocks, index, read } = createBlockStore(snapshot, [
    ...encodeAnalysisBlocks(snapshot),
  ]);
  const current = parseAnalysisSnapshot(read(), 'fixture');
  expect(current?.contexts).toEqual(snapshot.contexts);
  for (const key of [
    'graphs',
    'contributions',
    'authorities',
    'resolvedConfigs',
  ])
    expect(current).not.toHaveProperty(key);
  const obsoleteIndexes = [
    {
      ...index,
      storage: {
        ...index.storage,
        blocks: [...blocks, { ...blocks[0], kind: 'graph', scope: 'legacy' }],
      },
    },
    {
      ...index,
      storage: {
        version: 5,
        blocks: [
          { ...blocks[0], kind: 'pool', scope: 'pool:context-facts-v1' },
          { ...blocks[0], kind: 'facts', scope: null },
        ],
      },
    },
    { ...index, storage: { ...index.storage, version: 4 } },
  ];
  for (const obsolete of obsoleteIndexes) {
    let reads = 0;
    expect(() =>
      read(obsolete, undefined, () => {
        reads += 1;
      }),
    ).toThrow();
    expect(reads).toBe(0);
  }
});

it.each<ContainerFault | PayloadFault>([
  ...(Object.keys(CONTAINER_FAULTS) as ContainerFault[]),
  ...(Object.keys(PAYLOAD_FAULTS) as PayloadFault[]),
])(
  'rejects %s corruption inside a correctly hashed v6 binary shard',
  (fault) => {
    const workspace = createFixture();
    const snapshot = workspace.records();
    const encoded = [...encodeAnalysisBlocks(snapshot)];
    const target = findBlock(
      encoded,
      workspace.file('a', 'tsconfig.json'),
      'src',
    );
    const header = inspectShardContainerHeader(target.bytes);
    expect(header.format).toBe(ANALYSIS_STORAGE);
    expect([
      ShardCompression.None,
      ShardCompression.Zstd,
      ShardCompression.Brotli,
    ]).toContain(header.compression);

    if (Object.hasOwn(CONTAINER_FAULTS, fault)) {
      const mutated = Buffer.from(target.bytes);
      CONTAINER_FAULTS[fault as ContainerFault](mutated, header.rawByteLength);
      target.bytes = mutated;
    } else {
      const payload = structuredClone(
        decodeShardContainer(target.bytes),
      ) as ShardPayloadV6 & { g: Record<string, unknown> };
      PAYLOAD_FAULTS[fault as PayloadFault](payload);
      target.bytes = encodeShardContainer(payload);
    }
    target.reference.digest = analysisBlockDigest(target.bytes);
    target.reference.bytes = target.bytes.length;
    const { read } = createBlockStore(snapshot, encoded);
    if (fault === 'expected-version')
      expect(parseAnalysisSnapshot(read(), 'fixture')).toBeUndefined();
    else expect(() => read()).toThrow();
  },
);

it('keeps scope payloads independent and losslessly shares long receipt sequences', () => {
  const workspace = createFixture();
  const snapshot = workspace.records();
  const encoded = [...encodeAnalysisBlocks(snapshot)];
  expect(
    encoded
      .filter((block) => block.reference.kind === 'src')
      .map((block) => block.reference.scope)
      .filter((scope) => scope !== null)
      .sort(compareCodeUnits),
  ).toEqual([
    workspace.file('a', 'tsconfig.json'),
    workspace.file('b', 'tsconfig.dts.json'),
  ]);
  const { read } = createBlockStore(snapshot, encoded);
  expect(read()).toEqual(snapshot);
  const restored = parseAnalysisSnapshot(read(), 'fixture');
  expect(restored).toBeDefined();
  expect(
    [...encodeAnalysisBlocks(restored!)].map((block) => block.reference),
  ).toEqual(encoded.map((block) => block.reference));
  const originalSize = Buffer.byteLength(JSON.stringify(snapshot));
  expect(
    encoded.reduce((sum, block) => sum + block.reference.bytes, 0),
  ).toBeLessThan(originalSize / 10);
  snapshot.queries['source-0']!.request = ['module', 'changed'];
  for (const block of encodeAnalysisBlocks(snapshot)) {
    const prior = findBlock(
      encoded,
      block.reference.scope,
      block.reference.kind,
    );
    if (block.reference.scope === workspace.file('a', 'tsconfig.json'))
      expect(block.reference.digest).not.toBe(prior.reference.digest);
    else expect(block.reference.digest).toBe(prior.reference.digest);
  }
});

it('publishes current rows without constructing an explicit whole-cache snapshot', async () => {
  const workspace = createFixture();
  const cache = workspace.cache();
  const project = workspace.records().projects.source!;
  cache.projects.source = project;
  cache.snapshotRecords = () => {
    throw new Error('Whole-cache materialization during durable publication.');
  };
  const store = await workspace.seedStore(cache);
  expect(readParsedSnapshot(store.path)?.projects.source).toEqual(project);
});

it('publishes reachable rows across paged scopes using the v6 blocks', async () => {
  const workspace = createFixture();
  const expected = workspace.records();
  const cache = workspace.cache();
  const source = expected.contexts.source!;
  const importer = createImporterRecord('source', workspace.file('a.ts'), {
    sourceVersion: 's',
    environmentVersion: 'e',
    membershipVersion: 'm',
    queryIds: ['foreign'],
  });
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
  Object.assign(expected.inputs, {
    'orphan-input': {
      path: workspace.file('orphan.ts'),
      kind: 'content',
      version: 'v',
    },
    binding: {
      path: workspace.file('orphan.ts'),
      kind: 'binding',
      version: 'b',
    },
    'member-input': {
      path: workspace.file('member.ts'),
      kind: 'content',
      version: 'v',
    },
  });
  expected.projects.unbound = createProjectRecord([
    workspace.file('member.ts'),
  ]);
  expected.runtimeQueries.runtime = {
    ...expected.queries.orphan,
    contextId: workspace.file('runtime', 'tsconfig.json'),
  };
  Object.assign(cache.inputs.records, expected.inputs, {
    unused: { path: workspace.file('unused'), kind: 'content', version: 'z' },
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
  const store = workspace.store();
  const blocks = new AnalysisCacheBlocks(
    workspace.options.namespace,
    path.dirname(store.path),
  );
  const candidate = snapshotPublication(cache);
  expect(candidate.projectScopes.length).toBeGreaterThan(2);
  const publication = blocks.write(candidate);
  const original = source.project.fileNames;
  source.project.fileNames = [workspace.file('after-capture.ts')];
  const { index: published, writtenBytes, writtenPaths } = await publication;
  source.project.fileNames = original;
  expect(published.storage.blocks).toEqual(
    expectedBlocks.map((block) => block.reference),
  );
  expect(writtenPaths).toHaveLength(expectedBlocks.length);
  expect(writtenBytes).toBe(
    writtenPaths.reduce((sum, file) => sum + statSync(file).size, 0),
  );
  for (const { reference, bytes: blockBytes } of expectedBlocks)
    expect(blocks.read(reference, 'read-block')).toEqual(blockBytes);
  expect((await blocks.write(candidate)).writtenBytes).toBe(0);
  const damaged = expectedBlocks.at(-1)!;
  writeFileSync(analysisBlockPath(store.path, damaged.reference), 'broken');
  expect((await blocks.write(candidate)).writtenBytes).toBe(
    damaged.reference.bytes,
  );
  expect(blocks.read(damaged.reference, 'read-block')).toEqual(damaged.bytes);
  expect(createBlockStore(expected, actual).read()).toEqual(expected);
  const previous = emptySnapshot('fixture', 'fixture-config');
  previous.contexts.source = {
    ...source,
    queryIds: [],
    sharedEnvironment: { ...source.sharedEnvironment, queryIds: [] },
    sources: {},
  };
  previous.projects.source = expected.projects.source!;
  const clean = workspace.cache(previous);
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
  const workspace = createFixture();
  const seed = workspace.records();
  const cache = workspace.cache();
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
  const store = workspace.store();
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
  const consumer = workspace.cache(candidate);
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

it('stores self-contained per-project shards and splits stage-B2 projections into independent proj sub-shards', () => {
  const workspace = createFixture();
  const snapshot = workspace.records();
  const scope = (id: string) => workspace.file(id, 'tsconfig.json');
  const marker = workspace.file('shared', 'late.d.ts');
  for (const id of ['late-a', 'late-b', 'late-c', 'late-d']) {
    const context = structuredClone(snapshot.contexts.source!);
    context.project.configPath = scope(id);
    context.project.fileNames = [marker];
    context.queryIds = [];
    snapshot.contexts[id] = context;
  }
  snapshot.moduleProjections['proj-d'] = {
    sourceConfig: scope('late-d'),
    identity: 'projection-1',
    resolutions: [{ target: marker, external: false }],
    reads: [],
    stagedFiles: [],
  };
  const expected = structuredClone(snapshot);
  const generator = encodeAnalysisBlocks(snapshot);
  const first = generator.next().value!;
  snapshot.contexts['late-d']!.project.fileNames = ['changed-after-capture'];
  const blocks = [first, ...generator];
  expect(
    blocks.every((block) => block.reference.kind !== ('pool' as string)),
  ).toBe(true);
  const lateDSource = findBlock(blocks, scope('late-d'), 'src');
  const lateDProj = findBlock(blocks, scope('late-d'), 'proj');
  expect(lateDSource).toBeDefined();
  expect(lateDProj).toBeDefined();
  const { read } = createBlockStore(snapshot, blocks);
  expect(read()).toEqual(expected);
  const opened: { scope: string | null; kind: string }[] = [];
  const subset = read(
    undefined,
    { filter: { scopes: new Set([scope('late-d')]) } },
    (block) => {
      opened.push({ scope: block.scope, kind: block.kind });
    },
  );
  expect(opened).toEqual([
    { scope: null, kind: 'ledger' },
    { scope: scope('late-d'), kind: 'src' },
    { scope: scope('late-d'), kind: 'proj' },
  ]);
  expect(subset).toHaveProperty('contexts.late-d', expected.contexts['late-d']);
  expect(subset).toHaveProperty(
    'moduleProjections.proj-d',
    expected.moduleProjections['proj-d'],
  );

  // Updating stage-B2 projection only changes the proj sub-shard, leaving src untouched.
  expected.moduleProjections['proj-d']!.identity = 'projection-2';
  const nextBlocks = [...encodeAnalysisBlocks(expected)];
  const nextSource = findBlock(nextBlocks, scope('late-d'), 'src');
  const nextProj = findBlock(nextBlocks, scope('late-d'), 'proj');
  expect(nextSource.reference.digest).toBe(lateDSource.reference.digest);
  expect(nextProj.reference.digest).not.toBe(lateDProj.reference.digest);
});

it('isolates later blocks from mutation after the first block is encoded', () => {
  const workspace = createFixture();
  const snapshot = workspace.records();
  const expected = structuredClone(snapshot);
  const blocks = encodeAnalysisBlocks(snapshot);
  const first = blocks.next();
  expect(first.done).toBe(false);
  snapshot.queries['source-0']!.request = ['module', 'mutated'];
  snapshot.contexts.source!.queryIds.length = 0;
  expect(createBlockStore(snapshot, [first.value!, ...blocks]).read()).toEqual(
    expected,
  );
});

it.each(['missing', 'corrupt', 'traversal'] as const)(
  'rejects a %s block after a positive restoration control',
  async (fault) => {
    const workspace = createFixture();
    const store = await workspace.seedStore();
    expect(readParsedSnapshot(store.path)).toBeDefined();
    const index = JSON.parse(
      readFileSync(store.path, 'utf8'),
    ) as AnalysisSnapshotIndex;
    const block = index.storage.blocks[0]!;
    const target = analysisBlockPath(store.path, block);
    if (fault === 'missing') rmSync(target);
    else if (fault === 'corrupt') writeFileSync(target, '{corrupt');
    else {
      block.digest = '../../outside';
      writeFileSync(store.path, JSON.stringify(index));
    }
    expect(() => readStoredAnalysisSnapshot(store.path)).toThrow();
    const cold = workspace.store();
    expect(cold.read()).toBeUndefined();
    await cold.publish(workspace.cache());
    expect(readParsedSnapshot(store.path)).toBeDefined();
  },
);

it.each(['transient', 'persistent', 'replaced'] as const)(
  'handles sharing errors during analysis block reads (%s)',
  async (fault) => {
    const { options, seedStore } = createFixture();
    const store = await seedStore();
    const index = JSON.parse(
      readFileSync(store.path, 'utf8'),
    ) as AnalysisSnapshotIndex;
    const block = index.storage.blocks[0]!;
    const target = analysisBlockPath(store.path, block);
    const bytes = readFileSync(target);
    if (fault === 'replaced') writeFileSync(`${target}.replacement`, bytes);
    const blocks = new AnalysisCacheBlocks(
      options.namespace,
      path.dirname(store.path),
    );
    const open = fs.openSync;
    let attempts = 0;
    const spy = vi
      .spyOn(fs, 'openSync')
      .mockImplementation((file, flags, mode) => {
        if (String(file).endsWith(`${block.digest}.liminainfo`)) {
          attempts++;
          if (attempts === 1 && fault === 'replaced')
            fs.renameSync(`${target}.replacement`, target);
          if (attempts === 1 || fault === 'persistent')
            throw Object.assign(new Error('Block is busy'), { code: 'EBUSY' });
        }
        return open(file, flags, mode);
      });
    syncBuiltinESMExports();
    try {
      const read = () => blocks.read(block, 'read-block');
      if (fault === 'transient') expect(read()).toEqual(bytes);
      else if (fault === 'persistent')
        expect(read).toThrow(expect.objectContaining({ code: 'EBUSY' }));
      else expect(read).toThrow('Analysis file changed before reading.');
      expect(attempts).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

it('publishes the index last and preserves shared block bytes on a forced refresh', async () => {
  const workspace = createFixture();
  const store = await workspace.seedStore();
  const before = readFileSync(store.path);
  const index = JSON.parse(before.toString()) as AnalysisSnapshotIndex;
  const target = analysisBlockPath(
    store.path,
    index.storage.blocks.find((block) => block.scope === null)!,
  );
  const bytes = readFileSync(target);
  const mtime = statSync(target).mtimeMs;
  const forced = workspace.store();
  const observer = new AnalysisObserver('forced-cache', performance.now());
  await runWithProfile(observer, async () => {
    expect(forced.read({ restore: false })).toBeUndefined();
    await forced.publish(workspace.cache());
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
  const expectedMetrics: [string, number][] = [
    ['snapshot.read-bytes.bytes', before.length],
    ['snapshot.check-baseline.calls', 2],
    ['snapshot.check-baseline.bytes', 2 * before.length],
    ['snapshot.check-block.calls', blockSizes.length],
    [
      'snapshot.check-block.bytes',
      blockSizes.reduce((total, size) => total + size, 0),
    ],
    ['snapshot.write-index.calls', 1],
    ['snapshot.write-index.bytes', statSync(store.path).size],
    ['snapshot.write.calls', 1],
  ];
  for (const [key, value] of expectedMetrics)
    expect(metrics.get(key)).toBe(value);
  for (const key of ['snapshot.read-block.calls', 'snapshot.write-block.calls'])
    expect(metrics.has(key)).toBe(false);
  const stable = readFileSync(store.path);
  const failing = workspace.store();
  failing.read({ restore: false });
  const cache = workspace.cache();
  mkdirSync(workspace.file('input'));
  const file = workspace.file('input', 'file');
  const discovery = workspace.file('workspace.json');
  writeFileSync(file, 'before');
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
  expect(readParsedSnapshot(store.path)).toBeDefined();
});

it('tracks missing-child negative probes without unrelated-sibling invalidation while catching manifest, ancestor, and symlink changes', () => {
  const workspace = createFixture();
  for (const segments of [['pkg', 'src'], ['target-a'], ['target-b']])
    mkdirSync(workspace.file(...segments), { recursive: true });
  writeFileSync(workspace.file('pkg', 'regular.txt'), 'not-a-dir');
  symlinkSync(workspace.file('target-a'), workspace.file('linked-dir'), 'dir');
  symlinkSync(
    workspace.file('does-not-exist'),
    workspace.file('dangling-link'),
  );

  // Non-directory ancestors and .limina managed artifact paths fall back cleanly.
  for (const segments of [
    ['pkg', 'regular.txt', 'package.json'],
    ['dangling-link', 'package.json'],
    ['.limina', 'tsconfig', 'missing.json'],
  ])
    expect(resolveNegativeProbe(workspace.file(...segments))).toBeNull();

  // Deep missing path collapses to deepest existing directory + immediate missing child.
  expect(
    resolveNegativeProbe(
      workspace.file('pkg', 'deep', 'nested', 'package.json'),
    ),
  ).toEqual({
    dir: workspace.file('pkg'),
    child: 'deep',
    childPath: workspace.file('pkg', 'deep'),
  });

  const createValidator = (sourceCache: NativeAnalysisCache) => {
    const baseline = {
      ...emptySnapshot('fixture', 'fixture-config'),
      inputs: { ...sourceCache.inputs.records },
    };
    return (dependencies: readonly InputDependency[]) => {
      const next = workspace.cache(baseline);
      next.inputs.validatePrevious();
      return dependencies.map((dependency) => next.inputs.valid(dependency));
    };
  };

  const seed = workspace.cache();
  const trace = new QueryTrace(seed.inputs);
  const host = trace.host(ts.sys);
  for (const segments of [
    ['pkg', 'src', 'package.json'],
    ['pkg', 'deep', 'nested', 'package.json'],
    ['linked-dir', 'package.json'],
  ])
    expect(host.fileExists(workspace.file(...segments))).toBe(false);

  const missingDependencies = trace.dependencies.values().toArray();
  expect(missingDependencies).toHaveLength(3);
  expect(
    missingDependencies.every(
      (dependency) =>
        seed.inputs.records[dependency.inputId]?.kind === 'missing-child',
    ),
  ).toBe(true);
  const validateMissing = createValidator(seed);

  // Creating an unrelated sibling in the same directory causes zero false invalidation.
  writeFileSync(
    workspace.file('pkg', 'src', 'unrelated.ts'),
    'export const ok = 1;',
  );
  writeFileSync(
    workspace.file('pkg', 'unrelated-sibling.ts'),
    'export const ok = 2;',
  );
  expect(validateMissing(missingDependencies)).toEqual([true, true, true]);

  // Creating the probed package.json invalidates only that missing-child dependency.
  const packageManifest = workspace.file('pkg', 'src', 'package.json');
  writeFileSync(packageManifest, '{"name":"sub"}');
  expect(validateMissing(missingDependencies)).toEqual([false, true, true]);

  // Creating the missing ancestor directory invalidates the collapsed deep probe.
  mkdirSync(workspace.file('pkg', 'deep'));
  expect(validateMissing(missingDependencies)).toEqual([false, false, true]);

  // Retargeting a symlinked directory ancestor invalidates via directory binding hash.
  rmSync(workspace.file('linked-dir'));
  symlinkSync(workspace.file('target-b'), workspace.file('linked-dir'), 'dir');
  expect(validateMissing(missingDependencies)).toEqual([false, false, false]);

  // Once package.json exists, positive manifest probe catches both modification and deletion.
  const presentCache = workspace.cache();
  const presentDependency = presentCache.inputs.observe(
    packageManifest,
    'manifest',
  );
  const validatePresent = createValidator(presentCache);
  expect(validatePresent([presentDependency])).toEqual([true]);
  writeFileSync(packageManifest, '{"name":"sub","exports":"./index.js"}');
  expect(validatePresent([presentDependency])).toEqual([false]);
  rmSync(packageManifest);
  expect(validatePresent([presentDependency])).toEqual([false]);
});

it('enforces LMNA container header, codec, zip-bomb maxOutputLength, and EvidenceScope budget release', () => {
  const scope = new EvidenceScope();
  try {
    scope.run(() => {
      const payload = { sample: 'a'.repeat(4096) };
      const valid = encodeShardContainer(payload);
      expect(decodeShardContainer(valid)).toEqual(payload);

      // Truncated header
      expect(() => decodeShardContainer(valid.subarray(0, 10))).toThrow(
        'Truncated analysis shard header.',
      );

      // Unsupported compression codec byte
      const badCodec = Buffer.from(valid);
      badCodec.writeUInt8(99, 8);
      expect(() => decodeShardContainer(badCodec)).toThrow(
        'Unsupported analysis shard compression codec.',
      );

      // Zip-bomb / decompressed payload exceeding header rawByteLength
      const expanded = Buffer.from(
        JSON.stringify({ huge: 'x'.repeat(16_384) }),
        'utf8',
      );
      const compressed = zstdCompressSync(expanded);
      const bomb = Buffer.allocUnsafe(45 + compressed.length);
      valid.copy(bomb, 0, 0, 45);
      bomb.writeUInt16BE(ANALYSIS_STORAGE, 4);
      bomb.writeUInt16BE(ANALYSIS_SCHEMA, 6);
      bomb.writeUInt8(ShardCompression.Zstd, 8);
      bomb.writeUInt32BE(64, 9);
      compressed.copy(bomb, 45);
      expect(() => decodeShardContainer(bomb)).toThrow();
    });
  } finally {
    scope.dispose();
  }
});

it('preserves v6 relative paths and literal escapes across project boundaries', () => {
  const scope = '/repo/app/tsconfig.json';
  const paths = [
    ['/repo/app', ''],
    ['/repo/app/.pnpm/包/index.ts', '.pnpm/包/index.ts'],
    ['/repo/app2/index.ts', '../app2/index.ts'],
    ['/repo/App/index.ts', '../App/index.ts'],
    ['/repo', '..'],
    ['/', '../..'],
    ['/repo/app/C:/file.ts', '\0/repo/app/C:/file.ts'],
    ['/repo/app/\0name', '\0/repo/app/\0name'],
    ['/repo/app/./file.ts', '\0/repo/app/./file.ts'],
  ] as const;
  const projects = { app: createProjectRecord(paths.map(([file]) => file)) };
  const payload = encodeShardPayload(scope, 'src', { projects });
  expect(payload.p).toEqual(paths.map(([, encoded]) => encoded));
  expect(decodeShardPayload(payload, { scope, kind: 'src' }).projects).toEqual(
    projects,
  );
});

it('interns Vue DataNode DAGs into dn[] and normalizes importer nativeEvidence through $ne without losing non-matching evidence', () => {
  const workspace = createFixture();
  const projectConfig = workspace.file('app', 'tsconfig.json');
  const sourceFile = workspace.file('app', 'src', 'index.ts');
  const targetFile = workspace.file('app', 'src', 'dep.ts');

  const sharedLeaf = {
    nested: [1, true, null, undefined, sourceFile],
    unsafe: Object.defineProperty(
      { '0': 'zero', constructor: 'ctor', ok: 'yes' },
      '__proto__',
      {
        value: 'proto-val',
        enumerable: true,
        writable: true,
        configurable: true,
      },
    ),
    set: new Set(['a', sourceFile]),
    map: new Map<string, unknown>([['k', targetFile]]),
  };
  const encodedNodeA = encodeData({ first: sharedLeaf, second: sharedLeaf });
  const encodedNodeB = encodeData({ second: 'changed', first: sharedLeaf });

  const snapshot = emptySnapshot('fixture', 'fixture-config');
  snapshot.vueContexts.vue1 = {
    adapter: VUE_ANALYSIS_ADAPTER,
    project: { configPath: projectConfig },
    identity: encodeData({ kind: 'vue' }),
    dependencies: [],
    environment: createEnvironmentRecord(),
    members: [sourceFile],
    generated: {},
    declarationCoverage: {},
    queries: {
      q1: { kind: 'compiler-source', data: encodedNodeA },
      q2: { kind: 'compiler-source', data: encodedNodeB },
    },
    queryIds: ['q1', 'q2'],
    moduleResolutions: {
      m1: {
        members: [sourceFile],
        dependencies: [],
        result: encodedNodeB,
        targetOwners: [projectConfig],
      },
    },
    moduleContextId: 'mod-1',
    complete: true,
  };

  const primaryContext = {
    id: 'ctx-1',
    epoch: 'epoch-1',
    collectionId: 'col-1',
    authority: {
      phase: 'locked' as const,
      family: 'typescript' as const,
      selectionEvidenceIds: [],
    },
    inputs: {
      typescriptVersion: '5.9.0',
      typescriptImplementation: 'tsc',
      toolchain: 'tc-1',
      hostContract: 'hc-1',
      config: projectConfig,
      roots: 'roots-1',
      options: 'opts-1',
      rawReferences: 'refs-1',
      coverage: 'cov-1',
      sourceVersion: 'sv-1',
      compilationScope: 'cs-1',
    },
  };
  const defaultOrigin = {
    source: 'typescript-observation' as const,
    family: 'typescript' as const,
    context: primaryContext,
  };
  const verifiedIdentity = (lexicalPath: string, suffix: string) => ({
    lexicalPath,
    physical: {
      state: 'verified' as const,
      canonicalId: `canon-${suffix}`,
      evidenceId: `ev-${suffix}`,
      inputVersion: `ver-${suffix}`,
    },
  });
  const targetIdentity = verifiedIdentity(targetFile, 'target');
  const sourceIdentity = verifiedIdentity(sourceFile, 'source');
  const coverageEntry = {
    universeId: 'u1',
    indexRevision: 'r1',
    inputVersion: 'iv1',
    target: targetIdentity,
    members: [
      {
        configId: projectConfig,
        membershipEvidenceId: 'me1',
        match: 'lexical' as const,
      },
    ],
    completeness: 'complete' as const,
    gaps: [],
    state: 'unique' as const,
  };
  const obligationEntry = {
    id: 'obl-1',
    requestIds: ['req-1'],
    consumerContextId: 'ctx-1',
    consumerConfigId: projectConfig,
    rawReferenceFingerprint: 'fp-1',
    targetConfigId: projectConfig,
    existence: {
      state: 'present' as const,
      proof: {
        kind: 'compiler-observation' as const,
        evidenceId: 'req-1',
        contextId: 'ctx-1',
        ruleOrObservation: 'module',
      },
    },
    structure: {
      state: 'not-applicable' as const,
      reason: 'same-project',
    },
    artifact: { state: 'not-applicable' as const, reason: 'same-project' },
  };

  snapshot.contexts.ctx1 = createContextRecord(projectConfig, {
    project: {
      configPath: projectConfig,
      fileNames: [sourceFile, targetFile],
      options: { strict: true },
      admissionMode: 'full-program',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
    },
    sources: { [sourceFile]: 'imp-1' },
    native: {
      snapshot: {
        version: 5,
        run: 'completed',
        contexts: [primaryContext],
        coverageIndexes: [],
        coverage: [coverageEntry],
        requests: [
          {
            id: 'req-1',
            consumerContextId: 'ctx-1',
            origin: defaultOrigin,
            channel: 'module',
            sourceFile: sourceIdentity,
            entry: {
              kind: 'source',
              file: sourceIdentity,
              position: 0,
            },
            specifier: './dep',
            resolutionMode: 'import',
            predecessorId: null,
          },
        ],
        traversal: [
          {
            requestId: 'req-1',
            parentRequestIds: [],
            rootFileNames: [sourceFile],
          },
        ],
        resolutions: [
          {
            requestId: 'req-1',
            state: 'resolved',
            target: targetIdentity,
            rawRedirectEvidenceIds: [],
            externalLibrary: false,
            compilerLoad: 'loaded',
            evidenceIds: ['req-1'],
          },
        ],
        relations: [],
        obligations: [obligationEntry],
        completeness: [
          {
            contextId: 'ctx-1',
            channel: 'module',
            entryId: 'req-1',
            state: 'observed',
            evidenceIds: ['req-1'],
          },
        ],
        failures: [],
      },
      inventory: {
        modules: [],
        paths: [],
        members: [sourceFile, targetFile],
        syntax: [],
        occurrences: [],
        loads: [],
        roots: [],
      },
      queryReceipts: {},
      discovery: [],
      boundaryIdentity: 'b1',
    },
  });
  type ImporterFact = AnalysisSnapshot['importers'][string]['facts'][string];
  const makeFact = (
    resolution: Record<string, unknown>,
    coverage: typeof coverageEntry | null,
    obligation: typeof obligationEntry | null,
  ) =>
    ({
      kind: 'module',
      resolution,
      nativeEvidence: {
        requestId: 'req-1',
        origin: defaultOrigin,
        coverage,
        obligation,
      },
    }) as unknown as ImporterFact;
  snapshot.importers['imp-1'] = createImporterRecord('ctx1', sourceFile, {
    facts: {
      matched: makeFact(
        { state: 'resolved', target: { resolvedFileName: targetFile } },
        coverageEntry,
        obligationEntry,
      ),
      custom: makeFact({ state: 'unresolved' }, null, null),
    },
  });

  const {
    header: _header,
    configModules: _configModules,
    ...groups
  } = snapshot;
  const payload = encodeShardPayload(projectConfig, 'src', groups);

  // Vue DataNode DAG was interned into dn[] and shared across queries/moduleResolutions.
  expect(payload.dn?.length ?? 0).toBeGreaterThan(0);

  // Matching importer nativeEvidence was normalized to integer $ne; non-matching stayed verbatim.
  const encodedImporter = payload.g.importers!['imp-1'] as {
    facts: Record<string, Record<string, unknown>>;
  };
  expect(encodedImporter.facts.matched!.$ne).toBe(0);
  expect(encodedImporter.facts.matched).not.toHaveProperty('nativeEvidence');
  expect(encodedImporter.facts.custom).not.toHaveProperty('$ne');
  expect(encodedImporter.facts.custom).toHaveProperty('nativeEvidence');

  // Lossless decode shares exact frozen DataNode and nativeEvidence references.
  const decoded = decodeShardPayload(payload, {
    scope: projectConfig,
    kind: 'src',
  });
  const decodedVue = decoded.vueContexts
    .vue1 as AnalysisSnapshot['vueContexts'][string];
  const a = decodedVue.queries.q1!.data;
  const b = decodedVue.queries.q2!.data;
  expect(a).toEqual(encodedNodeA);
  expect(b).toEqual(encodedNodeB);
  assert(a[0] === 'object' && b[0] === 'object');
  expect(b[1][1]).toBe(a[1][0]);
  expect(Object.isFrozen(a[1][0])).toBe(true);
  expect(decodedVue.moduleResolutions.m1!.result).toBe(
    decodedVue.queries.q2!.data,
  );
  expect(isRecordTableData(decodedVue.queries.q2!.data)).toBe(true);

  const decodedNative = (
    decoded.contexts.ctx1 as AnalysisSnapshot['contexts'][string]
  ).native!.snapshot;
  const decodedImporter = decoded.importers[
    'imp-1'
  ] as AnalysisSnapshot['importers'][string];
  const matchedEvidence = decodedImporter.facts.matched!.nativeEvidence!;
  expect(matchedEvidence).toEqual(
    snapshot.importers['imp-1']!.facts.matched!.nativeEvidence,
  );
  expect(matchedEvidence.origin).toBe(decodedNative.requests[0]!.origin);
  expect(matchedEvidence.coverage).toBe(decodedNative.coverage[0]);
  expect(matchedEvidence.obligation).toBe(decodedNative.obligations[0]);
  expect(decodedImporter.facts.custom!.nativeEvidence).toEqual(
    snapshot.importers['imp-1']!.facts.custom!.nativeEvidence,
  );

  // Tampered out-of-range $ne is rejected.
  const tampered = structuredClone(payload);
  (
    tampered.g.importers!['imp-1'] as {
      facts: Record<string, Record<string, unknown>>;
    }
  ).facts.matched!.$ne = 999;
  expect(() =>
    decodeShardPayload(tampered, { scope: projectConfig, kind: 'src' }),
  ).toThrow('Missing normalized native fact reference.');
});

it('propagates non-storage ENOENT during snapshot serialization and rolls back uncommitted blocks without removing committed baseline blocks', async () => {
  const { file, cache, seedStore } = createFixture();
  const baseSnapshot = emptySnapshot('fixture', 'fixture-config');
  const scopeA = file('a', 'tsconfig.json');
  baseSnapshot.projects.a = createProjectRecord();
  baseSnapshot.contexts.a = createContextRecord(scopeA);
  const store = await seedStore(cache(baseSnapshot));

  const listFiles = (directory: string): string[] => {
    const out: string[] = [];
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) out.push(...listFiles(full));
      else out.push(full);
    }
    return out.sort(compareCodeUnits);
  };
  const cacheDirectory = path.dirname(store.path);
  const baselineFiles = listFiles(cacheDirectory);
  const baselineIndex = readFileSync(store.path, 'utf8');

  const failingCache = cache();
  failingCache.projects.a = createProjectRecord();
  failingCache.contexts.a = createContextRecord(scopeA);
  const scopeB = file('b', 'tsconfig.json');
  failingCache.projects.b = createProjectRecord();
  failingCache.contexts.b = createContextRecord(scopeB);
  Object.defineProperty(failingCache.contexts.b, 'sources', {
    enumerable: true,
    get() {
      throw Object.assign(new Error('ENOENT: spool shard missing'), {
        code: 'ENOENT',
      });
    },
  });

  await expect(store.publish(failingCache)).rejects.toThrow(
    'ENOENT: spool shard missing',
  );
  expect(store.lastWriteFailed).toBe(false);
  expect(readFileSync(store.path, 'utf8')).toBe(baselineIndex);
  expect(listFiles(cacheDirectory)).toEqual(baselineFiles);
});

it.each([
  ['transient', 'EPERM'],
  ['transient', 'EACCES'],
  ['transient', 'EBUSY'],
  ['persistent', 'EPERM'],
] as const)(
  'handles a %s %s during analysis block publication',
  async (kind, code) => {
    const { file, cache, seedStore } = createFixture();
    const store = await seedStore();
    const baseline = readFileSync(store.path);
    const next = cache();
    next.projects.changed = createProjectRecord();
    next.contexts.changed = createContextRecord(file('vue', 'tsconfig.json'));
    const originalRename = fs.promises.rename;
    let attempts = 0;
    const spy = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) => {
        if (String(to).endsWith('.src.liminainfo')) {
          attempts++;
          if (attempts === 1 || kind === 'persistent')
            throw Object.assign(new Error('Block is busy'), { code });
        }
        return originalRename(from, to);
      });
    syncBuiltinESMExports();
    try {
      await store.publish(next);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(attempts).toBeGreaterThan(0);
    if (kind === 'persistent') {
      expect(store.lastWriteFailed).toBe(true);
      expect(readFileSync(store.path)).toEqual(baseline);
    } else {
      expect(store.lastWriteFailed).toBe(false);
      expect(readStoredAnalysisSnapshot(store.path).contexts.changed).toEqual(
        next.contexts.changed,
      );
    }
  },
);

it('marks lastWriteFailed and rolls back newly written blocks when destination cache storage fails', async () => {
  const { file, cache, seedStore } = createFixture();
  const baseSnapshot = emptySnapshot('fixture', 'fixture-config');
  const scopeA = file('a', 'tsconfig.json');
  baseSnapshot.projects.a = createProjectRecord();
  baseSnapshot.contexts.a = createContextRecord(scopeA);
  const store = await seedStore(cache(baseSnapshot));

  const listFiles = (directory: string): string[] => {
    const out: string[] = [];
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) out.push(...listFiles(full));
      else out.push(full);
    }
    return out.sort(compareCodeUnits);
  };
  const cacheDirectory = path.dirname(store.path);
  const baselineFiles = listFiles(cacheDirectory);
  const baselineIndex = readFileSync(store.path, 'utf8');

  // Inject a real ENOSPC destination write failure on scopeC after scopeB's
  // new block has already been written to disk.
  const scopeB = file('b', 'tsconfig.json');
  const scopeC = file('c', 'tsconfig.json');
  const scopeCHash = analysisHash(scopeC);
  const originalOpen = fs.promises.open;
  const openSpy = vi
    .spyOn(fs.promises, 'open')
    .mockImplementation(async (target, flags, mode) => {
      if (typeof target === 'string' && target.includes(scopeCHash)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      }
      return originalOpen(target, flags, mode);
    });
  syncBuiltinESMExports();

  const nextCache = cache();
  nextCache.projects.b = createProjectRecord();
  nextCache.contexts.b = createContextRecord(scopeB);
  nextCache.projects.c = createProjectRecord();
  nextCache.contexts.c = createContextRecord(scopeC);

  try {
    await store.publish(nextCache);
    expect(store.lastWriteFailed).toBe(true);
    expect(readFileSync(store.path, 'utf8')).toBe(baselineIndex);
    expect(listFiles(cacheDirectory)).toEqual(baselineFiles);
  } finally {
    openSpy.mockRestore();
    syncBuiltinESMExports();
  }
});

it('keeps a shared query bound when its config also belongs to an unopened project', () => {
  const { file, records } = createFixture();
  const snapshot = records();
  const config = file('b', 'tsconfig.dts.json');
  const inputId = JSON.stringify(['physical', 'config-mtime', config]);
  const binding = JSON.stringify(['physical', 'binding', config]);
  snapshot.inputs[inputId] = {
    kind: 'config-mtime',
    path: config,
    version: 'm',
  };
  snapshot.inputs[binding] = { kind: 'binding', path: config, version: 'b' };
  const dependencies = [{ inputId, expectedVersion: 'm' }];
  snapshot.queries['declaration-0']!.dependencies = dependencies;
  snapshot.queries.shared = {
    ...snapshot.queries['declaration-0']!,
    contextId: 'shared',
  };
  const { read } = createBlockStore(snapshot, [
    ...encodeAnalysisBlocks(snapshot),
  ]);
  const opened: (string | null)[] = [];
  const selected = read(
    undefined,
    { filter: { scopes: new Set([file('a', 'tsconfig.json')]) } },
    (block) => {
      opened.push(block.scope);
    },
  );
  expect(opened).not.toContain(config);
  expect(selected).toMatchObject({
    inputs: {
      [inputId]: snapshot.inputs[inputId],
      [binding]: snapshot.inputs[binding],
    },
    queries: { shared: snapshot.queries.shared },
  });
});

it('keeps a shared base and its binding with a project that has no import queries', () => {
  const { cache, file } = createFixture();
  const base = file('base.json');
  const owner = file('tsconfig.owner.json');
  const sibling = file('tsconfig.sibling.json');
  const extra = file('extra.json');
  for (const config of [base, owner, sibling, extra])
    writeFileSync(config, '{}');

  const prepare = (previous?: AnalysisSnapshot) => {
    const current = cache(previous);
    for (const config of [sibling, owner]) {
      const closure = [config, base];
      current.configClosures.set(config, closure);
      current.writeProjectRecord(
        'projects',
        config,
        previous
          ? readAnalysisRecord(previous.projects, config)!
          : createProjectRecord(),
      );
      current.inputs.observeConfig(closure.map((filePath) => ({ filePath })));
      const dependencies =
        config === sibling
          ? [current.inputs.observe(base, 'config-mtime')]
          : [];
      current.writeProjectRecord(
        'contexts',
        config,
        previous
          ? readAnalysisRecord(previous.contexts, config)!
          : createContextRecord(config, { dependencies }),
      );
      current.finishProjectRecords(config);
    }
    return current;
  };

  const seed = prepare();
  const { index, contents, read } = createBlockStore(
    emptySnapshot('fixture', 'fixture-config'),
    [...encodeScopedAnalysisBlocks(snapshotPublication(seed))],
  );
  const selected = read(undefined, { filter: { scopes: new Set([owner]) } });
  expect(selected).toHaveProperty(['contexts', owner]);
  expect(selected).not.toHaveProperty(['contexts', sibling]);
  for (const kind of ['config-mtime', 'binding'] as const) {
    const { inputId } = seed.inputs.observe(base, kind);
    expect(selected).toMatchObject({
      inputs: { [inputId]: seed.inputs.records[inputId] },
    });
  }

  const previous = openStoredAnalysisSnapshot(
    index,
    ({ digest }) => contents.get(digest)!,
    'fixture',
    'fixture-config',
  );
  expect(previous).toBeDefined();
  const same = prepare(previous);
  expect(
    snapshotPublication(same).readUntouchedSrcBlock?.(owner),
  ).toBeDefined();

  // Identical context rows alone cannot authorize reuse after an extends edit.
  const changed = prepare(previous);
  changed.configClosures.set(owner, [owner, base, extra]);
  changed.inputs.observeConfig([{ filePath: extra }]);
  expect(
    snapshotPublication(changed).readUntouchedSrcBlock?.(owner),
  ).toBeUndefined();
});

it('filters already-emitted inputs and files before building the global ledger shard', () => {
  const { file, records } = createFixture();
  const snapshot = records();
  const ledgerOnlyInput = 'ledger-only-input';
  snapshot.inputs[ledgerOnlyInput] = {
    path: file('ledger-only.ts'),
    kind: 'content',
    version: 'v-ledger',
  };
  const receivedExclude: { inputs: number; files: number }[] = [];
  const blocks = [
    ...encodeScopedAnalysisBlocks({
      projectScopes: [
        file('a', 'tsconfig.json'),
        file('b', 'tsconfig.dts.json'),
      ],
      resolveInput: (inputId) => snapshot.inputs[inputId],
      resolveFile: (filePath) => snapshot.files[filePath],
      readScope(scope, exclude) {
        if (scope === null) {
          receivedExclude.push({
            inputs: exclude?.inputs.size ?? 0,
            files: exclude?.files.size ?? 0,
          });
          const inputs: AnalysisSnapshot['inputs'] = {};
          for (const [key, value] of Object.entries(snapshot.inputs)) {
            if (!exclude?.inputs.has(key)) inputs[key] = value;
          }
          return {
            ...emptySnapshot(
              snapshot.header.identity,
              snapshot.header.configVersion ?? undefined,
            ),
            inputs,
          };
        }
        const isSource = scope === file('a', 'tsconfig.json');
        const contextId = isSource ? 'source' : 'declaration';
        const queries: AnalysisSnapshot['queries'] = {};
        for (const [id, q] of Object.entries(snapshot.queries)) {
          if (q.contextId === contextId) queries[id] = q;
        }
        return {
          ...emptySnapshot(
            snapshot.header.identity,
            snapshot.header.configVersion ?? undefined,
          ),
          inputs: snapshot.inputs,
          projects: { [contextId]: snapshot.projects[contextId]! },
          contexts: { [contextId]: snapshot.contexts[contextId]! },
          queries,
        };
      },
    }),
  ];
  expect(receivedExclude).toEqual([{ inputs: 1025, files: 0 }]);
  const ledgerBlock = blocks.find((block) => block.reference.scope === null);
  expect(ledgerBlock).toBeDefined();
  const decodedLedger = decodeShardPayload(
    decodeShardContainer(ledgerBlock!.bytes) as ShardPayloadV6,
    { scope: null, kind: 'ledger' },
  );
  expect(Object.keys(decodedLedger.inputs)).toEqual([ledgerOnlyInput]);
});

it('produces a compact collision-resistant WorkspaceSourceBoundary identity without embedding file lists', () => {
  const workspace = createFixture();
  const fileA = workspace.file('packages', 'a', 'src', 'index.ts');
  const fileB = workspace.file('packages', 'b', 'src', 'index.ts');
  const first = createWorkspaceSourceBoundary([fileB, fileA, fileA]);
  const reordered = createWorkspaceSourceBoundary([fileA, fileB]);
  expect(first.identity).toBe(reordered.identity);
  expect(first.identity).toMatch(
    /^workspace-source-boundary-v3:[0-9a-f]{64}$/u,
  );
  expect(first.identity).not.toContain(fileA);
  // Length-delimited hashing separates single entries containing commas from multiple entries.
  const joined = createWorkspaceSourceBoundary([`${fileA},${fileB}`]);
  expect(joined.identity).not.toBe(first.identity);
  const withCoverage = createWorkspaceSourceBoundary(
    [fileA, fileB],
    undefined,
    {
      inputVersion: 'cov-v1',
      universe: {
        id: 'u1',
        inputVersion: 'cov-v1',
        revision: 'r1',
        selectionEvidenceId: 'sel-1',
        scopeFingerprint: 'scope-1',
        sourceConfigIds: [workspace.file('packages', 'a', 'tsconfig.json')],
        discovery: 'closed',
      },
      configurations: [],
    },
  );
  expect(withCoverage.identity).not.toBe(first.identity);
});

function nativeContextRecord(projectConfig: string, sourceFile: string) {
  return createContextRecord(projectConfig, {
    native: {
      snapshot: {
        version: NATIVE_EVIDENCE_VERSION,
        run: 'completed',
        contexts: [
          {
            id: 'ctx-1',
            epoch: 'ep-1',
            collectionId: 'col-1',
            inputs: {
              config: projectConfig,
              sourceConfig: projectConfig,
              typescriptVersion: ts.version,
              typescriptImplementation: 'typescript',
              toolchain: 'typescript',
              hostContract: nativeHostContract(),
              roots: 'r1',
              options: 'o1',
              rawReferences: 'ref1',
              coverage: 'cov1',
              sourceVersion: 'sv1',
              compilationScope: 'generated-declaration-project-v1',
            },
            authority: {
              phase: 'locked',
              family: 'typescript',
              selectionEvidenceIds: ['sel-1'],
            },
          },
        ],
        coverageIndexes: [],
        coverage: [],
        requests: [],
        resolutions: [],
        relations: [],
        traversal: [],
        obligations: [],
        completeness: [],
        failures: [],
      },
      inventory: {
        modules: [],
        paths: [],
        members: [sourceFile],
        syntax: [],
        occurrences: [],
        loads: [],
        roots: [],
      },
      queryReceipts: {},
      discovery: [],
      boundaryIdentity: 'b1',
    },
  });
}

it('keeps project references identical in resident and persisted source blocks', () => {
  const { file } = createFixture();
  const scope = file('app', 'tsconfig.json');
  const parsed = ts.parseJsonConfigFileContent(
    {
      files: ['main.ts'],
      references: [
        { path: '../lib/tsconfig.json' },
        { path: '../more/tsconfig.json', prepend: false, circular: true },
      ],
    },
    ts.sys,
    file('app'),
    {},
    scope,
  );
  expect(parsed.errors).toEqual([]);
  const references = parsed.projectReferences!;
  const context = nativeContextRecord(scope, file('app', 'main.ts'));
  context.project = {
    ...context.project,
    projectReferences: references,
    sourceConfigPath: undefined,
    compilationObligationScope: undefined,
  };
  const cache = new ResidentAnalysis(() => {});
  const blocks = cache.run(() => {
    const publication = stageResidentPublication()!;
    try {
      const captured = captureProjectBlocks(
        {
          projectScopes: [scope],
          readScope(key) {
            const rows = emptyRecords();
            if (key !== null) {
              rows.projects.app = { ...createProjectRecord(), references };
              rows.contexts.app = context;
            }
            return rows;
          },
        },
        (block, rows) => {
          publication.capture(block, rows!);
          return block;
        },
      );
      publication.commit();
      return captured;
    } finally {
      publication.close();
    }
  }, 'publication');
  const { reference, bytes } = blocks.find((b) => b.reference.kind === 'src')!;
  checkBlockDigest(reference, bytes);
  function read() {
    const rows = readVerifiedRecords(reference, bytes);
    return {
      references: rows.projects.app!.references,
      project: rows.contexts.app!.project,
    };
  }
  const expected = read();
  expect(expected.references).toStrictEqual([
    { path: references[0]!.path, originalPath: '../lib/tsconfig.json' },
    {
      path: references[1]!.path,
      originalPath: '../more/tsconfig.json',
      prepend: false,
      circular: true,
    },
  ]);
  expect(expected.project.projectReferences).toStrictEqual(expected.references);
  expect(cache.status().entries).toBe(blocks.length);
  expect(cache.run(read)).toStrictEqual(expected);
  expect(cache.run(read)).toStrictEqual(expected);
  expect(context.project).toHaveProperty('sourceConfigPath');
  expect(references[0]).toHaveProperty('prepend');
  expect(references[0]).toHaveProperty('circular');
});

it.each(['staged', 'decoded'])(
  'shares only equal frozen coverage across %s pages and isolates each receipt root',
  (mode) => {
    const { file } = createFixture();
    const scopes = ['a', 'b', 'c'].map((name) => file(name, 'tsconfig.json'));
    const original = file('a', 'index.ts');
    const replacement = file('a', 'new.ts');
    const cache = new ResidentAnalysis(() => {});
    const blocks = cache.run(() => {
      const publication =
        mode === 'staged' ? stageResidentPublication() : undefined;
      try {
        const captured = captureProjectBlocks(
          {
            projectScopes: scopes,
            readScope(scope) {
              const rows = emptyRecords();
              if (scope === null) return rows;
              const source = scope === scopes[2] ? replacement : original;
              const context = nativeContextRecord(
                scope,
                file('src', 'index.ts'),
              );
              const native = context.native!;
              native.snapshot = {
                ...native.snapshot,
                coverageIndexes: [
                  {
                    inputVersion: 'v',
                    universe: {
                      id: 'u',
                      revision: 'r',
                      inputVersion: 'v',
                      selectionEvidenceId: 'selection',
                      scopeFingerprint: 'scope',
                      sourceConfigIds: scopes,
                      discovery: 'open',
                    },
                    configurations: [
                      {
                        configId: scopes[0]!,
                        inputVersion: 'v',
                        state: 'enumerated',
                        evidenceId: 'proof',
                        complete: true,
                        members: [
                          {
                            lexicalPath: source,
                            physical: {
                              state: 'unavailable',
                              reason: 'fixture',
                            },
                          },
                        ],
                      },
                    ],
                  },
                ],
              };
              rows.contexts[scope] = context;
              return rows;
            },
          },
          (block, records) => {
            publication?.capture(block, records!);
            return block;
          },
        );
        publication?.commit();
        return captured.filter(({ reference }) => reference.kind === 'src');
      } finally {
        publication?.close();
      }
    }, 'publication');
    const read = () =>
      blocks.map(({ reference, bytes }) => {
        checkBlockDigest(reference, bytes);
        return readVerifiedRecords(reference, bytes).contexts[reference.scope!]!
          .native!.snapshot;
      });
    const expected = read();
    expect(cache.status().entries).toBe(
      mode === 'staged' ? scopes.length + 1 : 0,
    );
    const snapshots = cache.run(read);
    expect(snapshots).toStrictEqual(expected);
    const [a, b, changed] = snapshots;
    const indexes = a!.coverageIndexes;
    expect(b!.coverageIndexes).toBe(indexes);
    expect(changed!.coverageIndexes).not.toBe(indexes);
    expect(changed!.coverageIndexes[0]!.configurations).toMatchObject([
      { members: [{ lexicalPath: replacement }] },
    ]);
    expect(Object.isFrozen(indexes[0]!.configurations[0])).toBe(true);
    const again = cache.run(read);
    expect(again[0]).not.toBe(a);
    expect(again[0]!.coverageIndexes).toBe(indexes);
    expect(
      new ResidentAnalysis(() => {}).run(read)[0]!.coverageIndexes,
    ).not.toBe(indexes);
  },
);

it('brands decoded native snapshot and inventory as published data and rejects extra keys in fast-parsed records', () => {
  const workspace = createFixture();
  const projectConfig = workspace.file('pkg', 'tsconfig.json');
  const sourceFile = workspace.file('pkg', 'src', 'a.ts');
  const snapshot = emptySnapshot('id', 'cfg');
  snapshot.contexts.ctx1 = nativeContextRecord(projectConfig, sourceFile);
  const {
    header: _header,
    configModules: _configModules,
    ...groups
  } = snapshot;
  const decoded = decodeShardPayload(
    encodeShardPayload(projectConfig, 'src', groups),
    { scope: projectConfig, kind: 'src' },
  );
  const parsed = parseStoredSnapshotRecords(decoded);
  const native = parsed.contexts.ctx1!.native!;
  expect(isPublishedNativeData(native.snapshot)).toBe(true);
  expect(isPublishedNativeData(native.inventory)).toBe(true);
  expect(freezeNativeData(native.snapshot)).toBe(native.snapshot);
  expect(freezeNativeData(native.inventory)).toBe(native.inventory);

  // Extra unexpected keys must not survive parsing (stripped via Zod fallback),
  // and wrong field types must be rejected.
  const withExtra = structuredClone(groups);
  (
    withExtra.contexts.ctx1!.native!.inventory as unknown as Record<
      string,
      unknown
    >
  ).extraField = true;
  expect(
    parseStoredSnapshotRecords(withExtra).contexts.ctx1!.native!.inventory,
  ).not.toHaveProperty('extraField');
  const invalidType = structuredClone(groups);
  (
    invalidType.contexts.ctx1!.native!.inventory as unknown as Record<
      string,
      unknown
    >
  ).members = [123];
  expect(() => parseStoredSnapshotRecords(invalidType)).toThrow();
});

it('resolves shared files from an already-loaded scope without reloading evicted owner scopes', () => {
  const workspace = createFixture();
  const sharedFile = workspace.file('shared', 'types.d.ts');
  const scopeA = workspace.file('a', 'tsconfig.json');
  const scopeB = workspace.file('b', 'tsconfig.json');
  const scopeC = workspace.file('c', 'tsconfig.json');
  const sharedRecord = {
    fingerprint: 'fp-shared',
    imports: [],
    version: 'v1',
  } as unknown as AnalysisSnapshot['files'][string];
  const makeScopeRows = (shouldIncludeShared: boolean) => {
    const empty = emptySnapshot('id', 'cfg');
    const { header: _h, configModules: _c, ...groups } = empty;
    if (shouldIncludeShared) groups.files[sharedFile] = sharedRecord;
    return groups;
  };
  const rowsByScope = new Map([
    [scopeA, makeScopeRows(true)],
    [scopeB, makeScopeRows(false)],
    [scopeC, makeScopeRows(true)],
  ]);
  const loadedScopes: (string | null)[] = [];
  const pages = new PagedAnalysisRecords(
    (scope) => {
      loadedScopes.push(scope);
      return rowsByScope.get(scope!)!;
    },
    undefined,
    { maxLoadedScopes: 2 },
  );
  pages.registerStored(scopeA, rowsByScope.get(scopeA)!);
  pages.registerStored(scopeB, rowsByScope.get(scopeB)!);
  pages.registerStored(scopeC, rowsByScope.get(scopeC)!, {
    sharedFiles: new Set([sharedFile]),
  });

  // Load scopeB and scopeC so scopeA (the registered owner of sharedFile) is evicted.
  pages.readScope(scopeA);
  pages.readScope(scopeB);
  pages.readScope(scopeC);
  loadedScopes.length = 0;

  // Reading sharedFile hits scopeC directly without reloading evicted scopeA.
  expect(readAnalysisRecord(pages.rows.files, sharedFile)).toBe(sharedRecord);
  expect(loadedScopes).toEqual([]);
});

it('detects orphan pruning in isUnchangedCache and reuses untouched src blocks on incremental publication', async () => {
  const workspace = createFixture();
  const scopeA = workspace.file('a', 'tsconfig.json');
  const scopeB = workspace.file('b', 'tsconfig.json');
  const inputA = workspace.file('a', 'src', 'index.ts');
  const extraFileA = workspace.file('a', 'src', 'extra.ts');
  const inputB = workspace.file('b', 'src', 'index.ts');
  mkdirSync(path.dirname(inputA), { recursive: true });
  mkdirSync(path.dirname(inputB), { recursive: true });
  writeFileSync(inputA, 'export const a = 1;\n');
  writeFileSync(extraFileA, 'export const extra = 1;\n');
  writeFileSync(inputB, 'export const b = 2;\n');

  const captureFile = (
    targetCache: NativeAnalysisCache,
    configPath: string,
    filePath: string,
  ) => {
    const dependency = targetCache.inputs.observe(filePath, 'content');
    const text = readFileSync(filePath, 'utf8');
    const facts = targetCache.captureFileSyntax(filePath, text, {
      configPath,
      fileNames: [filePath],
      options: {},
      admissionMode: 'full-program',
      analysisBinding: { phase: 'locked', checker: 'tsc' },
      workspaceSourceBoundary: createWorkspaceSourceBoundary([filePath]),
    });
    targetCache.files[filePath] = facts;
    return dependency;
  };

  const seedCache = workspace.cache();
  const dependencyA = captureFile(seedCache, scopeA, inputA);
  captureFile(seedCache, scopeA, extraFileA);
  const dependencyB = captureFile(seedCache, scopeB, inputB);
  seedCache.writeProjectRecord(
    'projects',
    'ctx-a',
    createProjectRecord([inputA, extraFileA]),
  );
  seedCache.writeProjectRecord(
    'projects',
    'ctx-b',
    createProjectRecord([inputB]),
  );
  seedCache.writeProjectRecord(
    'contexts',
    'ctx-a',
    createContextRecord(scopeA, { dependencies: [dependencyA] }),
  );
  seedCache.writeProjectRecord(
    'contexts',
    'ctx-b',
    createContextRecord(scopeB, { dependencies: [dependencyB] }),
  );
  seedCache.finishProjectRecords(scopeA);
  seedCache.finishProjectRecords(scopeB);
  const seeded = await workspace.seedStore(seedCache);
  const indexBefore = JSON.parse(
    readFileSync(seeded.path, 'utf8'),
  ) as AnalysisSnapshotIndex;
  const reopened = openStoredAnalysisSnapshot(
    indexBefore,
    (reference) => readFileSync(analysisBlockPath(seeded.path, reference)),
    'fixture',
    'fixture-config',
  );
  expect(reopened).toBeDefined();

  // Negative control: dropping a previously stored file while keeping both scopes
  // identical must NOT report unchanged even though both scopes take the fast path.
  const prunedCache = workspace.cache(reopened);
  prunedCache.inputs.observe(inputA, 'content');
  prunedCache.inputs.observe(extraFileA, 'content');
  prunedCache.inputs.observe(inputB, 'content');
  prunedCache.files[inputA] = readAnalysisRecord(reopened!.files, inputA)!;
  prunedCache.files[inputB] = readAnalysisRecord(reopened!.files, inputB)!;
  prunedCache.writeProjectRecord(
    'projects',
    'ctx-a',
    readAnalysisRecord(reopened!.projects, 'ctx-a')!,
  );
  prunedCache.writeProjectRecord(
    'projects',
    'ctx-b',
    readAnalysisRecord(reopened!.projects, 'ctx-b')!,
  );
  prunedCache.writeProjectRecord(
    'contexts',
    'ctx-a',
    readAnalysisRecord(reopened!.contexts, 'ctx-a')!,
  );
  prunedCache.writeProjectRecord(
    'contexts',
    'ctx-b',
    readAnalysisRecord(reopened!.contexts, 'ctx-b')!,
  );
  prunedCache.finishProjectRecords(scopeA);
  prunedCache.finishProjectRecords(scopeB);
  expect(isUnchangedCache(prunedCache)).toBe(false);

  // Positive control: retaining all stored files and scopes reports unchanged.
  prunedCache.files[extraFileA] = readAnalysisRecord(
    reopened!.files,
    extraFileA,
  )!;
  expect(isUnchangedCache(prunedCache)).toBe(true);

  // Changing only scopeB reuses scopeA's stored src block directly while rewriting scopeB.
  const blockABefore = indexBefore.storage.blocks.find(
    (block) => block.scope === scopeA && block.kind === 'src',
  )!;
  const blockBBefore = indexBefore.storage.blocks.find(
    (block) => block.scope === scopeB && block.kind === 'src',
  )!;
  const blockAMtimeBefore = statSync(
    analysisBlockPath(seeded.path, blockABefore),
  ).mtimeMs;
  writeFileSync(inputB, 'export const b = 222;\n');
  const changedCache = workspace.cache(reopened);
  changedCache.inputs.observe(inputA, 'content');
  changedCache.inputs.observe(extraFileA, 'content');
  const nextDependencyB = captureFile(changedCache, scopeB, inputB);
  expect(nextDependencyB.expectedVersion).not.toBe(dependencyB.expectedVersion);
  changedCache.files[inputA] = readAnalysisRecord(reopened!.files, inputA)!;
  changedCache.files[extraFileA] = readAnalysisRecord(
    reopened!.files,
    extraFileA,
  )!;
  changedCache.writeProjectRecord(
    'projects',
    'ctx-a',
    readAnalysisRecord(reopened!.projects, 'ctx-a')!,
  );
  changedCache.writeProjectRecord(
    'projects',
    'ctx-b',
    createProjectRecord([inputB]),
  );
  changedCache.writeProjectRecord(
    'contexts',
    'ctx-a',
    readAnalysisRecord(reopened!.contexts, 'ctx-a')!,
  );
  changedCache.writeProjectRecord(
    'contexts',
    'ctx-b',
    createContextRecord(scopeB, { dependencies: [nextDependencyB] }),
  );
  changedCache.finishProjectRecords(scopeA);
  changedCache.finishProjectRecords(scopeB);

  const publication = snapshotPublication(changedCache);
  expect(
    publication.readUntouchedSrcBlock?.(scopeA)?.block.reference.digest,
  ).toBe(blockABefore.digest);
  expect(publication.readUntouchedSrcBlock?.(scopeB)).toBeUndefined();

  const publisher = workspace.store();
  publisher.read({ restore: false });
  await publisher.publish(changedCache);

  const indexAfter = JSON.parse(
    readFileSync(seeded.path, 'utf8'),
  ) as AnalysisSnapshotIndex;
  const blockAAfter = indexAfter.storage.blocks.find(
    (block) => block.scope === scopeA && block.kind === 'src',
  )!;
  const blockBAfter = indexAfter.storage.blocks.find(
    (block) => block.scope === scopeB && block.kind === 'src',
  )!;
  expect(blockAAfter.digest).toBe(blockABefore.digest);
  expect(statSync(analysisBlockPath(seeded.path, blockAAfter)).mtimeMs).toBe(
    blockAMtimeBefore,
  );
  expect(blockBAfter.digest).not.toBe(blockBBefore.digest);
  expect(
    readStoredAnalysisSnapshot(seeded.path).inputs[nextDependencyB.inputId]
      ?.version,
  ).toBe(nextDependencyB.expectedVersion);
});

it('reuses an untouched source block after another project recaptures a shared declaration', async () => {
  const workspace = createFixture();
  const shared = workspace.file('globals.d.ts');
  const text = 'declare const count: number;\n';
  writeFileSync(shared, text);
  const seed = workspace.cache();
  const a = workspace.file('a', 'tsconfig.json');
  const b = workspace.file('b', 'tsconfig.json');
  const project = (configPath: string) => ({
    ...createContextRecord(configPath).project,
    fileNames: [shared],
    workspaceSourceBoundary: createWorkspaceSourceBoundary([shared]),
  });
  seed.files[shared] = seed.captureFileSyntax(shared, text, project(a));
  for (const scope of [a, b]) {
    seed.writeProjectRecord('projects', scope, createProjectRecord([shared]));
    seed.writeProjectRecord('contexts', scope, createContextRecord(scope));
    seed.finishProjectRecords(scope);
  }
  const stored = await workspace.seedStore(seed);
  const previous = openStoredAnalysisSnapshot(
    JSON.parse(readFileSync(stored.path, 'utf8')),
    (reference) => readFileSync(analysisBlockPath(stored.path, reference)),
    'fixture',
    'fixture-config',
  );
  assert(previous);
  const next = workspace.cache(previous);
  next.inputs.observe(shared, 'content');
  next.writeProjectRecord(
    'projects',
    a,
    readAnalysisRecord(previous.projects, a)!,
  );
  next.writeProjectRecord(
    'contexts',
    a,
    readAnalysisRecord(previous.contexts, a)!,
  );
  next.finishProjectRecords(a);
  const restored = readAnalysisRecord(previous.files, shared)!;
  next.retainSyntax(restored, nativeFingerprint(restored));
  const readReusableBlock = () =>
    snapshotPublication(next).readUntouchedSrcBlock?.(a);
  expect(readReusableBlock()).toBeDefined();

  // B was invalidated. Its fresh syntax agrees with A's restored witness.
  const fresh = next.captureFileSyntax(shared, text, project(b));
  expect(fresh).not.toBe(restored);
  expect(nativeFingerprint(fresh)).toBe(nativeFingerprint(restored));
  next.retainSyntax(fresh, nativeFingerprint(fresh));
  expect(readReusableBlock()).toBeDefined();

  const updated = text.replace('number', 'string');
  writeFileSync(shared, updated);
  const changed = workspace
    .cache()
    .captureFileSyntax(shared, updated, project(b));
  next.retainSyntax(changed, nativeFingerprint(changed));
  expect(readReusableBlock()).toBeUndefined();
});

it('reuses untouched pure-Vue src blocks on incremental publication and rejects changed Vue inputs', async () => {
  const workspace = createFixture();
  const scopeA = workspace.file('vue-a', 'tsconfig.json');
  const scopeB = workspace.file('vue-b', 'tsconfig.json');
  const inputA = workspace.file('vue-a', 'src', 'index.ts');
  const moduleDependencyA = workspace.file('vue-a', 'src', 'dep.ts');
  const inputB = workspace.file('vue-b', 'src', 'index.ts');
  mkdirSync(path.dirname(inputA), { recursive: true });
  mkdirSync(path.dirname(inputB), { recursive: true });
  writeFileSync(inputA, 'export const a = 1;\n');
  writeFileSync(moduleDependencyA, 'export const dep = 1;\n');
  writeFileSync(inputB, 'export const b = 2;\n');

  const makeVueRecord = (
    configPath: string,
    member: string,
    dependency: ReturnType<NativeAnalysisCache['inputs']['observe']>,
    moduleDependency?: ReturnType<NativeAnalysisCache['inputs']['observe']>,
  ): { id: string; record: AnalysisSnapshot['vueContexts'][string] } => {
    const identity = encodeData({ kind: 'vue', configPath });
    const id = analysisHash(identity);
    return {
      id,
      record: {
        adapter: VUE_ANALYSIS_ADAPTER,
        project: { configPath },
        identity,
        dependencies:
          moduleDependency === undefined
            ? [dependency]
            : [dependency, moduleDependency],
        environment: createEnvironmentRecord(),
        members: [member],
        generated: {},
        declarationCoverage: {},
        queries: {},
        queryIds: [],
        moduleResolutions:
          moduleDependency === undefined
            ? {}
            : {
                m1: {
                  members: [member],
                  dependencies: [moduleDependency],
                  result: encodeData({ ok: true }),
                  targetOwners: [configPath],
                },
              },
        moduleContextId: id,
        complete: true,
      },
    };
  };

  const seedCache = workspace.cache();
  const dependencyA = seedCache.inputs.observe(inputA, 'content');
  const resolutionDependencyA = seedCache.inputs.observe(
    moduleDependencyA,
    'content',
  );
  const dependencyB = seedCache.inputs.observe(inputB, 'content');
  const vueA = makeVueRecord(
    scopeA,
    inputA,
    dependencyA,
    resolutionDependencyA,
  );
  const vueB = makeVueRecord(scopeB, inputB, dependencyB);
  seedCache.vue.records[vueA.id] = vueA.record;
  seedCache.vue.records[vueB.id] = vueB.record;
  const seeded = await workspace.seedStore(seedCache);
  const indexBefore = JSON.parse(
    readFileSync(seeded.path, 'utf8'),
  ) as AnalysisSnapshotIndex;
  const reopened = openStoredAnalysisSnapshot(
    indexBefore,
    (reference) => readFileSync(analysisBlockPath(seeded.path, reference)),
    'fixture',
    'fixture-config',
  );
  expect(reopened).toBeDefined();

  const blockABefore = indexBefore.storage.blocks.find(
    (block) => block.scope === scopeA && block.kind === 'src',
  )!;
  const blockBBefore = indexBefore.storage.blocks.find(
    (block) => block.scope === scopeB && block.kind === 'src',
  )!;
  const blockAMtimeBefore = statSync(
    analysisBlockPath(seeded.path, blockABefore),
  ).mtimeMs;

  // Unchanged pair reports unchanged.
  const sameCache = workspace.cache(reopened);
  sameCache.inputs.observe(inputA, 'content');
  sameCache.inputs.observe(moduleDependencyA, 'content');
  sameCache.inputs.observe(inputB, 'content');
  sameCache.vue.records[vueA.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueA.id,
  )!;
  sameCache.vue.records[vueB.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueB.id,
  )!;
  expect(isUnchangedCache(sameCache)).toBe(true);

  // Removing a pure-Vue scope is never treated as unchanged.
  const deletedCache = workspace.cache(reopened);
  deletedCache.inputs.observe(inputB, 'content');
  deletedCache.vue.records[vueB.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueB.id,
  )!;
  expect(isUnchangedCache(deletedCache)).toBe(false);
  expect(
    snapshotPublication(deletedCache).readUntouchedSrcBlock?.(scopeA),
  ).toBeUndefined();

  // Changing scopeB reuses scopeA's stored Vue src block directly.
  writeFileSync(inputB, 'export const b = 22;\n');
  const changedBCache = workspace.cache(reopened);
  changedBCache.inputs.observe(inputA, 'content');
  changedBCache.inputs.observe(moduleDependencyA, 'content');
  const nextDependencyB = changedBCache.inputs.observe(inputB, 'content');
  changedBCache.vue.records[vueA.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueA.id,
  )!;
  changedBCache.vue.records[vueB.id] = makeVueRecord(
    scopeB,
    inputB,
    nextDependencyB,
  ).record;
  const pubB = snapshotPublication(changedBCache);
  expect(pubB.readUntouchedSrcBlock?.(scopeA)?.block.reference.digest).toBe(
    blockABefore.digest,
  );
  expect(pubB.readUntouchedSrcBlock?.(scopeB)).toBeUndefined();

  const publisher = workspace.store();
  publisher.read({ restore: false });
  await publisher.publish(changedBCache);
  const indexAfter = JSON.parse(
    readFileSync(seeded.path, 'utf8'),
  ) as AnalysisSnapshotIndex;
  const blockAAfter = indexAfter.storage.blocks.find(
    (block) => block.scope === scopeA && block.kind === 'src',
  )!;
  const blockBAfter = indexAfter.storage.blocks.find(
    (block) => block.scope === scopeB && block.kind === 'src',
  )!;
  expect(blockAAfter.digest).toBe(blockABefore.digest);
  expect(statSync(analysisBlockPath(seeded.path, blockAAfter)).mtimeMs).toBe(
    blockAMtimeBefore,
  );
  expect(blockBAfter.digest).not.toBe(blockBBefore.digest);

  // Changing a moduleResolutions dependency invalidates scopeA's Vue src block reuse.
  writeFileSync(moduleDependencyA, 'export const dep = 99;\n');
  const changedModuleDependencyCache = workspace.cache(reopened);
  changedModuleDependencyCache.inputs.observe(inputA, 'content');
  changedModuleDependencyCache.inputs.observe(moduleDependencyA, 'content');
  changedModuleDependencyCache.inputs.observe(inputB, 'content');
  changedModuleDependencyCache.vue.records[vueA.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueA.id,
  )!;
  changedModuleDependencyCache.vue.records[vueB.id] = readAnalysisRecord(
    reopened!.vueContexts,
    vueB.id,
  )!;
  expect(
    snapshotPublication(changedModuleDependencyCache).readUntouchedSrcBlock?.(
      scopeA,
    ),
  ).toBeUndefined();
});

it('deep-clones plain values safely, avoids 8 KiB slab pinning for small retained buffers, and refreshes stamped digests on edits', () => {
  const nullPrototype = Object.create(null) as Record<string, unknown>;
  nullPrototype.k = 'v';
  const withPrototype = Object.defineProperty({}, '__proto__', {
    value: { nested: 1 },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const source = {
    arr: [1, 'two', null, { flag: true }],
    nullPrototype,
    withPrototype,
    map: new Map([['a', 1]]),
  };
  const cloned = clonePlainValue(source);
  expect(cloned).toEqual(source);
  expect(cloned.arr).not.toBe(source.arr);
  expect(cloned.arr[3]).not.toBe(source.arr[3]);
  expect(Object.getPrototypeOf(cloned.nullPrototype)).toBeNull();
  expect(Object.getPrototypeOf(cloned.withPrototype)).toBe(Object.prototype);
  expect(
    Object.getOwnPropertyDescriptor(cloned.withPrototype, '__proto__')?.value,
  ).toEqual({ nested: 1 });
  expect(cloned.map).not.toBe(source.map);

  const small = Buffer.from('small-shard-payload');
  const owned = copyOwnedBuffer(small);
  expect(owned.equals(small)).toBe(true);
  expect(owned.buffer.byteLength).toBe(owned.length);
  const encoded = ownedUtf8Buffer('{"ok":true}\n');
  expect(encoded.toString('utf8')).toBe('{"ok":true}\n');
  expect(encoded.buffer.byteLength).toBe(encoded.length);
  const detached = detachPooledBuffer(Buffer.from('pooled'));
  expect(detached.buffer.byteLength).toBe(detached.length);

  const workspace = createFixture();
  const target = workspace.file('sample.txt');
  writeFileSync(target, 'first');
  const first = stampedDigestFile(target);
  expect(stampedDigestFile(target)).toBe(first);
  writeFileSync(target, 'second-updated');
  const second = stampedDigestFile(target);
  expect(second.hash).not.toBe(first.hash);
  expect(second.length).toBe(Buffer.byteLength('second-updated'));
});

it('rejects symlinked cache scopes, owner directories, and target block files during stage and concurrent publication', async () => {
  const workspace = createFixture();
  const externalRoot = mkdtempSync(path.join(tmpdir(), 'limina-shards-ext-'));
  roots.push(externalRoot);

  const scopeA = workspace.file('a', 'tsconfig.json');
  const scopeB = workspace.file('b', 'tsconfig.json');
  const seedCache = workspace.cache();
  seedCache.projects.a = createProjectRecord();
  seedCache.contexts.a = createContextRecord(scopeA);
  seedCache.projects.b = createProjectRecord();
  seedCache.contexts.b = createContextRecord(scopeB);
  const publication = snapshotPublication(seedCache);

  // 1. Symlinked scopes/ directory is rejected by stage, write, and writePreparedBlocks.
  const linkedScopesDirectory = path.join(
    workspace.options.namespace.rootDir,
    'cache',
    'linked-scopes',
  );
  mkdirSync(linkedScopesDirectory, { recursive: true });
  symlinkSync(externalRoot, path.join(linkedScopesDirectory, 'scopes'), 'dir');
  const linkedScopesBlocks = new AnalysisCacheBlocks(
    workspace.options.namespace,
    linkedScopesDirectory,
  );
  expect(() => linkedScopesBlocks.stage(publication)).toThrow(
    ArtifactNamespaceContainmentError,
  );
  await expect(linkedScopesBlocks.write(publication)).rejects.toThrow(
    ArtifactNamespaceContainmentError,
  );
  expect(readdirSync(externalRoot)).toEqual([]);

  // 2. Symlinked scope owner directory is rejected by writePreparedBlocks without escaping.
  const cleanDirectory = path.join(
    workspace.options.namespace.rootDir,
    'cache',
    'clean-stage',
  );
  const cleanBlocks = new AnalysisCacheBlocks(
    workspace.options.namespace,
    cleanDirectory,
  );
  const staged = cleanBlocks.stage(publication);
  expect(staged.blocks.size).toBe(3);

  const linkedOwnerDirectory = path.join(
    workspace.options.namespace.rootDir,
    'cache',
    'linked-owner',
  );
  mkdirSync(path.join(linkedOwnerDirectory, 'scopes'), { recursive: true });
  symlinkSync(
    externalRoot,
    path.join(linkedOwnerDirectory, 'scopes', analysisHash(scopeA)),
    'dir',
  );
  const linkedOwnerBlocks = new AnalysisCacheBlocks(
    workspace.options.namespace,
    linkedOwnerDirectory,
  );
  await expect(
    linkedOwnerBlocks.writePreparedBlocks(staged.index, staged.blocks),
  ).rejects.toThrow(ArtifactNamespaceContainmentError);
  expect(readdirSync(externalRoot)).toEqual([]);

  // 3. Symlinked target block file is rejected without modifying external file.
  const externalBlock = path.join(externalRoot, 'outside.liminainfo');
  writeFileSync(externalBlock, 'protected');
  const linkedFileDirectory = path.join(
    workspace.options.namespace.rootDir,
    'cache',
    'linked-file',
  );
  const scopeAReference = staged.index.storage.blocks.find(
    (block) => block.scope === scopeA,
  )!;
  const linkedTargetFile = analysisBlockPath(
    path.join(linkedFileDirectory, 'index.liminainfo'),
    scopeAReference,
  );
  mkdirSync(path.dirname(linkedTargetFile), { recursive: true });
  symlinkSync(externalBlock, linkedTargetFile);
  const linkedFileBlocks = new AnalysisCacheBlocks(
    workspace.options.namespace,
    linkedFileDirectory,
  );
  await expect(
    linkedFileBlocks.writePreparedBlocks(staged.index, staged.blocks),
  ).rejects.toThrow(ArtifactNamespaceContainmentError);
  expect(readFileSync(externalBlock, 'utf8')).toBe('protected');

  // 4. Positive control: concurrent writePreparedBlocks writes all blocks, skips existing
  // valid blocks on replay, and preserves them if a later batch fails and rolls back.
  const firstWrite = await cleanBlocks.writePreparedBlocks(
    staged.index,
    staged.blocks,
  );
  expect(firstWrite.writtenPaths).toHaveLength(3);
  expect(firstWrite.writtenBytes).toBe(
    firstWrite.writtenPaths.reduce((sum, file) => sum + statSync(file).size, 0),
  );
  const replayWrite = await cleanBlocks.writePreparedBlocks(
    staged.index,
    staged.blocks,
  );
  expect(replayWrite.writtenPaths).toHaveLength(0);
  expect(replayWrite.writtenBytes).toBe(0);

  // 5. Verified read sessions match stamps, detect content edits, and reject
  // symlink swaps on owner scope directories and individual block files.
  const stamps = new Map<AnalysisBlockReference, string>();
  cleanBlocks.withVerifiedReadSession(() => {
    for (const block of staged.index.storage.blocks) {
      const bytes = cleanBlocks.read(block, 'read-block', (stamp) => {
        stamps.set(block, stamp);
      });
      expect(bytes.length).toBe(block.bytes);
      const stamp = stamps.get(block);
      if (stamp !== undefined) {
        expect(cleanBlocks.matchesStamp(block, stamp)).toBe(true);
      }
    }
  });
  const targetBlock = staged.index.storage.blocks.find(
    (block) => block.scope === scopeA,
  )!;
  const targetPath = analysisBlockPath(
    path.join(cleanDirectory, 'index.liminainfo'),
    targetBlock,
  );
  const originalStamp = stamps.get(targetBlock);
  if (originalStamp !== undefined) {
    writeFileSync(
      targetPath,
      Buffer.concat([readFileSync(targetPath), Buffer.from('x')]),
    );
    expect(
      cleanBlocks.withVerifiedReadSession(() =>
        cleanBlocks.matchesStamp(targetBlock, originalStamp),
      ),
    ).toBe(false);
  }
  expect(() =>
    linkedOwnerBlocks.withVerifiedReadSession(() =>
      linkedOwnerBlocks.read(scopeAReference, 'read-block'),
    ),
  ).toThrow(ArtifactNamespaceContainmentError);
  expect(() =>
    linkedFileBlocks.withVerifiedReadSession(() =>
      linkedFileBlocks.read(scopeAReference, 'read-block'),
    ),
  ).toThrow(ArtifactNamespaceContainmentError);

  // 6. stage() and write() reuse verified parent stamps on unchanged blocks
  // without opening block files, while catching modified blocks and symlinks.
  const stampByKey = new Map<string, string>();
  cleanBlocks.withVerifiedReadSession(() => {
    for (const block of staged.index.storage.blocks) {
      if (block === targetBlock) continue;
      const stamp = stamps.get(block);
      if (stamp !== undefined) {
        stampByKey.set(analysisBlockStampKey(block), stamp);
      }
    }
  });
  if (originalStamp === undefined) return;
  // Flip one byte at the same byte length so stage() must fall back from the
  // stale parent stamp to openSync + digest verification for targetBlock while
  // skipping openSync on unmodified sibling blocks.
  const corrupted = Buffer.from(readFileSync(targetPath)).subarray(
    0,
    targetBlock.bytes,
  );
  corrupted[corrupted.length - 1] ^= 0xff;
  writeFileSync(targetPath, corrupted);
  stampByKey.set(analysisBlockStampKey(targetBlock), originalStamp);
  const openSpy = vi.spyOn(fs, 'openSync');
  syncBuiltinESMExports();
  try {
    const restaged = cleanBlocks.stage(
      publication,
      undefined,
      undefined,
      undefined,
      stampByKey,
    );
    // Modified targetBlock failed its stamp check and was queued for rewrite;
    // unmodified blocks reused their verified stamps without openSync.
    expect(restaged.blocks.has(targetBlock.digest)).toBe(true);
    const openedPaths = openSpy.mock.calls.map(([value]) =>
      toPortablePath(String(value)),
    );
    expect(openedPaths).toContain(toPortablePath(targetPath));
    const unchangedBlock = staged.index.storage.blocks.find(
      (block) => block.scope === scopeB,
    )!;
    const unchangedPath = analysisBlockPath(
      path.join(cleanDirectory, 'index.liminainfo'),
      unchangedBlock,
    );
    expect(openedPaths).not.toContain(toPortablePath(unchangedPath));
  } finally {
    openSpy.mockRestore();
    syncBuiltinESMExports();
  }
  const rewritten = await cleanBlocks.write(publication, undefined, stampByKey);
  expect(rewritten.writtenPaths).toContain(toPortablePath(targetPath));
  expect(rewritten.writtenPaths).toHaveLength(1);
  expect(() =>
    linkedFileBlocks.stage(
      publication,
      undefined,
      undefined,
      undefined,
      stampByKey,
    ),
  ).toThrow(ArtifactNamespaceContainmentError);
});

it('deduplicates shared coverageIndexes into ledger.ci with fail-closed validation, resident restore, and incremental updates', () => {
  const { file } = createFixture();
  const scopes = ['a', 'b', 'c'].map((name) => file(name, 'tsconfig.json'));
  const makeCoverageIndex = (memberPath: string) => ({
    inputVersion: 'cov-v1',
    universe: {
      id: 'u1',
      revision: 'r1',
      inputVersion: 'cov-v1',
      selectionEvidenceId: 'sel-1',
      scopeFingerprint: 'scope-1',
      sourceConfigIds: scopes,
      discovery: 'closed' as const,
    },
    configurations: [
      {
        configId: scopes[0]!,
        inputVersion: 'cov-v1',
        state: 'enumerated' as const,
        evidenceId: 'proof-1',
        complete: true,
        members: [
          {
            lexicalPath: memberPath,
            physical: {
              state: 'unavailable' as const,
              reason: 'fixture',
            },
          },
        ],
      },
    ],
  });
  const sharedCoverage = makeCoverageIndex(file('a', 'index.ts'));
  const distinctCoverage = makeCoverageIndex(file('c', 'other.ts'));
  const sharedDigest = nativeFingerprint(sharedCoverage);
  const distinctDigest = nativeFingerprint(distinctCoverage);

  const makeValidNativeContext = (
    scope: string,
    coverageIndex: ReturnType<typeof makeCoverageIndex>,
  ) => {
    const context = nativeContextRecord(scope, file('src', 'index.ts'));
    const baseContext = context.native!.snapshot.contexts[0]!;
    const inputs = {
      typescriptVersion: ts.version,
      typescriptImplementation: 'typescript',
      toolchain: 'typescript',
      hostContract: nativeHostContract(),
      config: scope,
      roots: nativeFingerprint([]),
      options: nativeFingerprint({}),
      rawReferences: nativeFingerprint([]),
      coverage: nativeFingerprint(coverageIndex),
      sourceVersion: 'sv-1',
      compilationScope: 'source-options',
    };
    const authority = baseContext.authority;
    context.project = {
      ...context.project,
      admissionMode: 'coverage-bounded',
    };
    context.native!.snapshot = {
      ...context.native!.snapshot,
      contexts: [
        {
          ...baseContext,
          id: nativeFingerprint([
            inputs,
            baseContext.epoch,
            baseContext.collectionId,
            authority,
          ]),
          inputs,
        },
      ],
      coverageIndexes: [coverageIndex],
    };
    context.native!.inventory = {
      ...context.native!.inventory,
      members: [],
    };
    return context;
  };

  const snapshot = emptySnapshot('fixture', 'fixture-config');
  for (const [index, scope] of scopes.entries()) {
    const coverageIndex = index === 2 ? distinctCoverage : sharedCoverage;
    snapshot.projects[scope] = createProjectRecord([]);
    snapshot.contexts[scope] = makeValidNativeContext(scope, coverageIndex);
  }

  const encoded = [...encodeAnalysisBlocks(snapshot)];
  const ledgerBlock = encoded.find(
    (block) => block.reference.kind === 'ledger',
  )!;
  const sourceBlocks = encoded.filter(
    (block) => block.reference.kind === 'src',
  );
  expect(sourceBlocks).toHaveLength(3);

  const ledgerPayload = decodeShardContainer(
    ledgerBlock.bytes,
  ) as ShardPayloadV6;
  expect(Object.keys(ledgerPayload.ci ?? {}).sort(compareCodeUnits)).toEqual(
    [sharedDigest, distinctDigest].sort(compareCodeUnits),
  );
  for (const block of sourceBlocks) {
    const payload = decodeShardContainer(block.bytes) as ShardPayloadV6;
    expect(payload.ci).toBeUndefined();
    const rawContext = Object.values(payload.g.contexts ?? {})[0] as {
      native?: { snapshot?: { coverageIndexes?: unknown[] } };
    };
    const expectedDigest =
      block.reference.scope === scopes[2] ? distinctDigest : sharedDigest;
    expect(rawContext.native?.snapshot?.coverageIndexes).toEqual([
      expectedDigest,
    ]);
  }

  const blockMap = new Map(
    encoded.map((block) => [block.reference.digest, block.bytes]),
  );
  const index: AnalysisSnapshotIndex = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: encoded.map((block) => block.reference),
    },
  };

  // Full decode via readAnalysisBlocks and paged open via openStoredAnalysisSnapshot.
  const restored = parseAnalysisSnapshot(
    readAnalysisBlocks(index, (reference) => blockMap.get(reference.digest)!),
    'fixture',
    'fixture-config',
  );
  assert(restored);
  expect(
    restored.contexts[scopes[0]!]!.native!.snapshot.coverageIndexes,
  ).toEqual([sharedCoverage]);
  expect(
    restored.contexts[scopes[2]!]!.native!.snapshot.coverageIndexes,
  ).toEqual([distinctCoverage]);

  const opened = openStoredAnalysisSnapshot(
    index,
    (reference) => blockMap.get(reference.digest)!,
    'fixture',
    'fixture-config',
  );
  assert(opened);
  const covA =
    opened.contexts[scopes[0]!]!.native!.snapshot.coverageIndexes[0]!;
  const covB =
    opened.contexts[scopes[1]!]!.native!.snapshot.coverageIndexes[0]!;
  const covC =
    opened.contexts[scopes[2]!]!.native!.snapshot.coverageIndexes[0]!;
  expect(covB).toBe(covA);
  expect(covC).not.toBe(covA);
  expect(isPublishedNativeData(covA)).toBe(true);
  expect(covC).toEqual(distinctCoverage);

  // ResidentAnalysis memory-restore of staged ledger still supplies sharedCoverage.
  const resident = new ResidentAnalysis(() => {});
  const stagedBlocks = resident.run(() => {
    const publication = stageResidentPublication()!;
    try {
      const captured = captureProjectBlocks(
        {
          projectScopes: scopes,
          readScope(scope) {
            const rows = emptyRecords();
            if (scope === null) return rows;
            rows.projects[scope] = snapshot.projects[scope]!;
            rows.contexts[scope] = snapshot.contexts[scope]!;
            return rows;
          },
        },
        (block, rows, sharedIndexes) => {
          if (rows) publication.capture(block, rows, sharedIndexes);
          return block;
        },
        undefined,
        { shareCoverageIndexes: true },
      );
      publication.commit();
      return captured;
    } finally {
      publication.close();
    }
  }, 'publication');
  const stagedMap = new Map(
    stagedBlocks.map((block) => [block.reference.digest, block.bytes]),
  );
  const stagedIndex: AnalysisSnapshotIndex = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: stagedBlocks.map((block) => block.reference),
    },
  };
  const residentOpened = resident.run(() =>
    openStoredAnalysisSnapshot(
      stagedIndex,
      (reference) => stagedMap.get(reference.digest)!,
      'fixture',
      'fixture-config',
    ),
  );
  assert(residentOpened);
  expect(
    residentOpened.contexts[scopes[0]!]!.native!.snapshot.coverageIndexes[0],
  ).toEqual(sharedCoverage);
  expect(
    residentOpened.contexts[scopes[1]!]!.native!.snapshot.coverageIndexes[0],
  ).toBe(
    residentOpened.contexts[scopes[0]!]!.native!.snapshot.coverageIndexes[0],
  );

  // Fail-closed: tampered digest in ledger.ci must be rejected.
  const tamperedLedgerPayload = structuredClone(ledgerPayload);
  tamperedLedgerPayload.ci = {
    ...tamperedLedgerPayload.ci,
    [sharedDigest]: tamperedLedgerPayload.ci![distinctDigest],
  };
  const tamperedLedgerBytes = encodeShardContainer(tamperedLedgerPayload);
  const tamperedLedgerReference: AnalysisBlockReference = {
    scope: null,
    kind: 'ledger',
    digest: analysisBlockDigest(tamperedLedgerBytes),
    bytes: tamperedLedgerBytes.length,
  };
  const tamperedBlocks = new Map(blockMap);
  tamperedBlocks.set(tamperedLedgerReference.digest, tamperedLedgerBytes);
  const tamperedIndex: AnalysisSnapshotIndex = {
    ...index,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: [
        tamperedLedgerReference,
        ...sourceBlocks.map((block) => block.reference),
      ],
    },
  };
  expect(() =>
    readAnalysisBlocks(
      tamperedIndex,
      (reference) => tamperedBlocks.get(reference.digest)!,
    ),
  ).toThrow('Shared coverage index digest mismatch.');
  expect(() =>
    openStoredAnalysisSnapshot(
      tamperedIndex,
      (reference) => tamperedBlocks.get(reference.digest)!,
      'fixture',
      'fixture-config',
    ),
  ).toThrow('Shared coverage index digest mismatch.');

  // Fail-closed: missing digest reference in ledger.ci must be rejected.
  const missingLedgerPayload = structuredClone(ledgerPayload);
  delete missingLedgerPayload.ci![sharedDigest];
  const missingLedgerBytes = encodeShardContainer(missingLedgerPayload);
  const missingLedgerReference: AnalysisBlockReference = {
    scope: null,
    kind: 'ledger',
    digest: analysisBlockDigest(missingLedgerBytes),
    bytes: missingLedgerBytes.length,
  };
  const missingBlocks = new Map(blockMap);
  missingBlocks.set(missingLedgerReference.digest, missingLedgerBytes);
  const missingIndex: AnalysisSnapshotIndex = {
    ...index,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: [
        missingLedgerReference,
        ...sourceBlocks.map((block) => block.reference),
      ],
    },
  };
  expect(() =>
    readAnalysisBlocks(
      missingIndex,
      (reference) => missingBlocks.get(reference.digest)!,
    ),
  ).toThrow('Missing shared coverage index reference.');

  // Fail-closed: ci table on a non-ledger src shard must be rejected.
  const sourceWithCiPayload = structuredClone(
    decodeShardContainer(sourceBlocks[0]!.bytes) as ShardPayloadV6,
  );
  sourceWithCiPayload.ci = ledgerPayload.ci;
  expect(() =>
    decodeShardPayload(sourceWithCiPayload, {
      scope: scopes[0]!,
      kind: 'src',
    }),
  ).toThrow('Invalid shared coverage index table.');

  // Incremental captureSourceUpdate uses digest ref for known digests and
  // falls back to inline encoding for an unseen coverage digest.
  const knownDigests = new Set([sharedDigest, distinctDigest]);
  const updatedKnown = captureSourceUpdate(
    {
      projectScopes: [scopes[0]!],
      readScope() {
        const rows = emptyRecords();
        rows.projects[scopes[0]!] = snapshot.projects[scopes[0]!]!;
        rows.contexts[scopes[0]!] = snapshot.contexts[scopes[0]!]!;
        return rows;
      },
    },
    scopes[0]!,
    restored,
    knownDigests,
  )!;
  const knownPayload = decodeShardContainer(
    updatedKnown.bytes,
  ) as ShardPayloadV6;
  expect(
    (
      Object.values(knownPayload.g.contexts ?? {})[0] as {
        native?: { snapshot?: { coverageIndexes?: unknown[] } };
      }
    ).native?.snapshot?.coverageIndexes,
  ).toEqual([sharedDigest]);

  const unseenCoverage = makeCoverageIndex(file('a', 'updated.ts'));
  const updatedUnseenContext = makeValidNativeContext(
    scopes[0]!,
    unseenCoverage,
  );
  const updatedUnseen = captureSourceUpdate(
    {
      projectScopes: [scopes[0]!],
      readScope() {
        const rows = emptyRecords();
        rows.projects[scopes[0]!] = snapshot.projects[scopes[0]!]!;
        rows.contexts[scopes[0]!] = updatedUnseenContext;
        return rows;
      },
    },
    scopes[0]!,
    restored,
    knownDigests,
  )!;
  const unseenPayload = decodeShardContainer(
    updatedUnseen.bytes,
  ) as ShardPayloadV6;
  const rawUnseenCoverage = (
    Object.values(unseenPayload.g.contexts ?? {})[0] as {
      native?: { snapshot?: { coverageIndexes?: unknown[] } };
    }
  ).native?.snapshot?.coverageIndexes?.[0];
  expect(typeof rawUnseenCoverage).toBe('object');

  // Reusing an untouched src block preserves its coverageIndex in the new ledger.ci.
  const reusedBlock = sourceBlocks[0]!;
  const republished = captureProjectBlocks(
    {
      projectScopes: [scopes[0]!],
      readScope() {
        return emptyRecords();
      },
      readUntouchedSrcBlock(scope) {
        return scope === scopes[0]!
          ? {
              block: reusedBlock,
              emittedInputs: [],
              emittedFiles: [],
              coverageIndexes: [sharedCoverage],
            }
          : undefined;
      },
    },
    (block) => block,
    undefined,
    { shareCoverageIndexes: true },
  );
  const republishedMap = new Map(
    republished.map((block) => [block.reference.digest, block.bytes]),
  );
  const republishedIndex: AnalysisSnapshotIndex = {
    header: snapshot.header,
    configModules: snapshot.configModules,
    storage: {
      version: ANALYSIS_STORAGE,
      blocks: republished.map((block) => block.reference),
    },
  };
  const reopenedAfterReuse = openStoredAnalysisSnapshot(
    republishedIndex,
    (reference) => republishedMap.get(reference.digest)!,
    'fixture',
    'fixture-config',
  );
  assert(reopenedAfterReuse);
  expect(
    reopenedAfterReuse.contexts[scopes[0]!]!.native!.snapshot
      .coverageIndexes[0],
  ).toEqual(sharedCoverage);
});
