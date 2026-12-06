import { workflowMode } from '#utils/workflow-mode';
import type { NativeCollectionStatus } from '../../domain/analysis/native-collection';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { NATIVE_EVIDENCE_VERSION } from '../../domain/analysis/native-evidence';
import {
  emptyNativeList,
  isPublishedNativeData,
} from '../../domain/analysis/native-evidence-freeze';
import { summarizeCompilationObligation } from '../../domain/analysis/native-obligation';
import {
  type NativeReferenceProjection,
  projectNativeReferences,
} from '../../domain/analysis/native-reference-projection';
import {
  compressedEvidencePage,
  type CompressedEvidencePage,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import {
  type NativeContextInputReceipt,
  nativeContextInputReceipt,
  preserveNativeContextInputReceipt,
  recordNativeContextInputReceipt,
} from '../analysis-cache/native-context-input-receipt';
import type { NativeDependencyFact } from '../typescript-semantic/dependency-fact';
import {
  assertIndexCurrent,
  bindEvidenceEntry,
  bindEvidenceStorage,
  evidencePurpose,
  guardEvidenceQuery,
  issuedInputReceipt,
} from './evidence-reader';
import type {
  LegacyNativeAnalysisEvidence,
  NativeAnalysisEvidence,
} from './native-analysis-evidence';
import { NativeAnalysisIndex } from './native-analysis-index';
import { publishDecoded, restoreArchivedFact } from './native-archive-facts';
import { nativePageQueries } from './native-evidence-queries';
import { isModuleProjectionChannel } from './native-module-requests';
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
  readonly coverage: WeakRef<NativeEvidenceSnapshot['coverage']>;
  readonly coverageIndexes: NativeEvidenceSnapshot['coverageIndexes'];
  readonly aliases?: readonly WeakRef<object>[];
}

interface NativeAnalysisPayload extends NativeSnapshotBindings {
  data:
    | CompressedEvidencePage
    | NativeEvidenceSnapshot
    | ArchivedNativeSnapshot;
  readonly receipt: NativeContextInputReceipt;
  readonly compilationCheckConfigs: ReadonlySet<string>;
  readonly requestContexts: ReadonlySet<string>;
  readonly moduleProjectionContexts: ReadonlySet<string>;
}

const payloads = new WeakMap<NativeAnalysisEvidence, NativeAnalysisPayload>();
const entries = new WeakMap<NativeEvidenceSnapshot, NativeAnalysisEvidence>();

const resident = new WeakMap<NativeAnalysisEvidence, NativeEvidenceSnapshot>();

export function residentNativeAnalysisEntry(
  snapshot: NativeEvidenceSnapshot,
  collection: NativeCollectionStatus,
): NativeAnalysisEvidence {
  const entry = Object.freeze({ contexts: snapshot.contexts, collection });
  resident.set(entry, snapshot);
  indexNativeEntry(entry, snapshot);
  return entry;
}

export function residentSourceSlots(
  entries: readonly NativeAnalysisEvidence[],
): WeakMap<NativeEvidenceSnapshot, number[]> {
  const positions = new WeakMap<NativeEvidenceSnapshot, number[]>();
  for (const [index, entry] of entries.entries()) {
    const proof =
      resident.get(entry) ??
      (Object.getOwnPropertyDescriptor(entry, 'snapshot')?.value as
        | NativeEvidenceSnapshot
        | undefined);
    if (proof === undefined) continue;
    const slots = positions.get(proof) ?? [];
    slots.push(index);
    positions.set(proof, slots);
  }
  return positions;
}

function compilationCheckConfigs(
  snapshot: NativeEvidenceSnapshot,
): Set<string> {
  const configs = new Set<string>();
  for (const obligation of snapshot.obligations)
    if (summarizeCompilationObligation(obligation) !== 'not-required')
      configs.add(obligation.consumerConfigId);
  return configs;
}

function requestContextMetadata(
  snapshot: NativeEvidenceSnapshot,
): Pick<NativeAnalysisPayload, 'requestContexts' | 'moduleProjectionContexts'> {
  const requestContexts = new Set<string>();
  const moduleProjectionContexts = new Set<string>();
  for (const request of snapshot.requests) {
    requestContexts.add(request.consumerContextId);
    if (
      request.sourceFile !== null &&
      isModuleProjectionChannel(request.channel)
    )
      moduleProjectionContexts.add(request.consumerContextId);
  }
  return { requestContexts, moduleProjectionContexts };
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
  bindEvidenceStorage(snapshot, bytes);
  const payload: NativeAnalysisPayload = {
    data: bytes,
    contexts: snapshot.contexts,
    coverage: new WeakRef(snapshot.coverage),
    coverageIndexes: snapshot.coverageIndexes,
    receipt,
    compilationCheckConfigs: compilationCheckConfigs(snapshot),
    ...requestContextMetadata(snapshot),
  };
  const entry = createEntry(payload, collection);
  entries.set(snapshot, entry);
  indexNativeEntry(entry, snapshot);
  if (workflowMode() !== 'legacy') bindEvidenceEntry(entry, snapshot);
  return entry;
}

