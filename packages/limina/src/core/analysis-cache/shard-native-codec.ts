import { isPlainRecord } from '#utils/values';
import { isDeepStrictEqual } from 'node:util';
import type {
  NativeEvidenceContext,
  NativeEvidenceOrigin,
} from '../../domain/analysis/native-context';
import type {
  NativeCoverage,
  NativeFileIdentity,
  SourceConfigCoverageIndex,
} from '../../domain/analysis/native-coverage';
import type {
  NativeEvidenceSnapshot,
  NativeRequest,
  NativeResolution,
} from '../../domain/analysis/native-evidence';
import type { NativeCompilationObligation } from '../../domain/analysis/native-obligation';
import type {
  DiscoveryRecord,
  ImporterRecord,
  NativeContextRecord,
} from './contracts';
import { ownDecodedRecord } from './record-table';

export type CompactFileIdentity =
  | [
      lexicalPathId: number,
      state: 1,
      canonicalId: string,
      evidenceId: string,
      inputVersion: string,
    ]
  | [lexicalPathId: number, state: 0, reason: string];

export interface CompactNativeTables {
  files: CompactFileIdentity[];
  options: Record<string, unknown>[];
}

export interface ShardCodecContext {
  internPath(absPath: string): number;
  internString(value: string): number;
  encodeDependencies(value: unknown): unknown;
  encodeQueryIds(value: unknown): unknown;
  canonicalize(value: unknown): unknown;
}

export interface ShardDecodeContext {
  resolvePath(id: unknown): string;
  resolveString(id: unknown): string;
  decodeDependencies(value: unknown): unknown;
  decodeQueryIds(value: unknown): unknown;
}

export interface SharedCoverageIndexWriter {
  intern(index: SourceConfigCoverageIndex): string;
}

export interface SharedCoverageIndexReader {
  resolve(digest: string): SourceConfigCoverageIndex;
}

export interface NativeContextReference {
  readonly requests: readonly NativeRequest[];
  readonly resolutionById: ReadonlyMap<string, NativeResolution>;
  readonly coverageByLexical: ReadonlyMap<string, NativeCoverage>;
  readonly obligationByRequestId: ReadonlyMap<
    string,
    NativeCompilationObligation
  >;
}

export interface EncodedNativeContextReference extends NativeContextReference {
  readonly requestIndexById: ReadonlyMap<string, number>;
}

export class NativeTableWriter {
  readonly #ctx: ShardCodecContext;
  readonly #fileIds = new Map<string, number>();
  readonly #fileRefs = new WeakMap<object, number>();
  readonly #optionIds = new Map<string, number>();
  readonly #optionRefs = new WeakMap<object, number>();
  readonly files: CompactFileIdentity[] = [];
  readonly options: Record<string, unknown>[] = [];

  constructor(context: ShardCodecContext) {
    this.#ctx = context;
  }

  get hasEntries(): boolean {
    return this.files.length > 0 || this.options.length > 0;
  }

  exportTables(): CompactNativeTables | undefined {
    return this.hasEntries
      ? { files: this.files, options: this.options }
      : undefined;
  }

  internFileIdentity(value: unknown): number | unknown {
    if (!isPlainRecord(value) || typeof value.lexicalPath !== 'string')
      return value;
    const cached = this.#fileRefs.get(value);
    if (cached !== undefined) return cached;
    const physical = value.physical;
    if (!isPlainRecord(physical)) return value;
    const lexicalPathId = this.#ctx.internPath(value.lexicalPath);
    let tuple: CompactFileIdentity;
    if (
      physical.state === 'verified' &&
      typeof physical.canonicalId === 'string' &&
      typeof physical.evidenceId === 'string' &&
      typeof physical.inputVersion === 'string' &&
      Object.keys(value).length === 2 &&
      Object.keys(physical).length === 4
    ) {
      tuple = [
        lexicalPathId,
        1,
        physical.canonicalId,
        physical.evidenceId,
        physical.inputVersion,
      ];
    } else if (
      physical.state === 'unavailable' &&
      typeof physical.reason === 'string' &&
      Object.keys(value).length === 2 &&
      Object.keys(physical).length === 2
    ) {
      tuple = [lexicalPathId, 0, physical.reason];
    } else {
      return value;
    }
    const key = JSON.stringify(tuple);
    let id = this.#fileIds.get(key);
    if (id === undefined) {
      id = this.files.length;
      this.files.push(tuple);
      this.#fileIds.set(key, id);
    }
    this.#fileRefs.set(value, id);
    return id;
  }

  internOptions(value: unknown): number | unknown {
    if (!isPlainRecord(value)) return value;
    const cached = this.#optionRefs.get(value);
    if (cached !== undefined) return cached;
    const key = JSON.stringify(value);
    let id = this.#optionIds.get(key);
    if (id === undefined) {
      id = this.options.length;
      this.options.push(value);
      this.#optionIds.set(key, id);
    }
    this.#optionRefs.set(value, id);
    return id;
  }
}

export class NativeTableReader {
  readonly #files: readonly NativeFileIdentity[];
  readonly #options: readonly Record<string, unknown>[];

  constructor(tables: unknown, context: ShardDecodeContext) {
    if (tables === undefined) {
      this.#files = [];
      this.#options = [];
      return;
    }
    if (
      !isPlainRecord(tables) ||
      !Array.isArray(tables.files) ||
      !Array.isArray(tables.options)
    )
      throw new Error('Invalid native shard tables.');
    this.#files = tables.files.map((entry) =>
      decodeFileIdentity(entry, context),
    );
    this.#options = tables.options.map((opt) => {
      if (!isPlainRecord(opt))
        throw new Error('Invalid native options table entry.');
      return opt;
    });
  }

  resolveFileIdentity(value: unknown): unknown {
    if (typeof value !== 'number') return value;
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= this.#files.length
    )
      throw new Error('Missing native file identity reference.');
    return this.#files[value]!;
  }

  resolveOptions(value: unknown): unknown {
    if (typeof value !== 'number') return value;
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= this.#options.length
    )
      throw new Error('Missing native options reference.');
    return this.#options[value]!;
  }
}

function decodeFileIdentity(
  entry: unknown,
  context: ShardDecodeContext,
): NativeFileIdentity {
  if (!Array.isArray(entry)) throw new Error('Invalid native file identity.');
  const lexicalPath = context.resolvePath(entry[0]);
  if (entry[1] === 1 && entry.length === 5) {
    const canonicalId = entry[2];
    const evidenceId = entry[3];
    const inputVersion = entry[4];
    if (
      typeof canonicalId !== 'string' ||
      typeof evidenceId !== 'string' ||
      typeof inputVersion !== 'string'
    )
      throw new Error('Invalid verified file identity.');
    return ownDecodedRecord({
      lexicalPath,
      physical: ownDecodedRecord({
        state: 'verified' as const,
        canonicalId,
        evidenceId,
        inputVersion,
      }),
    });
  }
  if (entry[1] === 0 && entry.length === 3 && typeof entry[2] === 'string') {
    return ownDecodedRecord({
      lexicalPath,
      physical: ownDecodedRecord({
        state: 'unavailable' as const,
        reason: entry[2],
      }),
    });
  }
  throw new Error('Invalid native file identity state.');
}

