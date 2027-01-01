import { EndpointFailure, endpointFailure } from './endpoint';

// This short-lived parent/child channel is separate from the workspace protocol.
// Only allow known categories across it. Never send an Error, address or token.
const phases = [
  'directory',
  'listen-sync',
  'listen-async',
  'publish-owner',
] as const;
const codes = [
  'private-directory',
  'corrupt-record',
  'permission-denied',
  'address-missing',
  'connection-refused',
  'timeout',
  'unavailable',
] as const;

type StartupPhase = (typeof phases)[number];
type StartupCode = (typeof codes)[number];

interface FailedStartup {
  kind: 'startup-failed';
  phase: StartupPhase;
  code: StartupCode;
}

export function failedStartup(
  phase: StartupPhase,
  error: unknown,
): FailedStartup {
  const failure = endpointFailure('startup', error);
  return {
    kind: 'startup-failed',
    phase,
    code: codes.find((code) => code === failure.code) ?? 'unavailable',
  };
}

export class StartupFailure extends EndpointFailure {
  readonly phase: StartupPhase;

  constructor(phase: StartupPhase, code: StartupCode) {
    super('startup', code);
    this.phase = phase;
  }
}

export function startupReplyError(
  message: unknown,
): EndpointFailure | undefined {
  if (message === 'ready' || message === 'contended') return undefined;
  if (
    message !== null &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    Object.keys(message).length === 3 &&
    'kind' in message &&
    message.kind === 'startup-failed' &&
    'phase' in message &&
    'code' in message
  ) {
    const phase = phases.find((item) => item === message.phase);
    const code = codes.find((item) => item === message.code);
    if (phase && code) return new StartupFailure(phase, code);
  }
  return new EndpointFailure('startup', 'unavailable');
}

export async function notifyStarter(
  reply: 'ready' | 'contended' | FailedStartup,
): Promise<void> {
  if (!process.connected || !process.send) return;
  try {
    await new Promise<void>((resolve) => {
      process.send!(reply, () => resolve());
    });
  } catch {
    // The launcher can leave at any point. Ownership belongs to the server.
  } finally {
    if (process.connected) process.disconnect();
  }
}
