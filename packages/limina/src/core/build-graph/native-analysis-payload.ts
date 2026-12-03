import { workflowMode } from '#utils/workflow-mode';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { NativeCollectionStatus } from '../../domain/analysis/native-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { NATIVE_EVIDENCE_VERSION } from '../../domain/analysis/native-evidence';
import {
  emptyNativeList,
  freezeNativeData,
  isPublishedNativeData,
} from '../../domain/analysis/native-evidence-freeze';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import {
  type NativeReferenceProjection,
  projectNativeReferences,
} from '../../domain/analysis/native-reference-projection';
import {
  type NativeContextInputReceipt,
  nativeContextInputReceipt,
  preserveNativeContextInputReceipt,
  recordNativeContextInputReceipt,
} from '../analysis-cache/native-context-input-receipt';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import {
  bindEvidenceEntry,
  type EvidencePurpose,
  guardEvidenceQuery,
  issuedInputReceipt,
  withEntryEvidence,
} from './evidence-reader';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';
import { restoreArchivedFact } from './native-archive-facts';
import { nativePageQueries } from './native-evidence-queries';
import type { DependencyAnalysisResult } from './types';

export function nativeEvidenceEntries(
  analysis: DependencyAnalysisResult | undefined,
): readonly NativeAnalysisEvidence[] {
  const entries = analysis?.nativeEvidence;
  if (entries !== undefined) return entries;
  if (
    workflowMode() === 'active' &&
    (analysis === undefined || analysis.candidate !== undefined)
  )
    throw new Error('The compiler evidence inventory is missing.');
  return [];
}

interface NativeSnapshotBindings {
  readonly contexts: NativeEvidenceSnapshot['contexts'];
  readonly coverage: NativeEvidenceSnapshot['coverage'];
  readonly coverageIndexes: NativeEvidenceSnapshot['coverageIndexes'];
  readonly aliases?: readonly object[];
}

interface NativeAnalysisPayload extends NativeSnapshotBindings {
  data: Buffer | NativeEvidenceSnapshot | ArchivedNativeSnapshot;
  readonly receipt: NativeContextInputReceipt;
  readonly compilationCheckConfigs: ReadonlySet<string>;
  readonly requestContexts: ReadonlySet<string>;
}

const payloads = new WeakMap<NativeAnalysisEvidence, NativeAnalysisPayload>();
const entries = new WeakMap<NativeEvidenceSnapshot, NativeAnalysisEvidence>();

function compilationCheckConfigs(
  snapshot: NativeEvidenceSnapshot,
): Set<string> {
  const configs = new Set<string>();
  for (const obligation of snapshot.obligations)
    if (summarizeCompilationObligation(obligation) !== 'not-required')
      configs.add(obligation.consumerConfigId);
  return configs;
}

/** A freshly created output observation is private until the graph publishes
 * it. Its execution receipt and shared source coverage index remain live. */
export function packUnpublishedOutputEvidence(
  snapshot: NativeEvidenceSnapshot,
  collection: NativeCollectionStatus,
  configPath: string,
): NativeAnalysisEvidence | undefined {
  const receipt = nativeContextInputReceipt(snapshot);
  if (
    receipt?.configPath !== configPath ||
    !isPublishedNativeData(snapshot) ||
    snapshot.version !== NATIVE_EVIDENCE_VERSION ||
    !Array.isArray(snapshot.relations) ||
    snapshot.contexts.length === 0 ||
    snapshot.contexts.some(
      (context) =>
        context.authority.phase !== 'locked' ||
        context.authority.family !== 'typescript' ||
        context.inputs.config !== configPath ||
        context.inputs.sourceConfig === undefined ||
        context.inputs.sourceConfig === configPath,
    )
  )
    return undefined;

  const existing = entries.get(snapshot);
  if (existing !== undefined) return existing;
  const bytes = packSnapshot(snapshot);
  if (bytes === undefined) return undefined;
  const payload: NativeAnalysisPayload = {
    data: bytes,
    contexts: snapshot.contexts,
    coverage: snapshot.coverage,
    coverageIndexes: snapshot.coverageIndexes,
    receipt,
    compilationCheckConfigs: compilationCheckConfigs(snapshot),
    requestContexts: new Set(
      snapshot.requests.map((request) => request.consumerContextId),
    ),
  };
  const entry = createEntry(payload, collection);
  entries.set(snapshot, entry);
  if (workflowMode() !== 'legacy') bindEvidenceEntry(entry, snapshot);
  return entry;
}