function encodeDiscoveryKey(record: DiscoveryRecord): 0 | 1 | 2 | string {
  const { key, path, descriptor } = record;
  if ('path' in descriptor && descriptor.path === path) {
    if (key === JSON.stringify([descriptor.kind, path])) return 0;
    if (key === JSON.stringify(['physical', descriptor.kind, path])) return 1;
    if (
      descriptor.kind === 'typescript-content' &&
      descriptor.reader === 'physical' &&
      key === JSON.stringify(['typescript-content', path, 'physical'])
    )
      return 2;
  }
  return key;
}

function decodeDiscoveryKey(
  tag: unknown,
  path: string,
  descriptor: DiscoveryRecord['descriptor'],
): string {
  if (tag === 0) return JSON.stringify([descriptor.kind, path]);
  if (tag === 1) return JSON.stringify(['physical', descriptor.kind, path]);
  if (tag === 2)
    return JSON.stringify(['typescript-content', path, 'physical']);
  if (typeof tag === 'string') return tag;
  throw new Error('Invalid discovery record key.');
}

export function encodeDiscoveryList(
  reads: readonly unknown[],
  context: ShardCodecContext,
): unknown[] {
  return reads.map((item) => encodeDiscoveryRecord(item, context));
}

function encodeDiscoveryRecord(
  item: unknown,
  context: ShardCodecContext,
): unknown {
  if (
    !isPlainRecord(item) ||
    typeof item.key !== 'string' ||
    typeof item.path !== 'string' ||
    typeof item.version !== 'string' ||
    typeof item.binding !== 'string' ||
    !isPlainRecord(item.descriptor) ||
    typeof item.descriptor.kind !== 'string'
  )
    return context.canonicalize(item);
  const record = item as unknown as DiscoveryRecord;
  const pathId = context.internPath(record.path);
  const descriptor = encodeDescriptor(record.descriptor, record.path, context);
  const compact: Record<string, unknown> = {
    k: encodeDiscoveryKey(record),
    p: pathId,
    d: descriptor,
    v: context.internString(record.version),
    b: context.internString(record.binding),
  };
  if (record.configStamp !== undefined) compact.cs = record.configStamp;
  return compact;
}

function encodeDescriptor(
  descriptor: DiscoveryRecord['descriptor'],
  recordPath: string,
  context: ShardCodecContext,
): unknown {
  if ('path' in descriptor && typeof descriptor.path === 'string') {
    const isSame = descriptor.path === recordPath;
    if (
      descriptor.kind === 'typescript-content' &&
      descriptor.reader !== undefined
    ) {
      return isSame
        ? [descriptor.kind, null, descriptor.reader]
        : [
            descriptor.kind,
            context.internPath(descriptor.path),
            descriptor.reader,
          ];
    }
    return isSame
      ? descriptor.kind
      : [descriptor.kind, context.internPath(descriptor.path)];
  }
  return context.canonicalize(descriptor);
}

export function decodeDiscoveryList(
  value: unknown,
  context: ShardDecodeContext,
): unknown {
  return Array.isArray(value)
    ? value.map((item) => decodeDiscoveryRecord(item, context))
    : value;
}

function decodeDiscoveryRecord(
  item: unknown,
  context: ShardDecodeContext,
): unknown {
  if (
    !isPlainRecord(item) ||
    !Object.hasOwn(item, 'd') ||
    !Object.hasOwn(item, 'p')
  )
    return item;
  const path = context.resolvePath(item.p);
  const descriptor = decodeDescriptor(item.d, path, context);
  const key = decodeDiscoveryKey(
    item.k,
    path,
    descriptor as DiscoveryRecord['descriptor'],
  );
  const result: Record<string, unknown> = {
    key,
    path,
    descriptor,
    version: context.resolveString(item.v),
    binding: context.resolveString(item.b),
  };
  if (item.cs !== undefined) result.configStamp = item.cs;
  return result;
}

function decodeDescriptor(
  value: unknown,
  recordPath: string,
  context: ShardDecodeContext,
): unknown {
  if (typeof value === 'string') return { kind: value, path: recordPath };
  if (Array.isArray(value) && typeof value[0] === 'string') {
    const path = value[1] === null ? recordPath : context.resolvePath(value[1]);
    if (value.length === 2) return { kind: value[0], path };
    if (value.length === 3 && value[0] === 'typescript-content')
      return { kind: value[0], path, reader: value[2] };
  }
  return value;
}

function encodeContextProof(
  context: NativeEvidenceContext,
  context_: ShardCodecContext,
): unknown {
  const inputs = context.inputs;
  return {
    ...context,
    inputs: {
      ...inputs,
      config: context_.internPath(inputs.config),
      ...(inputs.sourceConfig !== undefined && {
        sourceConfig: context_.internPath(inputs.sourceConfig),
      }),
    },
  };
}

function decodeContextProof(
  value: unknown,
  context: ShardDecodeContext,
): NativeEvidenceContext {
  if (!isPlainRecord(value) || !isPlainRecord(value.inputs))
    return value as NativeEvidenceContext;
  const inputs = value.inputs;
  return ownDecodedRecord({
    ...value,
    inputs: ownDecodedRecord({
      ...inputs,
      config:
        typeof inputs.config === 'number'
          ? context.resolvePath(inputs.config)
          : inputs.config,
      ...(inputs.sourceConfig !== undefined && {
        sourceConfig:
          typeof inputs.sourceConfig === 'number'
            ? context.resolvePath(inputs.sourceConfig)
            : inputs.sourceConfig,
      }),
    }),
  }) as NativeEvidenceContext;
}

function isEncodableCoverageIndex(
  value: unknown,
): value is SourceConfigCoverageIndex {
  return (
    isPlainRecord(value) &&
    typeof value.inputVersion === 'string' &&
    isPlainRecord(value.universe) &&
    Array.isArray(value.configurations)
  );
}

export function encodeCoverageIndex(
  index: SourceConfigCoverageIndex,
  tables: NativeTableWriter,
  context: ShardCodecContext,
): unknown {
  return {
    inputVersion: context.internString(index.inputVersion),
    universe: {
      ...index.universe,
      inputVersion: context.internString(index.universe.inputVersion),
      sourceConfigIds: index.universe.sourceConfigIds.map((id) =>
        context.internPath(id),
      ),
    },
    configurations: index.configurations.map((entry) =>
      entry.state === 'enumerated'
        ? {
            ...entry,
            configId: context.internPath(entry.configId),
            inputVersion: context.internString(entry.inputVersion),
            members: entry.members.map((member) =>
              tables.internFileIdentity(member),
            ),
          }
        : {
            ...entry,
            configId: context.internPath(entry.configId),
            inputVersion: context.internString(entry.inputVersion),
          },
    ),
  };
}

