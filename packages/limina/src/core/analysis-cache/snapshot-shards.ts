import { compareCodeUnits } from '#utils/collections';
import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { isPlainRecord } from '#utils/values';
import { workflowMode } from '#utils/workflow-mode';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { SourceConfigCoverageIndex } from '../../domain/analysis/native-coverage';
import type { FileDependencyFacts } from '../typescript-semantic/file-dependency-facts';
import { nativeFingerprint } from '../typescript-semantic/native-file-identity';
import type {
  AnalysisInput,
  AnalysisSnapshot,
  InputDependency,
} from './contracts';
import { parseImmutableFast } from './immutable-schema';
import { nativeCoverageIndexSchema } from './native-proof-schema';
import { requiresPriorBinding } from './physical-entry';
import { profileSnapshot } from './profile-decisions';
import {
  type AnalysisBlockKind,
  decodeShardPayload,
  type DecodeShardPayloadOptions,
  encodeShardPayload,
  type EncodeShardPayloadOptions,
  SHARD_PAYLOAD_GROUPS,
} from './shard-codec';
import {
  decodeShardContainer,
  encodeShardContainer,
  SHARD_STORAGE_VERSION,
} from './shard-container';
import type {
  SharedCoverageIndexReader,
  SharedCoverageIndexWriter,
} from './shard-native-codec';

export type SnapshotRecordGroups = Omit<
  AnalysisSnapshot,
  'header' | 'configModules'
>;
type Records = SnapshotRecordGroups;
export interface SnapshotLedgerExclude {
  readonly inputs: ReadonlySet<string>;
  readonly files: ReadonlySet<string>;
}
export interface ReusableSourceBlock {
  readonly block: EncodedBlock;
  readonly emittedInputs: Iterable<string>;
  readonly emittedFiles: Iterable<string>;
  readonly coverageIndexes?: readonly SourceConfigCoverageIndex[];
}
// One snapshot per capture. Read each project before the global ledger.
export interface SnapshotScopes {
  readonly projectScopes: readonly string[];
  configInputs?(scope: string): readonly string[];
  readScope(scope: string | null, exclude?: SnapshotLedgerExclude): Records;
  resolveInput?(id: string): AnalysisInput | undefined;
  resolveFile?(file: string): FileDependencyFacts | undefined;
  readUntouchedSrcBlock?(scope: string): ReusableSourceBlock | undefined;
  readProjScope?(scope: string): Records | undefined;
  checkUnchangedScope?(
    scope: string,
    previous: AnalysisSnapshot,
  ): Readonly<Record<Group, number>> | null | undefined;
}
type Group = keyof Records;
export const snapshotGroups = [...SHARD_PAYLOAD_GROUPS] as Group[];
export const ANALYSIS_STORAGE: typeof SHARD_STORAGE_VERSION =
  SHARD_STORAGE_VERSION;

export interface AnalysisBlockReference {
  scope: string | null;
  kind: AnalysisBlockKind;
  digest: string;
  bytes: number;
}
export interface EncodedBlock {
  reference: AnalysisBlockReference;
  bytes: Buffer;
}
interface AnalysisBlockStorage {
  version: typeof ANALYSIS_STORAGE;
  blocks: AnalysisBlockReference[];
}
const reference: z.ZodType<AnalysisBlockReference> = z
  .strictObject({
    scope: z.string().nullable(),
    kind: z.enum(['src', 'proj', 'ledger']),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().positive(),
  })
  .refine((entry) =>
    entry.kind === 'ledger' ? entry.scope === null : entry.scope !== null,
  );
const storage: z.ZodType<AnalysisBlockStorage> = z.strictObject({
  version: z.literal(ANALYSIS_STORAGE),
  blocks: z.array(reference).min(1),
});
export interface AnalysisSnapshotIndex {
  header: AnalysisSnapshot['header'];
  configModules: AnalysisSnapshot['configModules'];
  storage: AnalysisBlockStorage;
}

