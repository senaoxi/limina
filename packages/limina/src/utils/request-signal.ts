import { AsyncLocalStorage } from 'node:async_hooks';

const signals = new AsyncLocalStorage<AbortSignal>();
export function requestSignal(): AbortSignal | undefined {
  return signals.getStore();
}
export function withRequestSignal<T>(signal: AbortSignal, run: () => T): T {
  return signals.run(signal, run);
}
