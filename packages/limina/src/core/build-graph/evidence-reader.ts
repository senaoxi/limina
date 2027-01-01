import { reserveEvidenceBytes } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import {
  type CompressedEvidencePage,
  compressedEvidencePage,
  decodeEvidencePage,
} from '../analysis-cache/compressed-evidence-page';
import { serializeEvidence } from '../analysis-cache/evidence-encoding';
import type { EvidenceShard } from '../analysis-cache/evidence-spool';
import { nativeContextInputReceipt } from '../analysis-cache/native-context-input-receipt';
import type { StoredSupport } from '../project-dependencies/reference-purpose-index';
import {
  type CollectionGeneration,
  isCollectionCurrent,
} from './collection-generation';
import type { NativeAnalysisEvidence } from './native-analysis-evidence';

interface PageIdentity {
  readonly endpoint: string;
  readonly contextId: string;
  readonly digest: string;
  readonly requestCount: number;
  readonly obligationCount: number;
}

export interface EvidencePage extends PageIdentity {
  readonly workId: string;
}

export type EvidencePurpose =
  | 'source'
  | 'candidate'
  | 'execution'
  | 'projection';

export interface ReservedEvidenceLease {
  readonly purpose: EvidencePurpose;
  release(): void;
}

interface EvidenceView {
  matches(page: EvidencePage, entry: NativeAnalysisEvidence): boolean;
}

interface EntryBinding {
  owner?: CollectionGeneration;
  readonly token: object;
  readonly getter?: () => NativeEvidenceSnapshot;
  readonly receipt: ReturnType<typeof nativeContextInputReceipt>;
}

const tokens = new WeakMap<NativeEvidenceSnapshot, object>();
const bindings = new WeakMap<NativeAnalysisEvidence, EntryBinding>();
const storage = new WeakMap<object, CompressedEvidencePage>();

export function bindEvidenceOwner(
  entry: NativeAnalysisEvidence,
  owner: CollectionGeneration,
): void {
  const binding = bindings.get(entry);
  if (!binding) throw new Error('Unbound Native analysis entry.');
  if (binding.owner !== undefined && binding.owner !== owner)
    throw new Error('Native analysis entry belongs to another collection.');
  binding.owner = owner;
}

function assertOpen(owner: CollectionGeneration | undefined): void {
  if (owner && !isCollectionCurrent(owner))
    throw new Error('Task input view changed. Evidence collection is retired.');
}

function identity(snapshot: NativeEvidenceSnapshot): object {
  let token = tokens.get(snapshot);
  if (token === undefined) {
    token = {};
    tokens.set(snapshot, token);
  }
  return token;
}

export function bindEvidenceStorage(
  snapshot: NativeEvidenceSnapshot,
  page: CompressedEvidencePage,
): void {
  if (workflowMode() !== 'active' || Buffer.isBuffer(page.bytes)) return;
  const token = identity(snapshot);
  if (!storage.has(token)) storage.set(token, page);
}