const SHARED_EVIDENCE_GROUPS = new Set<Group>(['inputs', 'files']);
const SRC_GROUPS = [
  'contexts',
  'projects',
  'importers',
  'queries',
  'vueContexts',
  'astroContexts',
  'sourceConfigs',
] as const;
const PROJ_GROUPS = [
  'moduleProjections',
  'declarationCandidates',
  'runtimeQueries',
] as const;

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
    astroContexts: {},
    sourceConfigs: {},
    moduleProjections: {},
    declarationCandidates: {},
  };
}

function hasAnyGroup(records: Records, groups: readonly Group[]): boolean {
  return groups.some((group) => Object.keys(records[group]).length > 0);
}

function addDependencies(
  target: Set<string>,
  dependencies: readonly InputDependency[] | undefined,
): void {
  if (!Array.isArray(dependencies)) return;
  for (const dependency of dependencies)
    if (typeof dependency?.inputId === 'string') target.add(dependency.inputId);
}

function collectSourceShardEvidence(
  rows: Records,
  configInputs: readonly string[] | undefined,
  resolveInput: (id: string) => AnalysisInput | undefined,
  resolveFile: ((file: string) => FileDependencyFacts | undefined) | undefined,
  emittedInputs: Set<string>,
  emittedFiles: Set<string>,
): void {
  const inputIds = new Set<string>();
  const members = new Set<string>();
  for (const context of Object.values(rows.contexts)) {
    if (!isPlainRecord(context)) continue;
    addDependencies(inputIds, context.dependencies);
    addDependencies(inputIds, context.environment?.dependencies);
    addDependencies(inputIds, context.sharedEnvironment?.dependencies);
    const nativeMembers = Array.isArray(context.native?.inventory?.members)
      ? context.native.inventory.members
      : [];
    for (const member of nativeMembers) members.add(member);
  }
  for (const importer of Object.values(rows.importers)) {
    if (!isPlainRecord(importer)) continue;
    addDependencies(inputIds, importer.dependencies);
  }
  for (const query of Object.values(rows.queries)) {
    if (!isPlainRecord(query)) continue;
    addDependencies(inputIds, query.dependencies);
  }
  for (const project of Object.values(rows.projects)) {
    if (!isPlainRecord(project)) continue;
    const projectMembers = project.members ?? [];
    for (const member of projectMembers) members.add(member);
  }
  for (const vue of Object.values(rows.vueContexts)) {
    if (!isPlainRecord(vue)) continue;
    addDependencies(inputIds, vue.dependencies);
    addDependencies(inputIds, vue.environment?.dependencies);
    const vueMembers = vue.members ?? [];
    for (const member of vueMembers) members.add(member);
    const moduleResolutions = Object.values(vue.moduleResolutions ?? {});
    for (const resolution of moduleResolutions)
      addDependencies(inputIds, resolution.dependencies);
  }
  // Source validates extends even when this project has no import queries.
  // populateShardEvidence keeps each configuration with its path binding.
  if (configInputs) for (const id of configInputs) inputIds.add(id);
  populateShardEvidence(
    rows,
    inputIds,
    members,
    resolveInput,
    resolveFile,
    emittedInputs,
    emittedFiles,
  );
}

function collectProjShardEvidence(
  rows: Records,
  resolveInput: (id: string) => AnalysisInput | undefined,
  emittedInputs: Set<string>,
): void {
  const inputIds = new Set<string>();
  for (const query of Object.values(rows.runtimeQueries)) {
    if (!isPlainRecord(query)) continue;
    addDependencies(inputIds, query.dependencies);
  }
  populateShardEvidence(
    rows,
    inputIds,
    new Set(),
    resolveInput,
    undefined,
    emittedInputs,
    new Set(),
  );
}