function packSnapshot(
  snapshot: NativeEvidenceSnapshot,
  aliases?: readonly object[],
  facts?: readonly NativeDependencyFact[],
): CompressedEvidencePage | undefined {
  try {
    return compressedEvidencePage({
      snapshot: { ...snapshot, coverageIndexes: null },
      emptyNativeList,
      facts,
      ...(aliases !== undefined && { aliases }),
    });
  } catch (error) {
    if (workflowMode() === 'active') throw error;
    return undefined;
  }
}

const weakAliases = new WeakMap<object, WeakRef<object>>();

function weakAlias(value: object): WeakRef<object> {
  let reference = weakAliases.get(value);
  if (reference === undefined) {
    reference = new WeakRef(value);
    weakAliases.set(value, reference);
  }
  return reference;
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
  readonly #compressed: CompressedEvidencePage;

  private constructor(
    snapshot: NativeEvidenceSnapshot,
    aliases: readonly object[],
    receipt: NativeContextInputReceipt,
    compressed: CompressedEvidencePage,
    facts?: readonly NativeDependencyFact[],
  ) {
    if (facts !== undefined) this.#facts = new WeakMap([[snapshot, facts]]);
    this.#current = new WeakRef(snapshot);
    this.#bindings = {
      contexts: snapshot.contexts,
      coverage: new WeakRef(snapshot.coverage),
      coverageIndexes: snapshot.coverageIndexes,
      aliases: aliases.map(weakAlias),
    };
    this.#receipt = receipt;
    this.#compressed = compressed;
    bindEvidenceStorage(snapshot, compressed);
  }

  #decode(facts?: NativeDependencyFact[]): NativeEvidenceSnapshot {
    const snapshot = unpackSnapshot(this.#bindings, this.#compressed, facts);
    preserveNativeContextInputReceipt(snapshot, this.#receipt);
    bindEvidenceStorage(snapshot, this.#compressed);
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
      coverage: new WeakRef(snapshot.coverage),
      coverageIndexes: snapshot.coverageIndexes,
      receipt: archive.inputReceipt,
      compilationCheckConfigs: compilationCheckConfigs(snapshot),
      ...requestContextMetadata(snapshot),
    },
    collection,
  );
  entries.set(snapshot, entry);
  indexNativeEntry(entry, snapshot);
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
  if (workflowMode() === 'active') {
    const handle = Object.freeze({ contexts: payload.contexts, collection });
    payloads.set(handle, payload);
    return handle;
  }
  let projection: NativeReferenceProjection | undefined;
  const entry: LegacyNativeAnalysisEvidence = {
    get snapshot() {
      if (
        'bytes' in payload.data ||
        payload.data instanceof ArchivedNativeSnapshot
      ) {
        const snapshot = readPackedSnapshot(payload, payload.data);
        entries.set(snapshot, entry);
        indexNativeEntry(entry, snapshot);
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
  data: CompressedEvidencePage | ArchivedNativeSnapshot,
): NativeEvidenceSnapshot {
  if (data instanceof ArchivedNativeSnapshot) return data.read();
  const snapshot = unpackSnapshot(payload, data);
  recordNativeContextInputReceipt(snapshot, payload.receipt);
  return snapshot;
}

function unpackSnapshot(
  payload: NativeSnapshotBindings,
  page: CompressedEvidencePage,
  restoredFacts?: NativeDependencyFact[],
): NativeEvidenceSnapshot {
  const {
    snapshot,
    emptyNativeList: decodedEmpty,
    aliases,
    facts,
  } = decodeEvidencePage<{
    snapshot: NativeEvidenceSnapshot;
    emptyNativeList: object;
    aliases?: object[];
    facts?: NativeDependencyFact[];
  }>(page);
  const shared = new WeakMap<object, object>([[decodedEmpty, emptyNativeList]]);
  retainDecodedAliases(snapshot.contexts, payload.contexts, shared);
  retainDecodedAliases(snapshot.coverage, payload.coverage.deref(), shared);
  const decodedAliases = aliases?.entries() ?? [];
  for (const [index, alias] of decodedAliases)
    retainDecodedAliases(alias, payload.aliases?.[index]?.deref(), shared);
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

export function isSameNativeAnalysisSnapshot(
  entry: NativeAnalysisEvidence,
  snapshot: NativeEvidenceSnapshot,
): boolean {
  const payload = payloads.get(entry);
  return payload === undefined
    ? ('snapshot' in entry ? entry.snapshot : resident.get(entry)) === snapshot
    : entries.get(snapshot) === entry ||
        (payload.data instanceof ArchivedNativeSnapshot &&
          payload.data.matches(snapshot));
}

export function nativeAnalysisContexts(
  entry: NativeAnalysisEvidence,
): NativeEvidenceSnapshot['contexts'] {
  return 'contexts' in entry
    ? entry.contexts
    : (payloads.get(entry)?.contexts ?? entry.snapshot.contexts);
}

export function nativeAnalysisInputReceipt(
  entry: NativeAnalysisEvidence,
): NativeContextInputReceipt | undefined {
  return workflowMode() === 'active'
    ? issuedInputReceipt(entry)
    : (payloads.get(entry)?.receipt ?? issuedInputReceipt(entry));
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

export function canContainModuleProjectionInputs(
  entry: NativeAnalysisEvidence,
  contextId: string,
): boolean {
  return payloads.get(entry)?.moduleProjectionContexts.has(contextId) ?? true;
}

type PageQueries = ReturnType<typeof nativePageQueries>;
type NativeQueries = {
  readonly [Key in keyof PageQueries]: (
    entry: NativeAnalysisEvidence,
    ...parameters: Parameters<PageQueries[Key]>
  ) => ReturnType<PageQueries[Key]>;
};

const indexes = new WeakMap<NativeAnalysisEvidence, NativeAnalysisIndex>();
const issuedIndexes = new WeakMap<
  NativeEvidenceSnapshot,
  NativeAnalysisIndex
>();

function indexNativeEntry(
  entry: NativeAnalysisEvidence,
  snapshot: NativeEvidenceSnapshot,
): void {
  if (workflowMode() !== 'active') return;
  let index = issuedIndexes.get(snapshot);
  if (!index) {
    index = new NativeAnalysisIndex(snapshot);
    issuedIndexes.set(snapshot, index);
  }
  indexes.set(entry, index);
}

function indexed(entry: NativeAnalysisEvidence) {
  if (workflowMode() !== 'active' || evidencePurpose() !== undefined)
    return queryNativeEvidence(entry);
  assertIndexCurrent(entry);
  const index = indexes.get(entry);
  if (!index) throw new Error('Missing Native analysis index.');
  return index;
}

// The synchronous inference and Checker planning passes cannot open a page.
export const nativeSummary: Pick<NativeQueries, keyof NativeAnalysisIndex> =
  Object.freeze({
    failureDetails: (entry) => indexed(entry).failureDetails(),
    hasObservedPartition: (entry) => indexed(entry).hasObservedPartition(),
    hasObligations: (entry, configs) => indexed(entry).hasObligations(configs),
    inactiveObligations: (entry, ids) =>
      indexed(entry).inactiveObligations(ids),
    incrementalInputs: (entry, context) =>
      indexed(entry).incrementalInputs(context),
    unresolvedRequests: (entry, contexts) =>
      indexed(entry).unresolvedRequests(contexts),
    assess: (entry, candidate, result) =>
      indexed(entry).assess(candidate, result),
  });

export const nativeQueries: Pick<
  NativeQueries,
  | 'hasObservedPartition'
  | 'inactiveRequests'
  | 'incrementalInputs'
  | 'moduleRequests'
  | 'plainModules'
  | 'declarationInputs'
> = Object.freeze({
  hasObservedPartition: (entry) =>
    queryNativeEvidence(entry).hasObservedPartition(),
  inactiveRequests: (entry, ids) =>
    queryNativeEvidence(entry).inactiveRequests(ids),
  incrementalInputs: (entry, context) =>
    queryNativeEvidence(entry).incrementalInputs(context),
  moduleRequests: (entry, context, inactive) =>
    queryNativeEvidence(entry).moduleRequests(context, inactive),
  plainModules: (entry, roots, options, inactive) =>
    queryNativeEvidence(entry).plainModules(roots, options, inactive),
  declarationInputs: (entry, seeds) =>
    queryNativeEvidence(entry).declarationInputs(seeds),
});

const decoded = new WeakMap<
  object,
  { entry: NativeAnalysisEvidence; snapshot: NativeEvidenceSnapshot }
>();

export function queryNativeEvidence(
  entry: NativeAnalysisEvidence,
): PageQueries {
  const check = guardEvidenceQuery(entry);
  const reference = new WeakRef(entry);
  return nativePageQueries(
    (purpose) => {
      const current = reference.deref();
      if (current === undefined) throw new Error('Expired evidence entry.');
      const lease = check(current, purpose);
      const previous = lease === undefined ? undefined : decoded.get(lease);
      if (previous?.entry === current) return previous.snapshot;
      const snapshot = readNativeAnalysisSnapshot(current);
      if (lease !== undefined) decoded.set(lease, { entry: current, snapshot });
      return snapshot;
    },
    evidencePurpose() === 'execution' ? 'execution' : 'candidate',
  );
}

function readNativeAnalysisSnapshot(
  entry: NativeAnalysisEvidence,
): NativeEvidenceSnapshot {
  const payload = payloads.get(entry);
  if (payload === undefined) {
    const snapshot = resident.get(entry);
    if (snapshot !== undefined) return snapshot;
    if (workflowMode() !== 'active' && 'snapshot' in entry)
      return entry.snapshot;
    throw new Error('Unbound Native evidence entry.');
  }
  const data = payload.data;
  if (data instanceof ArchivedNativeSnapshot) return data.readTransient();
  return 'bytes' in data ? unpackSnapshot(payload, data) : data;
}
