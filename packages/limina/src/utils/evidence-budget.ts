import { channel } from 'node:diagnostics_channel';
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';

type EvidenceResource =
  | 'disk'
  | 'program'
  | 'borrow'
  | 'encode'
  | 'decode'
  | 'merge'
  | 'diagnostic'
  | 'buffer'
  | 'process';

export interface EvidenceReservation {
  resize(bytes: number): void;
  release(): void;
}

export class EvidenceBudgetError extends Error {
  override readonly name = 'EvidenceBudgetError';

  constructor(kind: EvidenceResource, bytes: number, available: number) {
    super(
      `Limina ${kind} resource budget exceeded: requested ${bytes} bytes, available ${available} bytes.`,
    );
  }
}

export const EVIDENCE_DISK_BYTES: number = 1024 ** 3;

const usage = channel('limina:evidence-budget');
const key = Symbol.for('limina.evidence-budget.v1');

const CLI_SPOOL_MEMORY_LIMIT = 64 * 1024 * 1024;

function createBudget() {
  const physical = Math.min(
    totalmem(),
    process.constrainedMemory() || Infinity,
  );
  const treeLimit = Math.floor(physical * 0.75);
  return {
    memory: 0,
    disk: 0,
    process: 0,
    spoolBuffered: 0,
    memoryLimit: Math.min(
      treeLimit,
      Math.floor(getHeapStatistics().heap_size_limit * 0.75),
    ),
    diskLimit: EVIDENCE_DISK_BYTES,
    treeLimit,
  };
}

const shared = process as NodeJS.Process & {
  [key]?: ReturnType<typeof createBudget>;
};

export function availableEvidenceMemoryBytes(): number {
  shared[key] ??= createBudget();
  const budget = shared[key];
  return Math.max(
    0,
    Math.min(
      budget.treeLimit - budget.process - budget.memory,
      budget.memoryLimit - budget.memory,
    ),
  );
}

export function residentSnapshotRoom(capturedBytes = 0): number {
  if (capturedBytes < 0) return 0;
  shared[key] ??= createBudget();
  const budget = shared[key];
  const available = availableEvidenceMemoryBytes();
  const ceiling = Math.min(
    budget.memoryLimit / 4,
    budget.diskLimit / 5,
    budget.treeLimit - budget.process,
  );
  return Math.max(0, Math.min(Math.floor(ceiling - budget.memory), available));
}

export function reserveSpoolMemoryBytes(
  bytes: number,
): (() => void) | undefined {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined;
  shared[key] ??= createBudget();
  const budget = shared[key];
  const available = availableEvidenceMemoryBytes();
  const cap = Math.min(
    CLI_SPOOL_MEMORY_LIMIT,
    Math.floor(budget.memoryLimit / 4),
    Math.floor(budget.diskLimit / 5),
  );
  const room = Math.min(cap - budget.spoolBuffered, Math.floor(available / 4));
  if (bytes > room || bytes > available) return undefined;
  const reservation = reserveEvidenceBytes('buffer', bytes);
  budget.spoolBuffered += bytes;
  let isReleased = false;
  return () => {
    if (isReleased) return;
    isReleased = true;
    budget.spoolBuffered -= bytes;
    reservation.release();
  };
}

export function reserveEvidenceBytes(
  kind: EvidenceResource,
  bytes: number,
): EvidenceReservation {
  shared[key] ??= createBudget();
  const budget = shared[key];
  const pool = kind === 'disk' || kind === 'process' ? kind : 'memory';
  let held = 0;
  let isClosed = false;
  const change = (next: number) => {
    if (!Number.isSafeInteger(next) || next < 0)
      throw new RangeError(
        'Evidence reservations require a nonnegative safe byte count.',
      );
    const delta = next - held;
    if (delta > 0) {
      const treeAvailable = budget.treeLimit - budget.process - budget.memory;
      const available =
        pool === 'disk'
          ? budget.diskLimit - budget.disk
          : pool === 'process'
            ? treeAvailable
            : Math.min(treeAvailable, budget.memoryLimit - budget.memory);
      if (delta > available)
        throw new EvidenceBudgetError(kind, next, available + held);
    }
    budget[pool] += delta;
    held = next;
    if (usage.hasSubscribers)
      usage.publish({ kind, delta, bytes: held, ...budget });
  };
  change(bytes);
  return {
    resize(next) {
      if (isClosed) throw new Error('Evidence reservation was released.');
      change(next);
    },
    release() {
      if (isClosed) return;
      isClosed = true;
      change(0);
    },
  };
}