function packSnapshot(
  snapshot: NativeEvidenceSnapshot,
  aliases?: readonly object[],
  facts?: readonly NativeDependencyFact[],
): Buffer | undefined {
  try {
    return deflateRawSync(
      serialize({
        snapshot: { ...snapshot, coverageIndexes: null },
        emptyNativeList,
        facts,
        ...(aliases !== undefined && { aliases }),
      }),
      { level: 1 },
    );
  } catch {
    // A serialization limit must not prevent retaining the original evidence.
    return undefined;
  }
}

export class ArchivedNativeSnapshot {
  static capture(
    snapshot: NativeEvidenceSnapshot,
    pageAnchors: readonly unknown[],
    facts?: readonly NativeDependencyFact[],
  ): ArchivedNativeSnapshot | undefined {
    const receipt = nativeContextInputReceipt(snapshot);
    const proof = snapshot.contexts[0];
    if (
      receipt === undefined ||
      snapshot.version !== NATIVE_EVIDENCE_VERSION ||
      snapshot.run !== 'completed' ||
      snapshot.contexts.length !== 1 ||
      receipt.configPath !== proof?.inputs.config ||
      proof.authority.phase !== 'locked' ||
      proof.authority.family !== 'typescript' ||
      !isPublishedNativeData(snapshot)
    )
      return undefined;
    const aliases = sharedProofAliases(snapshot, pageAnchors, facts);
    const bytes = packSnapshot(snapshot, aliases, facts);
    if (bytes === undefined) return undefined;
    preserveNativeContextInputReceipt(snapshot, receipt);
    return new ArchivedNativeSnapshot(snapshot, aliases, receipt, bytes, facts);
  }

  #current: WeakRef<NativeEvidenceSnapshot>;
  // Facts belong to the same decoded generation as their proof. When that
  // generation is private, the page holds only its compressed representation.
  readonly #facts?: WeakMap<
    NativeEvidenceSnapshot,
    readonly NativeDependencyFact[]
  >;
  readonly #bindings: NativeSnapshotBindings;
  readonly #receipt: NativeContextInputReceipt;
  readonly #compressed: Buffer;

