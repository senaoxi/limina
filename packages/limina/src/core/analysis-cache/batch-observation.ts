import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProjectBatch } from './project-batch';

// Keep program counts separate from scheduling. A single configuration may
// need several compiler passes or reject an incremental observation.
export interface BatchObservation {
  programs: number;
  fallbacks: number;
}

interface BatchScope {
  readonly counts: BatchObservation;
  current?: ProjectBatch;
}

const observations = new AsyncLocalStorage<BatchScope>();

export function activeProjectBatch(): ProjectBatch | undefined {
  return observations.getStore()?.current;
}

export function currentBatchObservation(): BatchObservation | undefined {
  return observations.getStore()?.counts;
}

export function observeBatch<T>(scope: BatchScope, run: () => T): T {
  return observations.run(scope, run);
}

export function recordBatchProgram(): void {
  const observation = currentBatchObservation();
  if (observation) observation.programs++;
}

export function recordBatchFallback(): void {
  const observation = currentBatchObservation();
  if (observation) observation.fallbacks++;
}
