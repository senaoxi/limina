import { channel } from 'node:diagnostics_channel';

export interface ResolvedToolchainObservation {
  readonly scopeDir: string;
  readonly packageNames: readonly string[];
  readonly resolvedFiles: readonly string[];
}

const toolchainChannel = channel('limina.toolchain.resolved');

export function notifyToolchainResolved(
  observation: ResolvedToolchainObservation,
): void {
  if (!toolchainChannel.hasSubscribers) return;
  toolchainChannel.publish(observation);
}

export function subscribeToolchainResolved(
  listener: (observation: ResolvedToolchainObservation) => void,
): () => void {
  const handler = (message: unknown) => {
    listener(message as ResolvedToolchainObservation);
  };
  toolchainChannel.subscribe(handler);
  return () => {
    toolchainChannel.unsubscribe(handler);
  };
}
