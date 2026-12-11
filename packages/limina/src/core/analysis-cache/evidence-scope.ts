import type { EvidenceReservation } from '#utils/evidence-budget';
import { workflowMode } from '#utils/workflow-mode';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EvidenceSpool } from './evidence-spool';

interface SharedSpool {
  readonly spool: EvidenceSpool;
  readonly reservations: Set<EvidenceReservation>;
  owners: number;
}

const current = new AsyncLocalStorage<SharedSpool>();
const providers = new WeakMap<object, EvidenceScope>();

export function currentEvidenceSpool(): EvidenceSpool | undefined {
  return current.getStore()?.spool;
}

export function retainEvidenceReservation(budget: EvidenceReservation): {
  readonly isHeld: boolean;
  release(): void;
} {
  const shared = current.getStore();
  const reservations = shared?.owners ? shared.reservations : undefined;
  if (reservations) reservations.add(budget);
  else budget.release();
  return {
    get isHeld() {
      return reservations?.has(budget) ?? false;
    },
    release() {
      reservations?.delete(budget);
      budget.release();
    },
  };
}

export class EvidenceScope {
  readonly #shared: SharedSpool | undefined;
  #closed = false;

  constructor(shouldInherit = false) {
    if (workflowMode() !== 'active') return;
    const inherited = shouldInherit ? current.getStore() : undefined;
    this.#shared = inherited ?? {
      spool: new EvidenceSpool(),
      reservations: new Set(),
      owners: 0,
    };
    this.#shared.owners++;
  }

  run<T>(operation: () => T): T {
    if (this.#closed) throw new Error('The evidence scope is closed.');
    const shared = this.#shared;
    return shared === undefined || current.getStore() === shared
      ? operation()
      : current.run(shared, operation);
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    const shared = this.#shared;
    if (shared === undefined || --shared.owners !== 0) return;
    for (const budget of shared.reservations) budget.release();
    shared.reservations.clear();
    shared.spool.dispose();
  }
}

export function attachProjectEvidence(
  owner: object,
  hasExternalCache: boolean,
): void {
  if (
    workflowMode() !== 'active' ||
    (hasExternalCache && current.getStore() === undefined)
  )
    return;
  providers.set(owner, new EvidenceScope(hasExternalCache));
}

export function closeProjectEvidence(owner: object): void {
  providers.get(owner)?.dispose();
}

export function withProjectEvidence<T>(owner: object, operation: () => T): T {
  const scope = providers.get(owner);
  return scope === undefined ? operation() : scope.run(operation);
}