function populateShardEvidence(
  target: Records,
  inputIds: ReadonlySet<string>,
  members: ReadonlySet<string>,
  resolveInput: (id: string) => AnalysisInput | undefined,
  resolveFile: ((file: string) => FileDependencyFacts | undefined) | undefined,
  emittedInputs: Set<string>,
  emittedFiles: Set<string>,
): void {
  const paths = new Set<string>();
  for (const id of inputIds) {
    const input = resolveInput(id);
    if (input === undefined) continue;
    target.inputs[id] = input;
    emittedInputs.add(id);
    paths.add(input.path);
  }
  for (const member of members) {
    const file = resolveFile?.(member);
    if (file !== undefined) {
      target.files[member] = file;
      emittedFiles.add(member);
    }
    for (const kind of ['content', 'binding'] as const) {
      const id = JSON.stringify(['physical', kind, member]);
      const input = resolveInput(id);
      if (input === undefined) {
        continue;
      }

      target.inputs[id] = input;
      emittedInputs.add(id);
    }
  }
  for (const filePath of paths) {
    const bindingId = JSON.stringify(['physical', 'binding', filePath]);
    if (Object.hasOwn(target.inputs, bindingId)) continue;
    const binding = resolveInput(bindingId);
    if (binding === undefined) {
      continue;
    }

    target.inputs[bindingId] = binding;
    emittedInputs.add(bindingId);
  }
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
    astroContexts: (id) => snapshot.astroContexts[id]?.configPath ?? id,
    sourceConfigs: (id) => id,
    moduleProjections: (id) => snapshot.moduleProjections[id]!.sourceConfig,
    declarationCandidates: (id) =>
      snapshot.declarationCandidates[id]?.sourceConfig ?? id,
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
    const table = snapshot[group] ?? {};
    const ids = Object.keys(table).sort(compareCodeUnits);
    for (const id of ids) {
      const target: Record<string, unknown> = blockRecords(
        blocks,
        readers[group](id),
      )[group];
      target[id] = table[id];
    }
  }
  return blocks;
}

function createSharedCoverageIndexWriter(): {
  readonly writer: SharedCoverageIndexWriter;
  readonly indexes: Map<string, SourceConfigCoverageIndex>;
} {
  const indexes = new Map<string, SourceConfigCoverageIndex>();
  const digests = new WeakMap<SourceConfigCoverageIndex, string>();
  return {
    indexes,
    writer: {
      intern(index: SourceConfigCoverageIndex): string {
        let digest = digests.get(index);
        if (digest === undefined) {
          digest = nativeFingerprint(index);
          digests.set(index, digest);
        }
        if (!indexes.has(digest)) indexes.set(digest, index);
        return digest;
      },
    },
  };
}

function collectRecordCoverageIndexes(
  rows: Records,
  writer: SharedCoverageIndexWriter,
): void {
  for (const context of Object.values(rows.contexts)) {
    const list = context?.native?.snapshot?.coverageIndexes;
    if (!Array.isArray(list)) continue;
    for (const index of list) writer.intern(index);
  }
}

export function validateSharedCoverageIndexes(
  raw: ReadonlyMap<string, SourceConfigCoverageIndex>,
): ReadonlyMap<string, SourceConfigCoverageIndex> {
  const validated = new Map<string, SourceConfigCoverageIndex>();
  for (const [digest, rawIndex] of raw) {
    let parsed = parseImmutableFast(nativeCoverageIndexSchema, rawIndex);
    if (parsed === undefined) {
      const checked = nativeCoverageIndexSchema.safeParse(rawIndex);
      if (!checked.success) throw new Error('Invalid shared coverage index.');
      parsed = checked.data;
    }
    if (nativeFingerprint(parsed) !== digest)
      throw new Error('Shared coverage index digest mismatch.');
    validated.set(digest, parsed);
  }
  return validated;
}