function reserveStorage(
  tokens: ReadonlySet<object>,
  purpose: EvidencePurpose,
): () => void {
  const shards = new Set<EvidenceShard>();
  let size = 0;
  for (const token of tokens) {
    const page = storage.get(token);
    if (
      page === undefined ||
      Buffer.isBuffer(page.bytes) ||
      shards.has(page.bytes)
    )
      continue;
    shards.add(page.bytes);
    size =
      purpose === 'projection'
        ? size + page.expandedLength
        : Math.max(size, page.expandedLength);
  }
  const releases: (() => void)[] = [];
  const reservation = reserveEvidenceBytes('borrow', size + 128 * tokens.size);
  const release = () => {
    try {
      for (const close of releases) close();
    } finally {
      reservation.release();
    }
  };
  try {
    for (const shard of shards) {
      releases.push(shard.borrow());
      shard.verify();
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function bindEvidenceEntry(
  entry: NativeAnalysisEvidence,
  snapshot: NativeEvidenceSnapshot,
): void {
  if (bindings.has(entry)) return;
  bindings.set(entry, {
    token: identity(snapshot),
    getter: Object.getOwnPropertyDescriptor(entry, 'snapshot')?.get,
    receipt: nativeContextInputReceipt(snapshot),
  });
}

function currentBinding(
  entry: NativeAnalysisEvidence,
): EntryBinding | undefined {
  const binding = bindings.get(entry);
  if (binding === undefined) return undefined;
  if ('contexts' in entry) return Object.isFrozen(entry) ? binding : undefined;
  const property = Object.getOwnPropertyDescriptor(entry, 'snapshot');
  if (binding.getter !== undefined)
    return property?.get === binding.getter ? binding : undefined;
  const snapshot = property?.value as NativeEvidenceSnapshot | undefined;
  return snapshot !== undefined && tokens.get(snapshot) === binding.token
    ? binding
    : undefined;
}

export function issuedInputReceipt(
  entry: NativeAnalysisEvidence,
): ReturnType<typeof nativeContextInputReceipt> {
  const binding = currentBinding(entry);
  if (binding === undefined) {
    if (workflowMode() !== 'active' && 'snapshot' in entry)
      return nativeContextInputReceipt(entry.snapshot);
    throw new Error('Unbound Native input receipt.');
  }
  return binding.receipt;
}

interface LocalRead {
  slot?: object;
  readonly owner?: CollectionGeneration;
  readonly purpose: EvidencePurpose;
  readonly tokens: ReadonlySet<object>;
  readonly isCurrent: () => boolean;
}

const local = new AsyncLocalStorage<LocalRead>();

export function evidencePurpose(): EvidencePurpose | undefined {
  return local.getStore()?.purpose;
}

export function assertIndexCurrent(entry: NativeAnalysisEvidence): void {
  const binding = currentBinding(entry);
  if (!binding) throw new Error('Unbound Native analysis index.');
  assertOpen(binding.owner);
}

// This private shard contains detached support rows, never a Native snapshot.
// Keep the shard and its issuing entry together for every lazy index read.
export function archiveEvidenceSupport(
  entry: NativeAnalysisEvidence,
  support: StoredSupport,
): () => StoredSupport {
  assertIndexCurrent(entry);
  const page = compressedEvidencePage(support);
  return () => {
    assertIndexCurrent(entry);
    const release = Buffer.isBuffer(page.bytes)
      ? undefined
      : page.bytes.borrow();
    try {
      return decodeEvidencePage<StoredSupport>(page);
    } finally {
      release?.();
    }
  };
}

export function guardEvidenceQuery(
  entry: NativeAnalysisEvidence,
): (
  current: NativeAnalysisEvidence,
  purpose: EvidencePurpose,
) => object | undefined {
  const scope = local.getStore();
  const issued = bindings.get(entry);
  if (scope === undefined) assertOpen(issued?.owner);
  if (
    workflowMode() === 'active' &&
    (issued === undefined || scope === undefined)
  )
    throw new Error(
      'Unbound Native evidence query outside the reserved scope.',
    );
  let isUsed = false;
  return (current: NativeAnalysisEvidence, purpose: EvidencePurpose) => {
    if (isUsed) throw new Error('Expired evidence query.');
    isUsed = true;
    if (
      scope !== local.getStore() ||
      (scope !== undefined &&
        (issued === undefined ||
          (issued.owner !== undefined && issued.owner !== scope.owner) ||
          scope.purpose !== purpose ||
          !scope.isCurrent() ||
          !scope.tokens.has(issued.token)))
    )
      throw new Error('Evidence outside the reserved scope.');
    if (currentBinding(current) !== issued)
      throw new Error('Evidence entry changed after binding.');
    return scope?.slot;
  };
}

// Resident records issue a fresh root for each request. Only the byte digest
// can follow the published children. Match every field in serialization order
// and keep no page, binding or strong reference to a prior snapshot.
const pageDigests = new WeakMap<
  NativeEvidenceSnapshot['contexts'],
  { fields: [string, unknown][]; digest: string }
>();

function publishedDigest(snapshot: NativeEvidenceSnapshot): string {
  const previous = pageDigests.get(snapshot.contexts);
  const fields: [string, unknown][] = Object.entries(snapshot);
  if (
    previous &&
    previous.fields.length === fields.length &&
    fields.every(([key, value], index) => {
      const [name, part] = previous.fields[index]!;
      if (key !== name) return false;
      return part instanceof WeakRef
        ? value !== undefined && value === part.deref()
        : Object.is(value, part);
    })
  )
    return previous.digest;
  const bytes = serializeEvidence({
    ...snapshot,
    coverageIndexes: snapshot.coverageIndexes.map(
      ({ universe, inputVersion }) => [
        universe.id,
        universe.revision,
        inputVersion,
      ],
    ),
  });
  const digest = createHash('sha256').update(bytes).digest('hex');
  pageDigests.set(snapshot.contexts, {
    fields: fields.map(([key, value]) => [
      key,
      value !== null && typeof value === 'object' ? new WeakRef(value) : value,
    ]),
    digest,
  });
  return digest;
}

function describe(snapshot: NativeEvidenceSnapshot): PageIdentity {
  const context = snapshot.contexts[0];
  if (
    context === undefined ||
    snapshot.run !== 'completed' ||
    snapshot.contexts.length !== 1 ||
    !isPublishedNativeData(snapshot)
  )
    throw new Error(
      'An evidence page must have one published compiler context.',
    );
  return {
    endpoint: context.inputs.config,
    contextId: context.id,
    digest: publishedDigest(snapshot),
    requestCount: snapshot.requests.length,
    obligationCount: snapshot.obligations.length,
  };
}

interface EvidenceRequest {
  readonly pages: readonly EvidencePage[];
  readonly purpose: EvidencePurpose;
  readonly signal?: AbortSignal;
}

interface Reservation {
  readonly lease: ReservedEvidenceLease;
  readonly tokens: ReadonlySet<object>;
  readonly release?: () => void;
  readonly pages: ReadonlySet<EvidencePage>;
  readonly signal?: AbortSignal;
  borrowed: boolean;
}

export class EvidenceReader {
  readonly #owner?: CollectionGeneration;
  readonly #pages = new WeakMap<EvidencePage, object>();
  #reservation?: Reservation;
  #tail: Promise<void> = Promise.resolve();

  constructor(owner?: CollectionGeneration) {
    this.#owner = owner;
  }

  #release(lease: ReservedEvidenceLease): void {
    const current = this.#reservation;
    if (current?.lease !== lease) return;
    current.signal?.removeEventListener('abort', lease.release);
    this.#reservation = undefined;
    if (!current.borrowed) current.release?.();
  }

  isBound(page: EvidencePage, entry: NativeAnalysisEvidence): boolean {
    const binding = currentBinding(entry);
    return (
      binding !== undefined &&
      (binding.owner === undefined || binding.owner === this.#owner) &&
      this.#pages.get(page) === binding.token
    );
  }

  identifies(page: EvidencePage, snapshot: NativeEvidenceSnapshot): boolean {
    const token = this.#pages.get(page);
    return token !== undefined && token === tokens.get(snapshot);
  }

  register(workId: string, snapshot: NativeEvidenceSnapshot): EvidencePage {
    assertOpen(this.#owner);
    const page = Object.freeze({ workId, ...describe(snapshot) });
    this.#pages.set(page, identity(snapshot));
    return page;
  }

  async verify(
    request: EvidenceRequest,
    isValid: (view: EvidenceView) => boolean,
  ): Promise<boolean> {
    if (this.#reservation?.borrowed)
      throw new Error('Nested evidence reservation.');
    const previous = this.#tail;
    const next = Promise.withResolvers<void>();
    this.#tail = next.promise;
    await previous;
    try {
      const lease = await this.reserveAndVerifyPages(request);
      return this.withSyncEvidence(lease, isValid);
    } finally {
      next.resolve();
    }
  }

  async reserveAndVerifyPages(
    request: EvidenceRequest,
  ): Promise<ReservedEvidenceLease> {
    request.signal?.throwIfAborted();
    assertOpen(this.#owner);
    if (this.#reservation !== undefined)
      throw new Error('Evidence reservation is already active.');
    const pages = new Set(request.pages);
    if (
      pages.size !== request.pages.length ||
      [...pages].some((page) => !this.#pages.has(page))
    )
      throw new Error('Duplicate or unbound evidence page.');
    const lease = Object.freeze({
      purpose: request.purpose,
      release: () => this.#release(lease),
    });
    const tokens = new Set(
      pages.values().map((page) => this.#pages.get(page)!),
    );
    const release =
      workflowMode() === 'active'
        ? reserveStorage(tokens, request.purpose)
        : undefined;
    this.#reservation = {
      lease,
      tokens,
      release,
      pages,
      signal: request.signal,
      borrowed: false,
    };
    request.signal?.addEventListener('abort', lease.release, { once: true });
    if (request.signal?.aborted) {
      lease.release();
      request.signal.throwIfAborted();
    }
    return lease;
  }

  withSyncEvidence(
    lease: ReservedEvidenceLease,
    isValid: (view: EvidenceView) => boolean,
  ): boolean {
    const current = this.#reservation;
    if (current?.lease !== lease || current.borrowed)
      throw new Error('Invalid or nested evidence lease.');
    if (local.getStore() !== undefined) {
      this.#release(lease);
      throw new Error('Nested synchronous evidence consumption.');
    }
    current.borrowed = true;
    const scope: LocalRead = {
      slot: {},
      owner: this.#owner,
      purpose: lease.purpose,
      tokens: current.tokens,
      isCurrent: () => this.#reservation === current,
    };
    try {
      const isAccepted = local.run(
        scope,
        isValid,
        Object.freeze({
          matches: (page: EvidencePage, entry: NativeAnalysisEvidence) => {
            if (this.#reservation?.lease !== lease)
              throw new Error('Expired evidence lease.');
            return (
              this.#reservation.pages.has(page) && this.isBound(page, entry)
            );
          },
        }),
      );
      if (typeof isAccepted !== 'boolean' || this.#reservation !== current)
        throw new Error('Invalid synchronous evidence result.');
      return isAccepted;
    } finally {
      this.#release(lease);
      scope.slot = undefined;
      current.release?.();
    }
  }
}