export function decodeCoverageIndex(
  value: unknown,
  tables: NativeTableReader,
  context: ShardDecodeContext,
): SourceConfigCoverageIndex {
  if (!isPlainRecord(value) || !isPlainRecord(value.universe))
    return value as SourceConfigCoverageIndex;
  const universe = value.universe;
  const sourceConfigIds = Array.isArray(universe.sourceConfigIds)
    ? ownDecodedRecord(
        universe.sourceConfigIds.map((id) => context.resolvePath(id)),
      )
    : universe.sourceConfigIds;
  return ownDecodedRecord({
    inputVersion: context.resolveString(value.inputVersion),
    universe: ownDecodedRecord({
      ...universe,
      inputVersion: context.resolveString(universe.inputVersion),
      sourceConfigIds,
    }),
    configurations: Array.isArray(value.configurations)
      ? ownDecodedRecord(
          value.configurations.map((entry) => {
            if (!isPlainRecord(entry)) return entry;
            const configId = context.resolvePath(entry.configId);
            const inputVersion = context.resolveString(entry.inputVersion);
            if (entry.state === 'enumerated' && Array.isArray(entry.members)) {
              return ownDecodedRecord({
                ...entry,
                configId,
                inputVersion,
                members: ownDecodedRecord(
                  entry.members.map((member) =>
                    tables.resolveFileIdentity(member),
                  ),
                ),
              });
            }
            return ownDecodedRecord({ ...entry, configId, inputVersion });
          }),
        )
      : value.configurations,
  }) as SourceConfigCoverageIndex;
}

function encodeCoverage(
  entry: NativeCoverage,
  tables: NativeTableWriter,
  context: ShardCodecContext,
): unknown {
  return {
    u: context.internString(entry.universeId),
    r: context.internString(entry.indexRevision),
    iv: context.internString(entry.inputVersion),
    t: tables.internFileIdentity(entry.target),
    m: entry.members.map((member) =>
      member.match === 'lexical'
        ? [
            context.internPath(member.configId),
            context.internString(member.membershipEvidenceId),
          ]
        : [
            context.internPath(member.configId),
            context.internString(member.membershipEvidenceId),
            member.match,
          ],
    ),
    c: entry.completeness,
    g: entry.gaps,
    s: entry.state,
  };
}

function decodeCoverage(
  value: unknown,
  tables: NativeTableReader,
  context: ShardDecodeContext,
): NativeCoverage {
  if (!isPlainRecord(value) || !Object.hasOwn(value, 't'))
    return value as NativeCoverage;
  return ownDecodedRecord({
    universeId: context.resolveString(value.u),
    indexRevision: context.resolveString(value.r),
    inputVersion: context.resolveString(value.iv),
    target: tables.resolveFileIdentity(value.t),
    members: Array.isArray(value.m)
      ? ownDecodedRecord(
          value.m.map((member) => {
            if (
              !Array.isArray(member) ||
              (member.length !== 2 && member.length !== 3)
            )
              throw new Error('Invalid coverage member entry.');
            return ownDecodedRecord({
              configId: context.resolvePath(member[0]),
              membershipEvidenceId: context.resolveString(member[1]),
              match: member.length === 3 ? member[2] : ('lexical' as const),
            });
          }),
        )
      : value.m,
    completeness: value.c,
    gaps: Array.isArray(value.g) ? ownDecodedRecord([...value.g]) : value.g,
    state: value.s,
  }) as NativeCoverage;
}

function isDefaultOrigin(
  origin: NativeEvidenceOrigin,
  primary: NativeEvidenceContext | undefined,
): boolean {
  return (
    primary !== undefined &&
    origin.source === 'typescript-observation' &&
    origin.family === 'typescript' &&
    (origin.context === primary || isDeepStrictEqual(origin.context, primary))
  );
}

function encodeNativeSnapshot(
  snapshot: NativeEvidenceSnapshot,
  tables: NativeTableWriter,
  context: ShardCodecContext,
  coverageWriter?: SharedCoverageIndexWriter,
): { encoded: unknown; ref: EncodedNativeContextReference } {
  const primary =
    snapshot.contexts.length === 1 ? snapshot.contexts[0] : undefined;
  const primaryId = primary?.id;
  const requestIndexById = new Map<string, number>();
  const resolutionById = new Map<string, NativeResolution>();
  const coverageByLexical = new Map<string, NativeCoverage>();
  const obligationByRequestId = new Map<string, NativeCompilationObligation>();
  for (const entry of snapshot.coverage)
    coverageByLexical.set(entry.target.lexicalPath, entry);
  for (const [index, request] of snapshot.requests.entries())
    requestIndexById.set(request.id, index);
  for (const resolution of snapshot.resolutions)
    resolutionById.set(resolution.requestId, resolution);
  for (const obl of snapshot.obligations)
    if (obl.requestIds.length === 1)
      obligationByRequestId.set(obl.requestIds[0]!, obl);

  const requestIdReference = (id: string): number | string =>
    requestIndexById.get(id) ?? id;
  const requestIdList = (ids: readonly string[]): (number | string)[] =>
    ids.map(requestIdReference);

  const encoded = {
    version: snapshot.version,
    run: snapshot.run,
    contexts: snapshot.contexts.map((item) =>
      encodeContextProof(item, context),
    ),
    coverageIndexes: snapshot.coverageIndexes.map((index) =>
      coverageWriter !== undefined && isEncodableCoverageIndex(index)
        ? coverageWriter.intern(index)
        : encodeCoverageIndex(index, tables, context),
    ),
    coverage: snapshot.coverage.map((entry) =>
      encodeCoverage(entry, tables, context),
    ),
    requests: snapshot.requests.map((request) => {
      const entry =
        request.entry.kind === 'source'
          ? {
              kind: 'source',
              file: tables.internFileIdentity(request.entry.file),
              position: request.entry.position,
            }
          : request.entry.kind === 'config'
            ? {
                kind: 'config',
                configId: context.internPath(request.entry.configId),
                field: request.entry.field,
              }
            : request.entry;
      return {
        id: request.id,
        c:
          request.consumerContextId === primaryId
            ? 0
            : request.consumerContextId,
        o: isDefaultOrigin(request.origin, primary) ? 0 : request.origin,
        ch: request.channel,
        sf:
          request.sourceFile === null
            ? null
            : tables.internFileIdentity(request.sourceFile),
        e: entry,
        sp: context.internString(request.specifier),
        rm: request.resolutionMode,
        pr: request.predecessorId,
      };
    }),
    traversal: snapshot.traversal.map((item) => ({
      requestId: requestIdReference(item.requestId),
      parentRequestIds: requestIdList(item.parentRequestIds),
      rootFileNames: item.rootFileNames.map((file) => context.internPath(file)),
    })),
    resolutions: snapshot.resolutions.map((resolution) => ({
      ...(resolution.pathSelection !== undefined && {
        pathSelection: {
          ...resolution.pathSelection,
          lexicalPath: context.internPath(resolution.pathSelection.lexicalPath),
          logicalTarget:
            resolution.pathSelection.logicalTarget === null
              ? null
              : context.internPath(resolution.pathSelection.logicalTarget),
          candidates: resolution.pathSelection.candidates.map((candidate) => ({
            lexicalPath: context.internPath(candidate.lexicalPath),
            physicalPath: context.internPath(candidate.physicalPath),
            present: candidate.present,
          })),
        },
      }),
      id: requestIdReference(resolution.requestId),
      s: resolution.state,
      t:
        resolution.target === null
          ? null
          : tables.internFileIdentity(resolution.target),
      rr: resolution.rawRedirectEvidenceIds,
      ex: resolution.externalLibrary,
      ...(resolution.packageId !== undefined && { pkg: resolution.packageId }),
      cl: resolution.compilerLoad,
      ev:
        resolution.evidenceIds.length === 1 &&
        resolution.evidenceIds[0] === resolution.requestId
          ? 0
          : requestIdList(resolution.evidenceIds),
    })),
    relations: snapshot.relations.map((relation) => {
      if (relation.kind === 'declaration-consumption') {
        return {
          ...relation,
          consumerContextId:
            relation.consumerContextId === primaryId
              ? 0
              : relation.consumerContextId,
          file: tables.internFileIdentity(relation.file),
          requestIds: requestIdList(relation.requestIds),
        };
      }
      if ('consumerContextId' in relation) {
        return {
          ...relation,
          consumerContextId:
            relation.consumerContextId === primaryId
              ? 0
              : relation.consumerContextId,
          ...('targetConfigId' in relation &&
            typeof relation.targetConfigId === 'string' && {
              targetConfigId: context.internPath(relation.targetConfigId),
            }),
          ...('requestIds' in relation && {
            requestIds: requestIdList(relation.requestIds),
          }),
          ...('evidenceIds' in relation && {
            evidenceIds: requestIdList(relation.evidenceIds),
          }),
        };
      }
      return relation;
    }),
    obligations: snapshot.obligations.map((obl) => ({
      id: obl.id,
      r: requestIdList(obl.requestIds),
      c: obl.consumerContextId === primaryId ? 0 : obl.consumerContextId,
      cc: context.internPath(obl.consumerConfigId),
      rf: context.internString(obl.rawReferenceFingerprint),
      tc:
        obl.targetConfigId === null
          ? null
          : context.internPath(obl.targetConfigId),
      ex: encodeObligationExistence(
        obl.existence,
        primaryId,
        requestIdReference,
        context,
      ),
      st: encodeObligationStructure(obl.structure, primaryId, context),
      ar: obl.artifact,
    })),
    completeness: snapshot.completeness.map((part) => ({
      ...part,
      contextId: part.contextId === primaryId ? 0 : part.contextId,
      entryId:
        part.channel === 'implicit' && part.entryId.includes('/')
          ? ['p', context.internPath(part.entryId)]
          : requestIdReference(part.entryId),
      evidenceIds: requestIdList(part.evidenceIds),
    })),
    failures: snapshot.failures,
  };
  return {
    encoded,
    ref: {
      requests: snapshot.requests,
      requestIndexById,
      resolutionById,
      coverageByLexical,
      obligationByRequestId,
    },
  };
}