export function createSharedCoverageIndexReader(
  indexes: () => ReadonlyMap<string, SourceConfigCoverageIndex> | undefined,
): SharedCoverageIndexReader {
  return {
    resolve(digest: string): SourceConfigCoverageIndex {
      const resolved = indexes()?.get(digest);
      if (resolved === undefined)
        throw new Error('Missing shared coverage index reference.');
      return resolved;
    },
  };
}

function encodeShard(
  scope: string | null,
  kind: AnalysisBlockKind,
  records: Records,
  options?: EncodeShardPayloadOptions,
): EncodedBlock {
  const payload = encodeShardPayload(
    scope,
    kind,
    records as unknown as Record<string, Record<string, unknown>>,
    options,
  );
  const bytes = encodeShardContainer(payload);
  return {
    reference: {
      scope,
      kind,
      digest: analysisBlockDigest(bytes),
      bytes: bytes.length,
    },
    bytes,
  };
}

function splitProjectShard(
  snapshot: SnapshotScopes,
  scope: string,
  rows: Records,
  emittedInputs: Set<string>,
  emittedFiles: Set<string>,
): { src?: Records; proj?: Records } {
  const { resolveInput, resolveFile } = snapshot;
  let source: Records | undefined;
  let proj: Records | undefined;
  const hasSource =
    hasAnyGroup(rows, SRC_GROUPS) ||
    Object.keys(rows.inputs).length > 0 ||
    Object.keys(rows.files).length > 0;
  if (hasSource) {
    source = emptyRecords();
    for (const group of SRC_GROUPS) source[group] = rows[group] as never;
    source.inputs = { ...rows.inputs };
    source.files = { ...rows.files };
    if (resolveInput !== undefined)
      collectSourceShardEvidence(
        source,
        snapshot.configInputs?.(scope),
        resolveInput,
        resolveFile,
        emittedInputs,
        emittedFiles,
      );
  }
  if (hasAnyGroup(rows, PROJ_GROUPS)) {
    proj = emptyRecords();
    for (const group of PROJ_GROUPS) proj[group] = rows[group] as never;
    if (resolveInput !== undefined)
      collectProjShardEvidence(proj, resolveInput, emittedInputs);
  }
  return { src: source, proj };
}

function filterLedgerRecords(
  ledger: Records,
  emittedInputs: ReadonlySet<string>,
  emittedFiles: ReadonlySet<string>,
): Records {
  if (emittedInputs.size === 0 && emittedFiles.size === 0) return ledger;
  const ledgerNeededInputs = new Set<string>();
  const ledgerNeededFiles = new Set<string>();
  for (const query of Object.values(ledger.queries))
    if (isPlainRecord(query))
      addDependencies(ledgerNeededInputs, query.dependencies);
  for (const query of Object.values(ledger.runtimeQueries))
    if (isPlainRecord(query))
      addDependencies(ledgerNeededInputs, query.dependencies);
  for (const importer of Object.values(ledger.importers))
    if (isPlainRecord(importer))
      addDependencies(ledgerNeededInputs, importer.dependencies);
  for (const context of Object.values(ledger.contexts)) {
    if (!isPlainRecord(context)) continue;
    addDependencies(ledgerNeededInputs, context.dependencies);
    addDependencies(ledgerNeededInputs, context.environment?.dependencies);
    addDependencies(
      ledgerNeededInputs,
      context.sharedEnvironment?.dependencies,
    );
    const nativeMembers = Array.isArray(context.native?.inventory?.members)
      ? context.native.inventory.members
      : [];
    for (const member of nativeMembers) ledgerNeededFiles.add(member);
  }
  for (const vue of Object.values(ledger.vueContexts)) {
    if (!isPlainRecord(vue)) continue;
    addDependencies(ledgerNeededInputs, vue.dependencies);
    addDependencies(ledgerNeededInputs, vue.environment?.dependencies);
  }
  const filtered: Records = {
    ...ledger,
    inputs: {},
    files: {},
  };
  for (const id in ledger.inputs) {
    if (
      Object.hasOwn(ledger.inputs, id) &&
      (ledgerNeededInputs.has(id) || !emittedInputs.has(id))
    )
      filtered.inputs[id] = ledger.inputs[id]!;
  }
  for (const file in ledger.files) {
    if (
      Object.hasOwn(ledger.files, file) &&
      (ledgerNeededFiles.has(file) || !emittedFiles.has(file))
    )
      filtered.files[file] = ledger.files[file]!;
  }
  return filtered;
}