  private constructor(
    snapshot: NativeEvidenceSnapshot,
    aliases: readonly object[],
    receipt: NativeContextInputReceipt,
    compressed: Buffer,
    facts?: readonly NativeDependencyFact[],
  ) {
    if (facts !== undefined) this.#facts = new WeakMap([[snapshot, facts]]);
    this.#current = new WeakRef(snapshot);
    this.#bindings = {
      contexts: snapshot.contexts,
      coverage: snapshot.coverage,
      coverageIndexes: snapshot.coverageIndexes,
      aliases,
    };
    this.#receipt = receipt;
    this.#compressed = compressed;
  }

  #decode(facts?: NativeDependencyFact[]): NativeEvidenceSnapshot {
    const snapshot = unpackSnapshot(this.#bindings, this.#compressed, facts);
    preserveNativeContextInputReceipt(snapshot, this.#receipt);
    return snapshot;
  }

  get contexts(): NativeEvidenceSnapshot['contexts'] {
    return this.#bindings.contexts;
  }

  get inputReceipt(): NativeContextInputReceipt {
    return this.#receipt;
  }

  matches(snapshot: NativeEvidenceSnapshot): boolean {
    return this.#current.deref() === snapshot;
  }

  read(): NativeEvidenceSnapshot {
    const current = this.#current.deref();
    if (current !== undefined) return current;
    const facts: NativeDependencyFact[] | undefined =
      this.#facts === undefined ? undefined : [];
    const snapshot = this.#decode(facts);
    if (facts !== undefined) this.#facts!.set(snapshot, facts);
    this.#current = new WeakRef(snapshot);
    return snapshot;
  }

  projectFacts(shouldReadTransient?: true): {
    snapshot: NativeEvidenceSnapshot;
    facts: readonly NativeDependencyFact[];
  } {
    const current = shouldReadTransient ? this.#current.deref() : this.read();
    if (current)
      return { snapshot: current, facts: this.#facts!.get(current)! };
    const facts: NativeDependencyFact[] = [];
    return { snapshot: this.#decode(facts), facts };
  }

  readTransient(): NativeEvidenceSnapshot {
    return this.#current.deref() ?? this.#decode();
  }
}

export function archivedNativeAnalysisEntry(
  archive: ArchivedNativeSnapshot,
  collection: NativeCollectionStatus,
  snapshot: NativeEvidenceSnapshot,
): NativeAnalysisEvidence {
  const entry = createEntry(
    {
      data: archive,
      contexts: archive.contexts,
      coverage: snapshot.coverage,
      coverageIndexes: snapshot.coverageIndexes,
      receipt: archive.inputReceipt,
      compilationCheckConfigs: compilationCheckConfigs(snapshot),
      requestContexts: new Set(
        snapshot.requests.map((request) => request.consumerContextId),
      ),
    },
    collection,
  );
  entries.set(snapshot, entry);
  if (workflowMode() !== 'legacy') bindEvidenceEntry(entry, snapshot);
  return entry;
}

/**
 * Keep identities borrowed by other frozen rows and by the Native file memo.
 */
function sharedProofAliases(
  snapshot: NativeEvidenceSnapshot,
  pageAnchors: readonly unknown[],
  facts?: readonly NativeDependencyFact[],
): object[] {
  const outside = new WeakSet<object>();
  function mark(value: unknown): void {
    if (
      value === null ||
      typeof value !== 'object' ||
      value === snapshot ||
      !Object.isFrozen(value) ||
      outside.has(value)
    )
      return;
    outside.add(value);
    for (const key of Object.keys(value))
      mark(Object.getOwnPropertyDescriptor(value, key)?.value);
  }
  for (const value of pageAnchors) mark(value);
  for (const request of snapshot.requests) {
    mark(request.sourceFile);
    if (request.entry.kind === 'source') mark(request.entry.file);
  }
  for (const resolution of snapshot.resolutions) mark(resolution.target);
  const visited = new WeakSet<object>();
  const aliases: object[] = [];
  function collect(value: unknown): void {
    if (
      value === null ||
      typeof value !== 'object' ||
      !Object.isFrozen(value) ||
      visited.has(value)
    )
      return;
    visited.add(value);
    if (outside.has(value)) aliases.push(value);
    else for (const item of Object.values(value)) collect(item);
  }
  // These three arrays already travel with their original objects.
  for (const [name, section] of Object.entries(snapshot))
    if (!['contexts', 'coverage', 'coverageIndexes'].includes(name))
      collect(section);
  if (facts !== undefined) for (const fact of facts) collect(fact);
  return aliases;
}

function createEntry(
  payload: NativeAnalysisPayload,
  collection: NativeCollectionStatus,
): NativeAnalysisEvidence {
  let projection: NativeReferenceProjection | undefined;
  const entry: NativeAnalysisEvidence = {
    get snapshot() {
      if (
        Buffer.isBuffer(payload.data) ||
        payload.data instanceof ArchivedNativeSnapshot
      ) {
        const snapshot = readPackedSnapshot(payload, payload.data);
        entries.set(snapshot, entry);
        payload.data = snapshot;
      }
      return payload.data;
    },
    collection,
    get referenceProjection() {
      return (projection ??= projectNativeReferences(entry.snapshot));
    },
  };
  payloads.set(entry, payload);
  return entry;
}

function readPackedSnapshot(
  payload: NativeAnalysisPayload,
  data: Buffer | ArchivedNativeSnapshot,
): NativeEvidenceSnapshot {
  if (data instanceof ArchivedNativeSnapshot) return data.read();
  const snapshot = unpackSnapshot(payload, data);
  recordNativeContextInputReceipt(snapshot, payload.receipt);
  return snapshot;
}

function unpackSnapshot(
  payload: NativeSnapshotBindings,
  bytes: Buffer,
  restoredFacts?: NativeDependencyFact[],
): NativeEvidenceSnapshot {
  const {
    snapshot,
    emptyNativeList: decodedEmpty,
    aliases,
    facts,
  } = deserialize(inflateRawSync(bytes)) as {
    snapshot: NativeEvidenceSnapshot;
    emptyNativeList: object;
    aliases?: object[];
    facts?: NativeDependencyFact[];
  };
  const shared = new WeakMap<object, object>([[decodedEmpty, emptyNativeList]]);
  retainDecodedAliases(snapshot.contexts, payload.contexts, shared);
  retainDecodedAliases(snapshot.coverage, payload.coverage, shared);
  const decodedAliases = aliases?.entries() ?? [];
  for (const [index, alias] of decodedAliases)
    retainDecodedAliases(alias, payload.aliases?.[index], shared);
  const published = publishDecoded(
    { ...snapshot, coverageIndexes: payload.coverageIndexes },
    shared,
  );
  if (restoredFacts !== undefined && facts !== undefined)
    for (const fact of facts) {
      const originalEvidence = fact.nativeEvidence;
      if (originalEvidence !== undefined)
        fact.nativeEvidence = publishDecoded(originalEvidence, shared);
      restoredFacts.push(restoreArchivedFact(fact, shared));
    }
  return published;
}

function retainDecodedAliases(
  decoded: unknown,
  original: unknown,
  shared: WeakMap<object, object>,
): void {
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    typeof original !== 'object' ||
    original === null ||
    shared.has(decoded)
  )
    return;
  shared.set(decoded, original);
  const fields = original as Readonly<Record<string, unknown>>;
  for (const [key, value] of Object.entries(decoded))
    retainDecodedAliases(value, fields[key], shared);
}

/**
 * Publish decoded leaves once so aliases inside the proof keep their identity.
 */
function publishDecoded<T>(value: T, shared: WeakMap<object, object>): T {
  if (
    value === null ||
    typeof value !== 'object' ||
    isPublishedNativeData(value)
  )
    return value;
  const prior = shared.get(value);
  if (prior !== undefined) return prior as T;
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields))
    fields[key] = publishDecoded(fields[key], shared);
  const published = freezeNativeData(value);
  shared.set(value, published);
  return published;
}

