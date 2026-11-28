import type { ExecutionInputScope } from '../../core/analysis-cache/execution-inputs';

export interface Reservation {
  reads: ExecutionInputScope;
  writes: ReadonlySet<string>;
}

export async function resolveOutputs(
  outputs: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>),
): Promise<ReadonlySet<string>> {
  return typeof outputs === 'function' ? await outputs() : outputs;
}

export function hasConflict(
  active: Reservation,
  pending: Reservation,
): boolean {
  return (
    pending.reads.hasAffectedOutput(active.writes) ||
    active.reads.hasAffectedOutput(pending.writes) ||
    !pending.writes.isDisjointFrom(active.writes)
  );
}