export interface CaptureProjectBlocksOptions {
  readonly shareCoverageIndexes?: boolean;
}

/**
 * Encodes each project scope into `src` and optional `proj` shards, streaming
 * one project at a time before emitting the lightweight global `ledger` shard.
 * When `shareCoverageIndexes` is enabled, workspace-wide `coverageIndexes` are
 * deduplicated once into `ledger.ci` and referenced by SHA-256 digest from
 * `src` shards. Returns captured items in `[ledger, ...projects]` order.
 */
export function captureProjectBlocks<T>(
  source: SnapshotScopes,
  capture: (
    block: EncodedBlock,
    rows?: SnapshotRecordGroups,
    sharedCoverageIndexes?: ReadonlyMap<string, SourceConfigCoverageIndex>,
  ) => T,
  remembered?: readonly EncodedBlock[],
  options?: CaptureProjectBlocksOptions,
): T[] {
  const scopes = captureProjectScopes(source, capture, remembered, options);
  let step = scopes.next();
  while (!step.done) step = scopes.next();
  return step.value;
}

// Each scope consumes its rows synchronously. A resident reader can yield
// between complete scopes without exposing a partial index.
export function* captureProjectScopes<T>(
  source: SnapshotScopes,
  capture: (
    block: EncodedBlock,
    rows?: SnapshotRecordGroups,
    sharedCoverageIndexes?: ReadonlyMap<string, SourceConfigCoverageIndex>,
  ) => T,
  remembered?: readonly EncodedBlock[],
  options?: CaptureProjectBlocksOptions,
): Generator<string, T[]> {
  const emittedInputs = new Set<string>();
  const emittedFiles = new Set<string>();
  const capturedProjects: T[] = [];
  const sharedCoverage = options?.shareCoverageIndexes
    ? createSharedCoverageIndexWriter()
    : undefined;
  function captureRows(
    scope: string | null,
    kind: AnalysisBlockKind,
    rows: Records,
  ) {
    const saved =
      remembered?.[scope === null ? 0 : capturedProjects.length + 1];
    let block: EncodedBlock;
    if (saved?.reference.scope === scope && saved.reference.kind === kind) {
      if (kind === 'src' && sharedCoverage !== undefined)
        collectRecordCoverageIndexes(rows, sharedCoverage.writer);
      block = saved;
    } else {
      block = encodeShard(
        scope,
        kind,
        rows,
        sharedCoverage === undefined
          ? undefined
          : kind === 'ledger'
            ? { sharedCoverageIndexes: sharedCoverage.indexes }
            : kind === 'src'
              ? { coverageWriter: sharedCoverage.writer }
              : undefined,
      );
    }
    return capture(
      block,
      rows,
      sharedCoverage !== undefined && sharedCoverage.indexes.size > 0
        ? sharedCoverage.indexes
        : undefined,
    );
  }
  for (const scope of source.projectScopes) {
    const reused = source.readUntouchedSrcBlock?.(scope);
    if (reused !== undefined) {
      for (const id of reused.emittedInputs) emittedInputs.add(id);
      for (const file of reused.emittedFiles) emittedFiles.add(file);
      if (
        sharedCoverage !== undefined &&
        reused.coverageIndexes !== undefined
      ) {
        for (const index of reused.coverageIndexes)
          sharedCoverage.writer.intern(index);
      }
      capturedProjects.push(capture(reused.block));
      const projRows = source.readProjScope?.(scope);
      if (projRows !== undefined && hasAnyGroup(projRows, PROJ_GROUPS)) {
        const proj = emptyRecords();
        for (const group of PROJ_GROUPS) proj[group] = projRows[group] as never;
        if (source.resolveInput !== undefined)
          collectProjShardEvidence(proj, source.resolveInput, emittedInputs);
        capturedProjects.push(captureRows(scope, 'proj', proj));
      }
      yield scope;
      continue;
    }
    const rows = source.readScope(scope);
    const { src, proj } = splitProjectShard(
      source,
      scope,
      rows,
      emittedInputs,
      emittedFiles,
    );
    if (src !== undefined)
      capturedProjects.push(captureRows(scope, 'src', src));
    if (proj !== undefined)
      capturedProjects.push(captureRows(scope, 'proj', proj));
    yield scope;
  }
  const ledger = filterLedgerRecords(
    source.readScope(null, { inputs: emittedInputs, files: emittedFiles }),
    emittedInputs,
    emittedFiles,
  );
  // A filtered reader can see a global query without the project that
  // emitted its binding. Keep both halves of every bound read together.
  if (source.resolveInput)
    for (const { kind, path } of Object.values(ledger.inputs)) {
      if (!requiresPriorBinding(kind)) continue;
      const id = JSON.stringify(['physical', 'binding', path]);
      const binding = source.resolveInput(id);
      if (binding) ledger.inputs[id] = binding;
    }
  const capturedLedger = captureRows(null, 'ledger', ledger);
  return [capturedLedger, ...capturedProjects];
}