function encodeObligationExistence(
  existence: NativeCompilationObligation['existence'],
  primaryId: string | undefined,
  requestIdReference: (id: string) => number | string,
  context: ShardCodecContext,
): unknown {
  if (existence.state === 'unknown') return existence;
  return {
    state: existence.state,
    proof: {
      kind: existence.proof.kind,
      evidenceId: requestIdReference(existence.proof.evidenceId),
      contextId:
        existence.proof.contextId === primaryId ? 0 : existence.proof.contextId,
      ruleOrObservation: context.internString(
        existence.proof.ruleOrObservation,
      ),
    },
  };
}

function encodeObligationStructure(
  structure: NativeCompilationObligation['structure'],
  primaryId: string | undefined,
  context: ShardCodecContext,
): unknown {
  if ('reason' in structure)
    return {
      state: structure.state,
      reason: context.internString(structure.reason),
    };
  return {
    state: structure.state,
    evidenceId: structure.evidenceId,
    contextId: structure.contextId === primaryId ? 0 : structure.contextId,
    rawReferenceFingerprint: context.internString(
      structure.rawReferenceFingerprint,
    ),
    mapping: {
      consumerConfigId: context.internPath(structure.mapping.consumerConfigId),
      targetConfigId: context.internPath(structure.mapping.targetConfigId),
      redirectEvidenceIds: structure.mapping.redirectEvidenceIds,
    },
  };
}

