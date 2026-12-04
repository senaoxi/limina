import { compareCodeUnits } from '#utils/collections';
import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { isPlainRecord } from '#utils/values';
import { workflowMode } from '#utils/workflow-mode';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AnalysisSnapshot } from './contracts';
import { packPublicationTable, unpackAnalysisRecord } from './record-payload';
import { type RecordTable, unpackRecordTable } from './record-table';
import {
  packSharedRecordTables,
  PublicationRecordPool,
} from './shared-record-table';
import {
  decodeAnalysisRecords,
  encodeAnalysisRecords,
} from './snapshot-receipts';

export type SnapshotRecordGroups = Omit<
  AnalysisSnapshot,
  'header' | 'configModules'
>;
type Records = SnapshotRecordGroups;
// One synchronous capture. Read each project before the shared input ledger.
export interface SnapshotScopes {
  readonly projectScopes: readonly string[];
  readScope(scope: string | null): Records;
}
type Group = keyof Records;
export const snapshotGroups = Object.keys(emptyRecords()) as Group[];
export const ANALYSIS_STORAGE = 5;
export interface AnalysisBlockReference {
  scope: string | null;
  kind: 'facts' | 'pool';
  digest: string;
  bytes: number;
}
interface EncodedBlock {
  reference: AnalysisBlockReference;
  text: string;
}
interface AnalysisBlockStorage {
  version: typeof ANALYSIS_STORAGE;
  blocks: AnalysisBlockReference[];
}
const reference: z.ZodType<AnalysisBlockReference> = z.strictObject({
  scope: z.string().nullable(),
  kind: z.enum(['facts', 'pool']),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().positive(),
});
const storage: z.ZodType<AnalysisBlockStorage> = z.strictObject({
  version: z.literal(ANALYSIS_STORAGE),
  blocks: z.array(reference).min(1),
});
export interface AnalysisSnapshotIndex {
  header: AnalysisSnapshot['header'];
  configModules: AnalysisSnapshot['configModules'];
  storage: AnalysisBlockStorage;
}

