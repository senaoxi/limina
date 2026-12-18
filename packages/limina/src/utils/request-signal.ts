import { AsyncLocalStorage } from 'node:async_hooks';

const signals = new AsyncLocalStorage<AbortSignal>();
const callerEnvironmentAccess = new AsyncLocalStorage<{ accessed: boolean }>();

export interface CallerEnvironmentTracker {
  accessed: boolean;
}

export class CallerEnvironmentRequired extends Error {}
export const missingCallerEnvironment: AsyncLocalStorage<
  AbortController | undefined
> = new AsyncLocalStorage();

export function hasCallerEnvironmentTracker(): boolean {
  return callerEnvironmentAccess.getStore() !== undefined;
}

export function withCallerEnvironmentTracker<T>(
  tracker: CallerEnvironmentTracker,
  run: () => T,
): T {
  return callerEnvironmentAccess.run(tracker, run);
}

// Framework loaders may catch a host error and substitute defaults. Cancel
// the preparation as well so it cannot publish a result from those defaults.
export function requireCallerEnvironment(): void {
  const tracker = callerEnvironmentAccess.getStore();
  if (tracker !== undefined) tracker.accessed = true;
  const controller = missingCallerEnvironment.getStore();
  if (!controller) return;
  controller.abort(
    new CallerEnvironmentRequired(
      'Framework configuration requires the caller environment.',
    ),
  );
  controller.signal.throwIfAborted();
}

export function requestSignal(): AbortSignal | undefined {
  return signals.getStore();
}
export function withRequestSignal<T>(signal: AbortSignal, run: () => T): T {
  return signals.run(signal, run);
}