function decodeNativeSnapshot(
  value: unknown,
  tables: NativeTableReader,
  context: ShardDecodeContext,
  coverageReader?: SharedCoverageIndexReader,
): { snapshot: NativeEvidenceSnapshot; ref: NativeContextReference } {
  if (!isPlainRecord(value))
    throw new Error('Invalid encoded native snapshot.');
  const contexts = (value.contexts as unknown[]).map((item) =>
    decodeContextProof(item, context),
  );
  const primary = contexts.length === 1 ? contexts[0] : undefined;
  const primaryId = primary?.id;
  const defaultOrigin: NativeEvidenceOrigin | undefined =
    primary === undefined
      ? undefined
      : ownDecodedRecord({
          source: 'typescript-observation' as const,
          family: 'typescript' as const,
          context: primary,
        });
  const resolveContextId = (id: unknown): string => {
    if (id === 0 && primaryId !== undefined) return primaryId;
    if (typeof id === 'string') return id;
    throw new Error('Invalid native context reference.');
  };

  const coverageIndexes = (value.coverageIndexes as unknown[]).map((index) => {
    if (typeof index === 'string') {
      if (coverageReader === undefined)
        throw new Error('Missing shared coverage index table.');
      return coverageReader.resolve(index);
    }
    return decodeCoverageIndex(index, tables, context);
  });
  const coverage = (value.coverage as unknown[]).map((entry) =>
    decodeCoverage(entry, tables, context),
  );
  const coverageByLexical = new Map<string, NativeCoverage>();
  for (const entry of coverage)
    coverageByLexical.set(entry.target.lexicalPath, entry);

  const requests = (value.requests as unknown[]).map((raw) => {
    if (!isPlainRecord(raw)) throw new Error('Invalid native request entry.');
    const rawEntry = raw.e;
    let entry: unknown = rawEntry;
    if (isPlainRecord(rawEntry)) {
      if (rawEntry.kind === 'source') {
        entry = ownDecodedRecord({
          kind: 'source',
          file: tables.resolveFileIdentity(rawEntry.file),
          position: rawEntry.position,
        });
      } else if (rawEntry.kind === 'config') {
        entry = ownDecodedRecord({
          kind: 'config',
          configId:
            typeof rawEntry.configId === 'number'
              ? context.resolvePath(rawEntry.configId)
              : rawEntry.configId,
          field: rawEntry.field,
        });
      }
    }
    const origin =
      raw.o === 0
        ? defaultOrigin
        : isPlainRecord(raw.o)
          ? ownDecodedRecord({ ...raw.o })
          : raw.o;
    return ownDecodedRecord({
      id: raw.id,
      consumerContextId: resolveContextId(raw.c),
      origin,
      channel: raw.ch,
      sourceFile: raw.sf === null ? null : tables.resolveFileIdentity(raw.sf),
      entry,
      specifier: context.resolveString(raw.sp),
      resolutionMode: raw.rm,
      predecessorId: raw.pr,
    }) as NativeRequest;
  });

  const resolveRequestId = (id: unknown): string => {
    if (typeof id === 'string') return id;
    if (
      typeof id === 'number' &&
      Number.isSafeInteger(id) &&
      id >= 0 &&
      id < requests.length
    )
      return requests[id]!.id;
    throw new Error('Missing native request ID reference.');
  };
  const resolveRequestIdList = (ids: unknown): unknown =>
    Array.isArray(ids) ? ownDecodedRecord(ids.map(resolveRequestId)) : ids;

  const traversal = (value.traversal as unknown[]).map((item) => {
    if (!isPlainRecord(item)) return item;
    return ownDecodedRecord({
      requestId: resolveRequestId(item.requestId),
      parentRequestIds: resolveRequestIdList(item.parentRequestIds),
      rootFileNames: Array.isArray(item.rootFileNames)
        ? ownDecodedRecord(
            item.rootFileNames.map((file) =>
              typeof file === 'number' ? context.resolvePath(file) : file,
            ),
          )
        : item.rootFileNames,
    });
  });

  const resolutionById = new Map<string, NativeResolution>();
  const resolutions = (value.resolutions as unknown[]).map((raw) => {
    if (!isPlainRecord(raw))
      throw new Error('Invalid native resolution entry.');
    const requestId = resolveRequestId(raw.id);
    const rawPs = raw.pathSelection;
    const pathSelection =
      rawPs !== undefined && isPlainRecord(rawPs)
        ? ownDecodedRecord({
            ...rawPs,
            lexicalPath: context.resolvePath(rawPs.lexicalPath),
            logicalTarget:
              rawPs.logicalTarget === null
                ? null
                : context.resolvePath(rawPs.logicalTarget),
            candidates: Array.isArray(rawPs.candidates)
              ? ownDecodedRecord(
                  rawPs.candidates.map((candidate) =>
                    isPlainRecord(candidate)
                      ? ownDecodedRecord({
                          lexicalPath: context.resolvePath(
                            candidate.lexicalPath,
                          ),
                          physicalPath: context.resolvePath(
                            candidate.physicalPath,
                          ),
                          present: candidate.present,
                        })
                      : candidate,
                  ),
                )
              : rawPs.candidates,
          })
        : undefined;
    const resolution = ownDecodedRecord({
      ...(pathSelection !== undefined && { pathSelection }),
      requestId,
      state: raw.s,
      target: raw.t === null ? null : tables.resolveFileIdentity(raw.t),
      rawRedirectEvidenceIds: raw.rr,
      externalLibrary: raw.ex,
      ...(raw.pkg !== undefined && { packageId: raw.pkg }),
      compilerLoad: raw.cl,
      evidenceIds:
        raw.ev === 0
          ? ownDecodedRecord([requestId])
          : resolveRequestIdList(raw.ev),
    }) as NativeResolution;
    resolutionById.set(requestId, resolution);
    return resolution;
  });

  const relations = (value.relations as unknown[]).map((raw) => {
    if (!isPlainRecord(raw)) return raw;
    if (raw.kind === 'declaration-consumption') {
      return ownDecodedRecord({
        ...raw,
        consumerContextId: resolveContextId(raw.consumerContextId),
        file: tables.resolveFileIdentity(raw.file),
        requestIds: resolveRequestIdList(raw.requestIds),
      });
    }
    if ('consumerContextId' in raw) {
      return ownDecodedRecord({
        ...raw,
        consumerContextId: resolveContextId(raw.consumerContextId),
        ...('targetConfigId' in raw &&
          typeof raw.targetConfigId === 'number' && {
            targetConfigId: context.resolvePath(raw.targetConfigId),
          }),
        ...('requestIds' in raw && {
          requestIds: resolveRequestIdList(raw.requestIds),
        }),
        ...('evidenceIds' in raw && {
          evidenceIds: resolveRequestIdList(raw.evidenceIds),
        }),
      });
    }
    return raw;
  });

  const obligationByRequestId = new Map<string, NativeCompilationObligation>();
  const obligations = (value.obligations as unknown[]).map((raw) => {
    if (!isPlainRecord(raw))
      throw new Error('Invalid native obligation entry.');
    const rawEx = raw.ex;
    const existence =
      isPlainRecord(rawEx) &&
      rawEx.state !== 'unknown' &&
      isPlainRecord(rawEx.proof)
        ? ownDecodedRecord({
            state: rawEx.state,
            proof: ownDecodedRecord({
              kind: rawEx.proof.kind,
              evidenceId: resolveRequestId(rawEx.proof.evidenceId),
              contextId: resolveContextId(rawEx.proof.contextId),
              ruleOrObservation: context.resolveString(
                rawEx.proof.ruleOrObservation,
              ),
            }),
          })
        : rawEx;
    const rawSt = raw.st;
    let structure = rawSt;
    if (isPlainRecord(rawSt)) {
      if (rawSt.state === 'unknown' || rawSt.state === 'not-applicable') {
        structure = ownDecodedRecord({
          state: rawSt.state,
          reason: context.resolveString(rawSt.reason),
        });
      } else if (isPlainRecord(rawSt.mapping)) {
        structure = ownDecodedRecord({
          state: rawSt.state,
          evidenceId: rawSt.evidenceId,
          contextId: resolveContextId(rawSt.contextId),
          rawReferenceFingerprint: context.resolveString(
            rawSt.rawReferenceFingerprint,
          ),
          mapping: ownDecodedRecord({
            consumerConfigId: context.resolvePath(
              rawSt.mapping.consumerConfigId,
            ),
            targetConfigId: context.resolvePath(rawSt.mapping.targetConfigId),
            redirectEvidenceIds: rawSt.mapping.redirectEvidenceIds,
          }),
        });
      }
    }
    const obl = ownDecodedRecord({
      id: raw.id,
      requestIds: resolveRequestIdList(raw.r),
      consumerContextId: resolveContextId(raw.c),
      consumerConfigId: context.resolvePath(raw.cc),
      rawReferenceFingerprint: context.resolveString(raw.rf),
      targetConfigId: raw.tc === null ? null : context.resolvePath(raw.tc),
      existence,
      structure,
      artifact: raw.ar,
    }) as NativeCompilationObligation;
    if (Array.isArray(obl.requestIds) && obl.requestIds.length === 1)
      obligationByRequestId.set(obl.requestIds[0]!, obl);
    return obl;
  });

  const completeness = (value.completeness as unknown[]).map((raw) => {
    if (!isPlainRecord(raw)) return raw;
    const entryId =
      Array.isArray(raw.entryId) && raw.entryId[0] === 'p'
        ? context.resolvePath(raw.entryId[1])
        : resolveRequestId(raw.entryId);
    return ownDecodedRecord({
      ...raw,
      contextId: resolveContextId(raw.contextId),
      entryId,
      evidenceIds: resolveRequestIdList(raw.evidenceIds),
    });
  });

  const snapshot = ownDecodedRecord({
    version: value.version,
    run: value.run,
    contexts: ownDecodedRecord(contexts),
    coverageIndexes: ownDecodedRecord(coverageIndexes),
    coverage: ownDecodedRecord(coverage),
    requests: ownDecodedRecord(requests),
    traversal: ownDecodedRecord(traversal),
    resolutions: ownDecodedRecord(resolutions),
    relations: ownDecodedRecord(relations),
    obligations: ownDecodedRecord(obligations),
    completeness: ownDecodedRecord(completeness),
    failures: Array.isArray(value.failures)
      ? ownDecodedRecord(value.failures)
      : value.failures,
  }) as NativeEvidenceSnapshot;

  return {
    snapshot,
    ref: {
      requests,
      resolutionById,
      coverageByLexical,
      obligationByRequestId,
    },
  };
}