export function isSameNativeAnalysisSnapshot(
  entry: NativeAnalysisEvidence,
  snapshot: NativeEvidenceSnapshot,
): boolean {
  const payload = payloads.get(entry);
  return payload === undefined
    ? entry.snapshot === snapshot
    : entries.get(snapshot) === entry ||
        (payload.data instanceof ArchivedNativeSnapshot &&
          payload.data.matches(snapshot));
}

export function nativeAnalysisContexts(
  entry: NativeAnalysisEvidence,
): NativeEvidenceSnapshot['contexts'] {
  return payloads.get(entry)?.contexts ?? entry.snapshot.contexts;
}

export function nativeAnalysisInputReceipt(
  entry: NativeAnalysisEvidence,
): NativeContextInputReceipt | undefined {
  return workflowMode() === 'active'
    ? issuedInputReceipt(entry)
    : (payloads.get(entry)?.receipt ??
        nativeContextInputReceipt(entry.snapshot));
}

export function requiresNativeObligationCheck(
  entry: NativeAnalysisEvidence,
  configs: ReadonlySet<string>,
): boolean {
  const payload = payloads.get(entry);
  return (
    payload === undefined ||
    payload.compilationCheckConfigs
      .values()
      .some((config) => configs.has(config))
  );
}

export function canContainNativeRequests(
  entry: NativeAnalysisEvidence,
  hasContext: (id: string) => boolean,
): boolean {
  const payload = payloads.get(entry);
  return (
    payload === undefined || payload.requestContexts.values().some(hasContext)
  );
}

type PageQueries = ReturnType<typeof nativePageQueries>;
type Projection = ReturnType<PageQueries[keyof PageQueries]>;

function singlePage<Arguments extends unknown[], Result extends Projection>(
  purpose: EvidencePurpose,
  select: (queries: PageQueries) => (...parameters: Arguments) => Result,
) {
  return (entry: NativeAnalysisEvidence, ...parameters: Arguments): Result => {
    let result!: Result;
    withEntryEvidence(entry, purpose, () => {
      result = select(queryNativeEvidence(entry))(...parameters);
      return true;
    });
    return result;
  };
}

type NativeQueries = {
  readonly [Key in keyof PageQueries]: (
    entry: NativeAnalysisEvidence,
    ...parameters: Parameters<PageQueries[Key]>
  ) => ReturnType<PageQueries[Key]>;
};

export const nativeQueries: NativeQueries = Object.freeze({
  assess: singlePage('candidate', (queries) => queries.assess),
  hasObligations: singlePage('execution', (queries) => queries.hasObligations),
  hasObservedPartition: singlePage(
    'source',
    (queries) => queries.hasObservedPartition,
  ),
  inactiveRequests: singlePage(
    'candidate',
    (queries) => queries.inactiveRequests,
  ),
  inactiveObligations: singlePage(
    'source',
    (queries) => queries.inactiveObligations,
  ),
  moduleRequests: singlePage('projection', (queries) => queries.moduleRequests),
  plainModules: singlePage('projection', (queries) => queries.plainModules),
  declarationInputs: singlePage(
    'projection',
    (queries) => queries.declarationInputs,
  ),
  incrementalInputs: singlePage(
    'execution',
    (queries) => queries.incrementalInputs,
  ),
  unresolvedRequests: singlePage(
    'execution',
    (queries) => queries.unresolvedRequests,
  ),
});

export function queryNativeEvidence(
  entry: NativeAnalysisEvidence,
): PageQueries {
  const check = guardEvidenceQuery(entry);
  const reference = new WeakRef(entry);
  return nativePageQueries((purpose) => {
    const current = reference.deref();
    if (current === undefined) throw new Error('Expired evidence entry.');
    check(current, purpose);
    return readNativeAnalysisSnapshot(current);
  });
}

function readNativeAnalysisSnapshot(
  entry: NativeAnalysisEvidence,
): NativeEvidenceSnapshot {
  const payload = payloads.get(entry);
  if (payload === undefined) return entry.snapshot;
  const data = payload.data;
  if (data instanceof ArchivedNativeSnapshot) return data.readTransient();
  return Buffer.isBuffer(data) ? unpackSnapshot(payload, data) : data;
}
