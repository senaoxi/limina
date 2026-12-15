import { AsyncLocalStorage } from 'node:async_hooks';

const signals = new AsyncLocalStorage<AbortSignal>();

export class CallerEnvironmentRequired extends Error {}
export const missingCallerEnvironment: AsyncLocalStorage<
  AbortController | undefined
> = new AsyncLocalStorage();

// Framework loaders may catch a host error and substitute defaults. Cancel
// the preparation as well so it cannot publish a result from those defaults.
export function requireCallerEnvironment(): void {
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