export function analysisBlockDigest(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export function emptyRecords(): Records {
  return {
    inputs: {},
    files: {},
    queries: {},
    runtimeQueries: {},
    importers: {},
    projects: {},
    contexts: {},
    vueContexts: {},
    sourceConfigs: {},
    moduleProjections: {},
  };
}
function contextScope(snapshot: AnalysisSnapshot, id: string): string | null {
  return snapshot.contexts[id]?.project.configPath ?? null;
}
function scopeReaders(
  snapshot: AnalysisSnapshot,
): Record<Group, (id: string) => string | null> {
  const shared = () => null;
  return {
    inputs: shared,
    files: shared,
    contexts: (id) => contextScope(snapshot, id),
    projects: (id) => contextScope(snapshot, id),
    vueContexts: (id) => snapshot.vueContexts[id]!.project.configPath,
    sourceConfigs: (id) => id,
    moduleProjections: (id) => snapshot.moduleProjections[id]!.sourceConfig,
    queries: (id) => contextScope(snapshot, snapshot.queries[id]!.contextId),
    runtimeQueries: (id) => snapshot.runtimeQueries[id]!.contextId,
    importers: (id) =>
      contextScope(snapshot, snapshot.importers[id]!.contextId),
  };
}
function blockRecords(
  blocks: Map<string | null, Records>,
  scope: string | null,
): Records {
  let records = blocks.get(scope);
  if (records === undefined) {
    records = emptyRecords();
    blocks.set(scope, records);
  }
  return records;
}
function partition(snapshot: AnalysisSnapshot): Map<string | null, Records> {
  const blocks = new Map<string | null, Records>([[null, emptyRecords()]]);
  const readers = scopeReaders(snapshot);
  for (const group of snapshotGroups) {
    const ids = Object.keys(snapshot[group]).sort(compareCodeUnits);
    for (const id of ids) {
      const target: Record<string, unknown> = blockRecords(
        blocks,
        readers[group](id),
      )[group];
      target[id] = snapshot[group][id];
    }
  }
  return blocks;
}

export function* encodeAnalysisBlocks(
  snapshot: AnalysisSnapshot,
): Generator<EncodedBlock> {
  const recordsByScope = partition(snapshot);
  yield* encodeScopedAnalysisBlocks({
    projectScopes: recordsByScope
      .keys()
      .filter((scope) => scope !== null)
      .toArray(),
    readScope(scope) {
      const records = recordsByScope.get(scope)!;
      recordsByScope.delete(scope);
      return records;
    },
  });
}

export function* encodeScopedAnalysisBlocks(
  source: SnapshotScopes,
): Generator<EncodedBlock> {
  const { projectScopes } = source;
  if (projectScopes.length <= 2) {
    // Reading the ledger last includes the receipts of every selected query.
    // Keep the established ledger-first ordering of the small v5 wire format.
    const projects = projectScopes.map((scope) => source.readScope(scope));
    const records = [source.readScope(null), ...projects];
    const { shared, tables } = packSharedRecordTables(
      records.values().map((group) => encodeAnalysisRecords(group)),
    );
    tables.reverse();
    yield encodeBlock('pool:context-facts-v1', 'pool', shared);
    for (const scope of [null, ...projectScopes])
      yield encodeBlock(scope, 'facts', tables.pop()!);
    return;
  }
  const reservation =
    workflowMode() === 'active' ? reserveEvidenceBytes('buffer', 0) : undefined;
  let size = 0;
  try {
    const captured = captureProjectBlocks(source, ({ reference, text }) => {
      size += reference.bytes;
      reservation?.resize(size);
      return { reference, bytes: Buffer.from(text) };
    });
    captured.reverse();
    while (captured.length > 0) {
      const { reference, bytes } = captured.pop()!;
      reservation?.resize(size + 2 * bytes.length);
      yield { reference, text: bytes.toString('utf8') };
      size -= bytes.length;
      reservation?.resize(size);
    }
  } finally {
    reservation?.release();
  }
}

export function captureProjectBlocks<T>(
  source: SnapshotScopes,
  capture: (block: EncodedBlock) => T,
): T[] {
  const { projectScopes } = source;
  const pool = new PublicationRecordPool();
  const captured: T[] = [];
  const read = (scope: string | null) =>
    encodeAnalysisRecords(source.readScope(scope));
  const byteLimit = 4 * 1024 * 1024;
  for (let offset = 0; offset < projectScopes.length; offset += 2) {
    const pair = projectScopes.slice(offset, offset + 2);
    const end = Math.min(offset + 2, projectScopes.length);
    // Reserve half the dictionary for common data first observed in later pairs.
    const budget = (byteLimit * (1 + end / projectScopes.length)) / 2;
    const tables = pool.pack(pair.values().map(read), budget);
    for (const scope of pair) {
      const block = encodeBlock(scope, 'facts', tables.shift()!);
      captured.push(capture(block));
    }
  }
  const [ledger] = pool.pack([null].values().map(read), 0);
  const shared = capture(encodeBlock(null, 'facts', ledger));
  const dictionary = capture(
    encodeBlock('pool:context-facts-v1', 'pool', pool.finish()),
  );
  return [dictionary, shared, ...captured];
}

function encodeBlock(
  scope: string | null,
  kind: AnalysisBlockReference['kind'],
  value: RecordTable,
): EncodedBlock {
  const text = `${JSON.stringify({
    scope,
    kind,
    payload: packPublicationTable(value),
  })}\n`;
  return {
    reference: {
      scope,
      kind,
      digest: analysisBlockDigest(text),
      bytes: Buffer.byteLength(text),
    },
    text,
  };
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('Invalid analysis block record.');
  return value;
}
function addRecord(
  target: Record<string, unknown>,
  id: string,
  value: unknown,
): void {
  if (Object.hasOwn(target, id)) throw new Error('Duplicate analysis record.');
  Object.defineProperty(target, id, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
function mergeRecords(target: Records, source: Record<string, unknown>): void {
  if (Object.keys(source).length !== snapshotGroups.length)
    throw new Error('Unexpected analysis record groups.');
  for (const group of snapshotGroups) {
    const entries = Object.entries(requireRecord(source[group]));
    for (const [id, value] of entries) addRecord(target[group], id, value);
  }
}
function readPayload(block: AnalysisBlockReference, bytes: Buffer): unknown {
  const matches = [
    bytes.length === block.bytes,
    analysisBlockDigest(bytes) === block.digest,
  ];
  if (!matches.every(Boolean))
    throw new Error('Analysis block content changed.');
  const parsed = requireRecord(JSON.parse(bytes.toString('utf8')));
  if (parsed.scope !== block.scope)
    throw new Error('Analysis block scope changed.');
  if (parsed.kind !== block.kind)
    throw new Error('Analysis block category changed.');
  return unpackAnalysisRecord(parsed.payload);
}
function readBlock(
  block: AnalysisBlockReference,
  bytes: Buffer,
  shared: readonly unknown[],
): Record<string, unknown> {
  const table = requireRecord(
    unpackRecordTable(readPayload(block, bytes), shared),
  );
  return decodeAnalysisRecords(table);
}
function addScope(scopes: Set<string | null>, scope: string | null): void {
  if (scopes.has(scope)) throw new Error('Duplicate analysis scope.');
  scopes.add(scope);
}
export interface AnalysisBlockReadFilter {
  readonly scopes?: ReadonlySet<string>;
}

export function readAnalysisBlocks(
  value: unknown,
  read: (reference: AnalysisBlockReference) => Buffer,
  options?: { readonly filter?: AnalysisBlockReadFilter },
): unknown {
  const source = analysisBlockReader(value, read, options);
  const records = emptyRecords();
  for (const block of source.facts) mergeRecords(records, source.read(block));
  return {
    header: source.root.header,
    configModules: source.root.configModules,
    ...records,
  };
}

export interface AnalysisBlockReader {
  readonly root: Record<string, unknown>;
  readonly facts: readonly AnalysisBlockReference[];
  read(reference: AnalysisBlockReference): Record<string, unknown>;
}

export function analysisBlockReader(
  value: unknown,
  read: (reference: AnalysisBlockReference) => Buffer,
  options?: { readonly filter?: AnalysisBlockReadFilter },
): AnalysisBlockReader {
  const root = requireRecord(value);
  const { blocks } = storage.parse(root.storage);
  const scopes = new Set<string | null>();
  for (const block of blocks) addScope(scopes, block.scope);
  const pools = blocks.filter((block) => block.kind === 'pool');
  if (pools.length !== 1)
    throw new Error('Missing or duplicate shared record pool.');
  const facts = blocks.filter((block) => block.kind === 'facts');
  if (facts.every((block) => block.scope !== null))
    throw new Error('Missing analysis input ledger.');
  const [pool] = pools;
  function readReserved<T>(
    block: AnalysisBlockReference,
    decode: (bytes: Buffer) => T,
  ): T {
    const reservation =
      workflowMode() === 'active'
        ? reserveEvidenceBytes('buffer', block.bytes * 4)
        : undefined;
    try {
      return decode(read(block));
    } finally {
      reservation?.release();
    }
  }
  const shared = readReserved(pool, (bytes) =>
    unpackRecordTable(readPayload(pool, bytes)),
  );
  if (!Array.isArray(shared)) throw new Error('Invalid shared record pool.');
  const allowedScopes = options?.filter?.scopes;
  return {
    root,
    facts: facts.filter(
      ({ scope }) =>
        allowedScopes === undefined ||
        scope === null ||
        allowedScopes.has(scope),
    ),
    read: (block) =>
      readReserved(block, (bytes) => readBlock(block, bytes, shared)),
  };
}
