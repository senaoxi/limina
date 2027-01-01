import { spawn } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import {
  callerIdentity,
  clientRuntimeHello,
  daemonEntry,
  type Endpoint,
  EndpointFailure,
  endpointFailure,
  handshakeTimeoutMs,
  hasExited,
  protocol,
  readOwner,
} from './endpoint';
import { type Control, type Message, messages, send } from './protocol';
import { startupReplyError } from './startup';

interface ConnectionAttempt {
  readonly deadline: number;
  readonly enforceDeadline?: boolean;
  readonly signal?: AbortSignal;
  readonly canShareCwd?: boolean;
  readonly hasGovernanceProfile?: boolean;
}

interface Connection {
  readonly socket: Socket;
  readonly input: ReturnType<typeof messages>;
  readonly response: Message;
  readonly connectDurationMs: number;
  readonly spawnDurationMs: number | undefined;
  readonly spawned: boolean;
}

function standardAttempt(): ConnectionAttempt {
  return { deadline: Date.now() + handshakeTimeoutMs };
}

// Synchronous probes and event-loop stalls can outlive a pending timer. Do
// not launch another child or accept a late reply when that happened.
function checkAttempt(
  attempt: ConnectionAttempt,
  stage: 'connect' | 'startup' | 'handshake',
): void {
  attempt.signal?.throwIfAborted();
  if (attempt.enforceDeadline && Date.now() >= attempt.deadline)
    throw new EndpointFailure(stage, 'timeout');
}

function start(
  location: Endpoint,
  expected: string | undefined,
  attempt: ConnectionAttempt,
): Promise<void> {
  const { deadline, signal } = attempt;
  const entry = daemonEntry();
  if (!entry) throw new EndpointFailure('startup', 'unavailable');
  const arguments_ =
    entry.args.length === 1 ? [...process.execArgv, ...entry.args] : entry.args;
  checkAttempt(attempt, 'startup');
  const child = spawn(
    entry.command,
    [...arguments_, location.root, expected ?? '', String(deadline)],
    {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  );
  return new Promise((resolve, reject) => {
    let isSettled = false;
    const cancel = () => finish();
    const onMessage = (reply: unknown) => finish(startupReplyError(reply));
    const onExit = () => finish(new EndpointFailure('startup', 'unavailable'));
    const timer = setTimeout(
      () => finish(new EndpointFailure('startup', 'timeout')),
      deadline - Date.now(),
    );
    function finish(error?: Error) {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (child.connected) child.disconnect();
      child.unref();
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(endpointFailure('startup', error));
      else if (attempt.enforceDeadline && Date.now() >= deadline)
        reject(new EndpointFailure('startup', 'timeout'));
      else resolve();
    }
    child.once('message', onMessage);
    // Keep an error listener for a late IPC failure after exit or disconnect.
    child.once('error', finish);
    child.once('exit', onExit);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export async function connect(
  location: Endpoint,
  operation: Control,
  attempt: ConnectionAttempt = standardAttempt(),
): Promise<Connection | null> {
  const {
    deadline,
    canShareCwd = false,
    hasGovernanceProfile = false,
    signal,
  } = attempt;
  checkAttempt(attempt, 'connect');
  let owner = readOwner(location);
  let isSpawned = false;
  let spawnDurationMs: number | undefined;
  if (!owner || hasExited(owner.pid)) {
    if (operation !== 'compute') {
      if (owner) throw new EndpointFailure('probe-owner', 'process-exited');
      return null;
    }
    const spawnStartedAt = performance.now();
    try {
      await start(location, owner?.revision, attempt);
    } catch (error) {
      signal?.throwIfAborted();
      throw endpointFailure('startup', error);
    }
    spawnDurationMs = Math.max(0, performance.now() - spawnStartedAt);
    isSpawned = true;
    checkAttempt(attempt, 'startup');
    owner = readOwner(location);
    if (!owner || hasExited(owner.pid))
      throw new EndpointFailure('startup', 'process-exited');
  }
  signal?.throwIfAborted();
  const handshakeStartedAt = performance.now();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new EndpointFailure('connect', 'timeout');
  const socket = createConnection(location.address(owner.token));
  const cancel = () => socket.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  let stage: 'connect' | 'handshake' = 'connect';
  socket.once('connect', () => {
    stage = 'handshake';
  });
  const timer = setTimeout(
    () => socket.destroy(new EndpointFailure(stage, 'timeout')),
    attempt.enforceDeadline ? deadline - Date.now() : remaining,
  );
  try {
    const input = messages(socket);
    const hello = {
      runtime:
        operation === 'compute' || operation === 'restart'
          ? clientRuntimeHello()
          : undefined,
      caller:
        operation === 'compute' || operation === 'restart'
          ? callerIdentity(location.root)
          : undefined,
      canShareCwd,
      ...(operation === 'compute' &&
        hasGovernanceProfile && { governanceProfile: true }),
      kind: 'hello' as const,
      operation,
      protocol,
      root: location.root,
    };
    checkAttempt(attempt, 'connect');
    send(socket, hello);
    const response = (await input.next()).value;
    checkAttempt(attempt, 'handshake');
    if (!response) throw new EndpointFailure('handshake', 'disconnected');
    switch (response.kind) {
      case 'busy':
      case 'caller-environment':
      case 'reload-required': {
        throw new EndpointFailure('handshake', response.kind);
      }
    }
    if (
      operation === 'compute'
        ? response.kind !== 'ready' && response.kind !== 'incompatible'
        : response.kind !==
          (operation === 'stop'
            ? 'stopped'
            : operation === 'restart'
              ? 'restart-binding'
              : 'status')
    )
      throw new EndpointFailure('handshake', 'incompatible');
    return {
      connectDurationMs: Math.max(0, performance.now() - handshakeStartedAt),
      input,
      response,
      socket,
      spawnDurationMs,
      spawned: isSpawned,
    };
  } catch (error) {
    socket.destroy();
    signal?.throwIfAborted();
    throw endpointFailure(stage, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function ready(
  location: Endpoint,
  attempt: ConnectionAttempt = standardAttempt(),
): Promise<Connection> {
  for (let index = 0; index < 2; index++) {
    const connection = await connect(location, 'compute', attempt);
    if (!connection) break;
    if (connection.response.kind === 'ready') return connection;
    connection.socket.destroy();
    if (connection.response.kind !== 'incompatible') break;
  }
  throw new EndpointFailure('handshake', 'incompatible');
}