// Re-encode only recertified Native scopes. Neither a compiler receipt
// nor references to the temporary pager can cross a Source checkpoint.
export function captureSourceUpdate(
  source: SnapshotScopes,
  scope: string,
  previous: AnalysisSnapshot,
  sharedCoverageDigests?: ReadonlySet<string>,
): EncodedBlock | undefined {
  const rows = source.readScope(scope);
  // A content edit does not reparse the configuration. Preserve the
  // validated projection for a later reader that needs project discovery.
  const config = previous.sourceConfigs[scope];
  if (config) rows.sourceConfigs = { [scope]: config };
  const { src } = splitProjectShard(source, scope, rows, new Set(), new Set());
  if (src === undefined) return undefined;
  let coverageWriter: SharedCoverageIndexWriter | undefined;
  if (sharedCoverageDigests !== undefined && sharedCoverageDigests.size > 0) {
    const candidate = createSharedCoverageIndexWriter();
    collectRecordCoverageIndexes(src, candidate.writer);
    if (
      candidate.indexes.size > 0 &&
      candidate.indexes
        .keys()
        .every((digest) => sharedCoverageDigests.has(digest))
    ) {
      coverageWriter = candidate.writer;
    }
  }
  return encodeShard(
    scope,
    'src',
    src,
    coverageWriter === undefined ? undefined : { coverageWriter },
  );
}