function encodeInventory(
  inventory: NonNullable<NativeContextRecord['native']>['inventory'],
  reference: EncodedNativeContextReference,
  tables: NativeTableWriter,
  context: ShardCodecContext,
): unknown {
  const requestIdReference = (id: string): number | string =>
    reference.requestIndexById.get(id) ?? id;
  return {
    modules: inventory.modules.map((entry) => ({
      ...entry,
      requestId: requestIdReference(entry.requestId),
      sourceFingerprint: context.internString(entry.sourceFingerprint),
      ...(entry.options !== undefined && {
        options: tables.internOptions(entry.options),
      }),
    })),
    paths: inventory.paths.map((entry) => ({
      ...entry,
      requestId: requestIdReference(entry.requestId),
    })),
    ...(inventory.inclusions !== undefined && {
      inclusions: {
        requests: inventory.inclusions.requests.map((item) => [
          requestIdReference(item.requestId),
          context.internPath(item.source),
        ]),
        projectReferences: inventory.inclusions.projectReferences.map((file) =>
          context.internPath(file),
        ),
      },
    }),
    members: inventory.members.map((file) => context.internPath(file)),
    syntax: inventory.syntax.map((item) => [
      context.internPath(item.file),
      context.internString(item.fingerprint),
    ]),
    occurrences: inventory.occurrences.map((item) => [
      requestIdReference(item.requestId),
      item.fingerprint,
    ]),
    loads: inventory.loads.map((item) => [
      requestIdReference(item.requestId),
      context.internPath(item.target),
      context.internPath(item.source),
    ]),
    roots: inventory.roots.map((item) => [
      context.internPath(item.root),
      context.internPath(item.source),
    ]),
  };
}

function decodeInventory(
  value: unknown,
  reference: NativeContextReference,
  tables: NativeTableReader,
  context: ShardDecodeContext,
): unknown {
  if (!isPlainRecord(value)) return value;
  const resolveRequestId = (id: unknown): string => {
    if (typeof id === 'string') return id;
    if (
      typeof id === 'number' &&
      Number.isSafeInteger(id) &&
      id >= 0 &&
      id < reference.requests.length
    )
      return reference.requests[id]!.id;
    throw new Error('Missing inventory request ID reference.');
  };
  const inclusions =
    value.inclusions !== undefined && isPlainRecord(value.inclusions)
      ? {
          requests: (value.inclusions.requests as unknown[]).map((item) => {
            if (!Array.isArray(item) || item.length !== 2)
              throw new Error('Invalid inventory inclusion entry.');
            return {
              requestId: resolveRequestId(item[0]),
              source: context.resolvePath(item[1]),
            };
          }),
          projectReferences: (
            value.inclusions.projectReferences as unknown[]
          ).map((file) => context.resolvePath(file)),
        }
      : undefined;
  return {
    modules: (value.modules as unknown[]).map((entry) => {
      if (!isPlainRecord(entry)) return entry;
      return {
        ...entry,
        requestId: resolveRequestId(entry.requestId),
        sourceFingerprint: context.resolveString(entry.sourceFingerprint),
        ...(entry.options !== undefined && {
          options: tables.resolveOptions(entry.options),
        }),
      };
    }),
    paths: Array.isArray(value.paths)
      ? value.paths.map((entry) =>
          isPlainRecord(entry)
            ? { ...entry, requestId: resolveRequestId(entry.requestId) }
            : entry,
        )
      : value.paths,
    ...(inclusions !== undefined && { inclusions }),
    members: (value.members as unknown[]).map((file) =>
      context.resolvePath(file),
    ),
    syntax: (value.syntax as unknown[]).map((item) => {
      if (!Array.isArray(item) || item.length !== 2)
        throw new Error('Invalid inventory syntax entry.');
      return {
        file: context.resolvePath(item[0]),
        fingerprint: context.resolveString(item[1]),
      };
    }),
    occurrences: (value.occurrences as unknown[]).map((item) => {
      if (!Array.isArray(item) || item.length !== 2)
        throw new Error('Invalid inventory occurrence entry.');
      return { requestId: resolveRequestId(item[0]), fingerprint: item[1] };
    }),
    loads: (value.loads as unknown[]).map((item) => {
      if (!Array.isArray(item) || item.length !== 3)
        throw new Error('Invalid inventory load entry.');
      return {
        requestId: resolveRequestId(item[0]),
        target: context.resolvePath(item[1]),
        source: context.resolvePath(item[2]),
      };
    }),
    roots: (value.roots as unknown[]).map((item) => {
      if (!Array.isArray(item) || item.length !== 2)
        throw new Error('Invalid inventory root entry.');
      return {
        root: context.resolvePath(item[0]),
        source: context.resolvePath(item[1]),
      };
    }),
  };
}

function encodeAlignedQueryReceipts(
  queryReceipts: Record<string, string>,
  queryIds: readonly string[],
): string[] | Record<string, string> {
  const keys = Object.keys(queryReceipts);
  return keys.length === queryIds.length &&
    new Set(queryIds).size === queryIds.length &&
    queryIds.every((id) => Object.hasOwn(queryReceipts, id))
    ? queryIds.map((id) => queryReceipts[id]!)
    : queryReceipts;
}

function decodeAlignedQueryReceipts(
  value: unknown,
  queryIds: unknown,
): unknown {
  if (!Array.isArray(value)) return value;
  if (!Array.isArray(queryIds) || value.length !== queryIds.length)
    throw new Error('Mismatched aligned query receipts.');
  const receipts: Record<string, string> = {};
  for (const [index, id] of queryIds.entries())
    receipts[id as string] = value[index] as string;
  return receipts;
}

