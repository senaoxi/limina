import { workflowMode } from '#utils/workflow-mode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { isPublishedNativeData } from '../../domain/analysis/native-evidence-freeze';
import { nativeContextInputReceipt } from '../analysis-cache/native-context-input-receipt';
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
  readonly token: object;
  readonly getter?: () => NativeEvidenceSnapshot;
  readonly receipt: ReturnType<typeof nativeContextInputReceipt>;
}

const tokens = new WeakMap<NativeEvidenceSnapshot, object>();
const bindings = new WeakMap<NativeAnalysisEvidence, EntryBinding>();

function identity(snapshot: NativeEvidenceSnapshot): object {
  let token = tokens.get(snapshot);
  if (token === undefined) {
    token = {};
    tokens.set(snapshot, token);
  }
  return token;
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
  if (binding === undefined) throw new Error('Unbound Native input receipt.');
  return binding.receipt;
}

interface LocalRead {
  readonly purpose: EvidencePurpose;
  readonly tokens: ReadonlySet<object>;
  readonly isCurrent: () => boolean;
}

const local = new AsyncLocalStorage<LocalRead>();

function assertSynchronousResult(value: unknown): void {
  if (value !== true) throw new Error('Invalid evidence result.');
}

export function withEntryEvidence(
  entry: NativeAnalysisEvidence,
  purpose: EvidencePurpose,
  isValid: () => boolean,
): void {
  if (workflowMode() !== 'active' || local.getStore() !== undefined) {
    assertSynchronousResult(isValid());
    return;
  }
  const binding = currentBinding(entry);
  if (binding === undefined) throw new Error('Unbound Native analysis entry.');
  let isCurrent = true;
  const scope: LocalRead = {
    tokens: new Set([binding.token]),
    purpose,
    isCurrent: () => isCurrent,
  };
  try {
    assertSynchronousResult(local.run(scope, isValid));
    if (currentBinding(entry) !== binding)
      throw new Error('Invalid evidence result.');
  } finally {
    isCurrent = false;
  }
}

export function guardEvidenceQuery(
  entry: NativeAnalysisEvidence,
): (current: NativeAnalysisEvidence, purpose: EvidencePurpose) => void {
  const scope = local.getStore();
  const issued = bindings.get(entry);
  if (
    workflowMode() === 'active' &&
    (issued === undefined || scope === undefined)
  )
    throw new Error(
      'Unbound Native evidence query outside the reserved scope.',
    );
  let isUsed = false;
  return (current: NativeAnalysisEvidence, purpose: EvidencePurpose): void => {
    if (isUsed) throw new Error('Expired evidence query.');
    isUsed = true;
    if (
      scope !== local.getStore() ||
      (scope !== undefined &&
        (issued === undefined ||
          scope.purpose !== purpose ||
          !scope.isCurrent() ||
          !scope.tokens.has(issued.token)))
    )
      throw new Error('Evidence outside the reserved scope.');
    if (currentBinding(current) !== issued)
      throw new Error('Evidence entry changed after binding.');
  };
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
  const bytes = serialize({
    ...snapshot,
    coverageIndexes: snapshot.coverageIndexes.map(
      ({ universe, inputVersion }) => [
        universe.id,
        universe.revision,
        inputVersion,
      ],
    ),
  });
  return {
    endpoint: context.inputs.config,
    contextId: context.id,
    digest: createHash('sha256').update(bytes).digest('hex'),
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
  readonly pages: ReadonlySet<EvidencePage>;
  readonly signal?: AbortSignal;
  borrowed: boolean;
}

export class EvidenceReader {
  readonly #pages = new WeakMap<EvidencePage, object>();
  #reservation?: Reservation;
  #tail: Promise<void> = Promise.resolve();

  #release(lease: ReservedEvidenceLease): void {
    const current = this.#reservation;
    if (current?.lease !== lease) return;
    current.signal?.removeEventListener('abort', lease.release);
    this.#reservation = undefined;
  }

  isBound(page: EvidencePage, entry: NativeAnalysisEvidence): boolean {
    const binding = currentBinding(entry);
    return binding !== undefined && this.#pages.get(page) === binding.token;
  }

  identifies(page: EvidencePage, snapshot: NativeEvidenceSnapshot): boolean {
    const token = this.#pages.get(page);
    return token !== undefined && token === tokens.get(snapshot);
  }

  register(workId: string, snapshot: NativeEvidenceSnapshot): EvidencePage {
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
    this.#reservation = {
      lease,
      pages,
      signal: request.signal,
      borrowed: false,
    };
    request.signal?.addEventListener('abort', lease.release, { once: true });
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
      purpose: lease.purpose,
      tokens: new Set(
        current.pages.values().map((page) => this.#pages.get(page)!),
      ),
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
    }
  }
}