export function* encodeAnalysisBlocks(
  snapshot: AnalysisSnapshot,
): Generator<EncodedBlock> {
  const recordsByScope = partition(snapshot);
  const projectScopes = recordsByScope
    .keys()
    .filter((scope) => scope !== null)
    .toArray();
  yield* encodeScopedAnalysisBlocks({
    projectScopes,
    resolveInput: (id) => snapshot.inputs[id],
    resolveFile: (file) => snapshot.files[file],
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
  const reservation =
    workflowMode() === 'active' ? reserveEvidenceBytes('buffer', 0) : undefined;
  let size = 0;
  try {
    const captured = captureProjectBlocks(
      source,
      (block) => {
        size += block.bytes.length;
        reservation?.resize(size);
        return block;
      },
      undefined,
      { shareCoverageIndexes: true },
    );
    for (const block of captured) {
      yield block;
      size -= block.bytes.length;
      reservation?.resize(size);
    }
  } finally {
    reservation?.release();
  }
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('Invalid analysis block record.');
  return value;
}

function addRecord(
  group: Group,
  target: Record<string, unknown>,
  id: string,
  value: unknown,
): void {
  if (Object.hasOwn(target, id)) {
    if (SHARED_EVIDENCE_GROUPS.has(group)) {
      if (!isDeepStrictEqual(target[id], value))
        throw new Error('Conflicting analysis record.');
      return;
    }
    throw new Error('Duplicate analysis record.');
  }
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
    for (const [id, value] of entries)
      addRecord(group, target[group], id, value);
  }
}

export function checkBlockDigest(
  block: AnalysisBlockReference,
  bytes: Buffer,
): void {
  const matches = [
    bytes.length === block.bytes,
    profileSnapshot('snapshot.verify-digest', () =>
      analysisBlockDigest(bytes),
    ) === block.digest,
  ];
  if (!matches.every(Boolean))
    throw new Error('Analysis block content changed.');
}
export function decodeCheckedBlock(
  block: AnalysisBlockReference,
  bytes: Buffer,
  options?: DecodeShardPayloadOptions,
): Record<string, unknown> {
  const raw = decodeShardContainer(bytes);
  return decodeShardPayload(
    raw,
    { scope: block.scope, kind: block.kind },
    options,
  );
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
  const state: {
    sharedCoverage?: ReadonlyMap<string, SourceConfigCoverageIndex>;
  } = {};
  const coverageReader = createSharedCoverageIndexReader(
    () => state.sharedCoverage,
  );
  const ledger = source.facts.find((block) => block.kind === 'ledger');
  if (ledger !== undefined) {
    const ledgerRecords = source.withVerifiedBlock(ledger, (bytes) =>
      decodeCheckedBlock(ledger, bytes, {
        onSharedCoverageIndexes: (raw) => {
          state.sharedCoverage = validateSharedCoverageIndexes(raw);
        },
      }),
    );
    mergeRecords(records, ledgerRecords);
  }
  for (const block of source.facts) {
    if (block === ledger) continue;
    const blockRecords = source.withVerifiedBlock(block, (bytes) =>
      decodeCheckedBlock(block, bytes, { coverageReader }),
    );
    mergeRecords(records, blockRecords);
  }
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
  withVerifiedBlock<T>(
    reference: AnalysisBlockReference,
    decode: (bytes: Buffer) => T,
  ): T;
}

export function analysisBlockKey(block: AnalysisBlockReference): string | null {
  return block.kind === 'ledger' ? null : `${block.kind}:${block.scope}`;
}

export function analysisBlockReader(
  value: unknown,
  read: (reference: AnalysisBlockReference) => Buffer,
  options?: { readonly filter?: AnalysisBlockReadFilter },
): AnalysisBlockReader {
  const root = requireRecord(value);
  const { blocks } = storage.parse(root.storage);
  const keys = new Set<string | null>();
  let ledgerCount = 0;
  for (const block of blocks) {
    const key = analysisBlockKey(block);
    if (keys.has(key)) throw new Error('Duplicate analysis scope.');
    keys.add(key);
    if (block.kind === 'ledger') ledgerCount += 1;
  }
  if (ledgerCount !== 1) throw new Error('Missing analysis input ledger.');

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

  function withVerifiedBlock<T>(
    block: AnalysisBlockReference,
    decode: (bytes: Buffer) => T,
  ): T {
    return readReserved(block, (bytes) => {
      checkBlockDigest(block, bytes);
      return decode(bytes);
    });
  }
  const allowedScopes = options?.filter?.scopes;
  return {
    root,
    facts: blocks.filter(
      ({ scope }) =>
        allowedScopes === undefined ||
        scope === null ||
        allowedScopes.has(scope),
    ),
    read(block) {
      return withVerifiedBlock(block, (bytes) =>
        decodeCheckedBlock(block, bytes),
      );
    },
    withVerifiedBlock,
  };
}