export function encodeNativeContextRecord(
  record: unknown,
  tables: NativeTableWriter,
  context_: ShardCodecContext,
  coverageWriter?: SharedCoverageIndexWriter,
): { encoded: unknown; ref?: EncodedNativeContextReference } {
  if (
    !isPlainRecord(record) ||
    !isPlainRecord(record.project) ||
    !isPlainRecord(record.environment) ||
    !isPlainRecord(record.sharedEnvironment) ||
    !isPlainRecord(record.sources) ||
    !Array.isArray(record.queryIds)
  )
    return { encoded: context_.canonicalize(record) };

  const context = record as unknown as NativeContextRecord;
  // Intern project options first so slot 0 matches the project's primary options.
  const projectOptions = tables.internOptions(context.project.options);
  let reference: EncodedNativeContextReference | undefined;
  let encodedNative: unknown;
  if (context.native !== undefined) {
    const packedSnapshot = encodeNativeSnapshot(
      context.native.snapshot,
      tables,
      context_,
      coverageWriter,
    );
    reference = packedSnapshot.ref;
    encodedNative = {
      snapshot: packedSnapshot.encoded,
      ...(context.native.inventory !== undefined && {
        inventory: isPlainRecord(context.native.inventory)
          ? encodeInventory(
              context.native.inventory,
              reference,
              tables,
              context_,
            )
          : context_.canonicalize(context.native.inventory),
      }),
      ...(context.native.queryReceipts !== undefined && {
        queryReceipts: isPlainRecord(context.native.queryReceipts)
          ? encodeAlignedQueryReceipts(
              context.native.queryReceipts,
              context.queryIds,
            )
          : context_.canonicalize(context.native.queryReceipts),
      }),
      ...(context.native.discovery !== undefined && {
        discovery: Array.isArray(context.native.discovery)
          ? encodeDiscoveryList(context.native.discovery, context_)
          : context_.canonicalize(context.native.discovery),
      }),
      ...(context.native.boundaryIdentity !== undefined && {
        boundaryIdentity: context.native.boundaryIdentity,
      }),
      ...(context.native.stagedOutput !== undefined && {
        stagedOutput: {
          identity: context.native.stagedOutput.identity,
          files: context.native.stagedOutput.files.map((file) =>
            context_.internPath(file),
          ),
        },
      }),
    };
  }
  const encoded: Record<string, unknown> = {
    ...(encodedNative !== undefined && { native: encodedNative }),
    typeEntries: context.typeEntries,
    ...(context.collection !== undefined && { collection: context.collection }),
    queryIds: context_.encodeQueryIds(context.queryIds),
    sharedEnvironment: {
      dependencies: context_.encodeDependencies(
        context.sharedEnvironment.dependencies,
      ),
      queryIds: context_.encodeQueryIds(context.sharedEnvironment.queryIds),
      version: context.sharedEnvironment.version,
    },
    project: {
      ...context.project,
      configPath: context_.internPath(context.project.configPath),
      ...(context.project.sourceConfigPath !== undefined && {
        sourceConfigPath: context_.internPath(context.project.sourceConfigPath),
      }),
      fileNames: context.project.fileNames.map((file) =>
        context_.internPath(file),
      ),
      options: projectOptions,
    },
    environment: {
      ...context.environment,
      effectiveTypeRoots: context.environment.effectiveTypeRoots.map(
        (directory) => context_.internPath(directory),
      ),
      dependencies: context_.encodeDependencies(
        context.environment.dependencies,
      ),
    },
    dependencies: context_.encodeDependencies(context.dependencies),
    boundary: context.boundary.map(([file, flag]) => [
      context_.internPath(file),
      flag,
    ]),
    sources: Object.entries(context.sources).map(([file, id]) => [
      context_.internPath(file),
      id,
    ]),
    complete: context.complete,
  };
  return { encoded, ref: reference };
}

export function decodeNativeContextRecord(
  value: unknown,
  tables: NativeTableReader,
  context: ShardDecodeContext,
  coverageReader?: SharedCoverageIndexReader,
): { record: unknown; ref?: NativeContextReference } {
  if (
    !isPlainRecord(value) ||
    !isPlainRecord(value.project) ||
    !isPlainRecord(value.environment) ||
    !isPlainRecord(value.sharedEnvironment)
  )
    return { record: value };

  const queryIds = context.decodeQueryIds(value.queryIds);
  let reference: NativeContextReference | undefined;
  let decodedNative: unknown;
  if (value.native !== undefined && isPlainRecord(value.native)) {
    const unpackedSnapshot = decodeNativeSnapshot(
      value.native.snapshot,
      tables,
      context,
      coverageReader,
    );
    reference = unpackedSnapshot.ref;
    const rawStaged = value.native.stagedOutput;
    decodedNative = {
      snapshot: unpackedSnapshot.snapshot,
      ...(value.native.inventory !== undefined && {
        inventory: decodeInventory(
          value.native.inventory,
          reference,
          tables,
          context,
        ),
      }),
      ...(value.native.queryReceipts !== undefined && {
        queryReceipts: decodeAlignedQueryReceipts(
          value.native.queryReceipts,
          queryIds,
        ),
      }),
      ...(value.native.discovery !== undefined && {
        discovery: decodeDiscoveryList(value.native.discovery, context),
      }),
      ...(value.native.boundaryIdentity !== undefined && {
        boundaryIdentity: value.native.boundaryIdentity,
      }),
      ...(rawStaged !== undefined &&
        isPlainRecord(rawStaged) && {
          stagedOutput: {
            identity: rawStaged.identity,
            files: Array.isArray(rawStaged.files)
              ? rawStaged.files.map((file) => context.resolvePath(file))
              : rawStaged.files,
          },
        }),
    };
  }
  const sources: Record<string, string | null> = {};
  if (Array.isArray(value.sources)) {
    for (const entry of value.sources) {
      if (!Array.isArray(entry) || entry.length !== 2)
        throw new Error('Invalid context source mapping.');
      sources[context.resolvePath(entry[0])] = entry[1] as string | null;
    }
  }
  const project = value.project;
  const environment = value.environment;
  const sharedEnvironment = value.sharedEnvironment;
  const record: Record<string, unknown> = {
    ...(decodedNative !== undefined && { native: decodedNative }),
    typeEntries: value.typeEntries,
    ...(value.collection !== undefined && { collection: value.collection }),
    queryIds,
    sharedEnvironment: {
      dependencies: context.decodeDependencies(sharedEnvironment.dependencies),
      queryIds: context.decodeQueryIds(sharedEnvironment.queryIds),
      version: sharedEnvironment.version,
    },
    project: {
      ...project,
      configPath:
        typeof project.configPath === 'number'
          ? context.resolvePath(project.configPath)
          : project.configPath,
      ...(project.sourceConfigPath !== undefined && {
        sourceConfigPath:
          typeof project.sourceConfigPath === 'number'
            ? context.resolvePath(project.sourceConfigPath)
            : project.sourceConfigPath,
      }),
      fileNames: Array.isArray(project.fileNames)
        ? project.fileNames.map((file) => context.resolvePath(file))
        : project.fileNames,
      options: tables.resolveOptions(project.options),
    },
    environment: {
      ...environment,
      effectiveTypeRoots: Array.isArray(environment.effectiveTypeRoots)
        ? environment.effectiveTypeRoots.map((directory) =>
            context.resolvePath(directory),
          )
        : environment.effectiveTypeRoots,
      dependencies: context.decodeDependencies(environment.dependencies),
    },
    dependencies: context.decodeDependencies(value.dependencies),
    boundary: Array.isArray(value.boundary)
      ? value.boundary.map((entry) =>
          Array.isArray(entry) && entry.length === 2
            ? [context.resolvePath(entry[0]), entry[1]]
            : entry,
        )
      : value.boundary,
    sources,
    complete: value.complete,
  };
  return { record, ref: reference };
}

function deriveFactEvidenceIndex(
  evidence: NonNullable<ImporterRecord['facts'][string]['nativeEvidence']>,
  reference: EncodedNativeContextReference,
): number | undefined {
  const index = reference.requestIndexById.get(evidence.requestId);
  if (index === undefined) return undefined;
  const request = reference.requests[index];
  const resolution = reference.resolutionById.get(evidence.requestId);
  if (request === undefined || resolution === undefined) return undefined;
  const expectedCoverage =
    resolution.target === null
      ? null
      : (reference.coverageByLexical.get(resolution.target.lexicalPath) ??
        undefined);
  if (expectedCoverage === undefined) return undefined;
  const expectedObligation =
    reference.obligationByRequestId.get(evidence.requestId) ?? null;
  const isMatchesOrigin =
    evidence.origin === request.origin ||
    isDeepStrictEqual(evidence.origin, request.origin);
  const isMatchesCoverage =
    evidence.coverage === expectedCoverage ||
    isDeepStrictEqual(evidence.coverage, expectedCoverage);
  const isMatchesObligation =
    evidence.obligation === expectedObligation ||
    isDeepStrictEqual(evidence.obligation, expectedObligation);
  return isMatchesOrigin && isMatchesCoverage && isMatchesObligation
    ? index
    : undefined;
}

export function encodeImporterRecord(
  record: unknown,
  contextReferences: ReadonlyMap<string, EncodedNativeContextReference>,
  context: ShardCodecContext,
): unknown {
  if (
    !isPlainRecord(record) ||
    typeof record.contextId !== 'string' ||
    typeof record.filePath !== 'string' ||
    !Array.isArray(record.occurrences) ||
    !isPlainRecord(record.facts)
  )
    return context.canonicalize(record);

  const importer = record as unknown as ImporterRecord;
  const reference = contextReferences.get(importer.contextId);
  const filePathId = context.internPath(importer.filePath);
  const occurrences = importer.occurrences.map((occ) =>
    occ.filePath === importer.filePath
      ? { ...occ, filePath: -1 }
      : { ...occ, filePath: context.internPath(occ.filePath) },
  );
  const facts: Record<string, unknown> = {};
  for (const [key, fact] of Object.entries(importer.facts)) {
    const derived =
      reference !== undefined && fact.nativeEvidence !== undefined
        ? deriveFactEvidenceIndex(fact.nativeEvidence, reference)
        : undefined;
    const rawResolution = isPlainRecord(fact.resolution)
      ? fact.resolution
      : undefined;
    const target = rawResolution?.target;
    const encodedTarget =
      isPlainRecord(target) && typeof target.resolvedFileName === 'string'
        ? {
            ...target,
            resolvedFileName: context.internPath(target.resolvedFileName),
          }
        : target;
    const encodedFact: Record<string, unknown> = {
      ...fact,
      ...(rawResolution !== undefined && {
        resolution: {
          ...rawResolution,
          target: encodedTarget,
        },
      }),
      ...(isPlainRecord(fact.referenceRequirement) &&
        typeof fact.referenceRequirement.targetFileName === 'string' && {
          referenceRequirement: {
            ...fact.referenceRequirement,
            targetFileName: context.internPath(
              fact.referenceRequirement.targetFileName,
            ),
          },
        }),
      ...(isPlainRecord(fact.redirect) &&
        typeof fact.redirect.originalTarget === 'string' &&
        typeof fact.redirect.declarationTarget === 'string' &&
        typeof fact.redirect.referenceConfig === 'string' && {
          redirect: {
            ...fact.redirect,
            originalTarget: context.internPath(fact.redirect.originalTarget),
            declarationTarget: context.internPath(
              fact.redirect.declarationTarget,
            ),
            referenceConfig: context.internPath(fact.redirect.referenceConfig),
          },
        }),
    };
    if (derived !== undefined) {
      delete encodedFact.nativeEvidence;
      encodedFact.$ne = derived;
    }
    facts[key] = encodedFact;
  }
  return {
    contextId: context.internString(importer.contextId),
    filePath: filePathId,
    sourceVersion: context.internString(importer.sourceVersion),
    environmentVersion: context.internString(importer.environmentVersion),
    membershipVersion: context.internString(importer.membershipVersion),
    dependencies: context.encodeDependencies(importer.dependencies),
    queryIds: context.encodeQueryIds(importer.queryIds),
    occurrences,
    facts,
    coverage: importer.coverage,
  };
}

export function decodeImporterRecord(
  value: unknown,
  contextReferences: ReadonlyMap<string, NativeContextReference>,
  context: ShardDecodeContext,
): unknown {
  if (!isPlainRecord(value) || typeof value.filePath !== 'number') return value;
  const contextId = context.resolveString(value.contextId);
  const filePath = context.resolvePath(value.filePath);
  const reference = contextReferences.get(contextId);
  const occurrences = Array.isArray(value.occurrences)
    ? value.occurrences.map((occ) =>
        isPlainRecord(occ)
          ? {
              ...occ,
              filePath:
                occ.filePath === -1
                  ? filePath
                  : typeof occ.filePath === 'number'
                    ? context.resolvePath(occ.filePath)
                    : occ.filePath,
            }
          : occ,
      )
    : value.occurrences;
  const facts: Record<string, unknown> = {};
  if (isPlainRecord(value.facts)) {
    for (const [key, rawFact] of Object.entries(value.facts)) {
      if (!isPlainRecord(rawFact)) {
        facts[key] = rawFact;
        continue;
      }
      const next: Record<string, unknown> = { ...rawFact };
      if (Object.hasOwn(next, '$ne')) {
        const index = next.$ne;
        delete next.$ne;
        if (
          reference === undefined ||
          typeof index !== 'number' ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= reference.requests.length
        )
          throw new Error('Missing normalized native fact reference.');
        const request = reference.requests[index]!;
        const resolution = reference.resolutionById.get(request.id);
        if (resolution === undefined)
          throw new Error('Missing normalized native resolution reference.');
        const coverage =
          resolution.target === null
            ? null
            : (reference.coverageByLexical.get(resolution.target.lexicalPath) ??
              null);
        const obligation =
          reference.obligationByRequestId.get(request.id) ?? null;
        next.nativeEvidence = ownDecodedRecord({
          requestId: request.id,
          origin: request.origin,
          coverage,
          obligation,
        });
      }
      if (
        isPlainRecord(next.resolution) &&
        isPlainRecord(next.resolution.target)
      ) {
        const target = next.resolution.target;
        next.resolution = {
          ...next.resolution,
          target: {
            ...target,
            resolvedFileName:
              typeof target.resolvedFileName === 'number'
                ? context.resolvePath(target.resolvedFileName)
                : target.resolvedFileName,
          },
        };
      }
      if (isPlainRecord(next.referenceRequirement)) {
        const request = next.referenceRequirement;
        next.referenceRequirement = {
          ...request,
          targetFileName:
            typeof request.targetFileName === 'number'
              ? context.resolvePath(request.targetFileName)
              : request.targetFileName,
        };
      }
      if (isPlainRecord(next.redirect)) {
        const red = next.redirect;
        next.redirect = {
          ...red,
          originalTarget:
            typeof red.originalTarget === 'number'
              ? context.resolvePath(red.originalTarget)
              : red.originalTarget,
          declarationTarget:
            typeof red.declarationTarget === 'number'
              ? context.resolvePath(red.declarationTarget)
              : red.declarationTarget,
          referenceConfig:
            typeof red.referenceConfig === 'number'
              ? context.resolvePath(red.referenceConfig)
              : red.referenceConfig,
        };
      }
      facts[key] = next;
    }
  }
  return {
    contextId,
    filePath,
    sourceVersion: context.resolveString(value.sourceVersion),
    environmentVersion: context.resolveString(value.environmentVersion),
    membershipVersion: context.resolveString(value.membershipVersion),
    dependencies: context.decodeDependencies(value.dependencies),
    queryIds: context.decodeQueryIds(value.queryIds),
    occurrences,
    facts,
    coverage: value.coverage,
  };
}
