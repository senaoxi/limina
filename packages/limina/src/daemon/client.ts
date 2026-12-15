import type { ResolvedLiminaConfig } from '#config/runner';
import { transferConfig } from '#config/transfer';
import { spawn } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { currentProfile } from '../application/analysis/observability';
import { executeGovernance } from '../cli/governance';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import {
  type DaemonSessionContext,
  withDaemonSession,
} from '../preflight/daemon-bridge';
import {
  commandCapabilitiesForPrepare,
  DaemonComputeClient,
} from './compute-client';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
  replayDaemonProfileTelemetry,
} from './compute-snapshot';
import {
  daemonEntry,
  type Endpoint,
  endpoint,
  protocol,
  readOwner,
  runtimeIdentity,
  toolCallIdentity,
} from './endpoint';
import { lastExit } from './exit';
import { type Control, messages, send } from './protocol';

function start(location: Endpoint): Promise<void> {
  const entry = daemonEntry();
  if (!entry) throw new Error('Daemon entry not installed.');
  const arguments_ =
    entry.args.length === 1 ? [...process.execArgv, ...entry.args] : entry.args;
  const child = spawn(entry.command, [...arguments_, location.root], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error('Daemon startup timed out.')),
      10_000,
    );
    function finish(error?: Error) {
      clearTimeout(timer);
      child.removeAllListeners('message');
      child.removeAllListeners('exit');
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(error);
      else resolve();
    }
    child.once('message', () => finish());
    child.once('error', finish);
    child.once('exit', () =>
      finish(new Error('Daemon exited during startup.')),
    );
  });
}

function liveOwner(location: Endpoint) {
  const owner = readOwner(location);
  if (!owner) return null;
  try {
    process.kill(owner.pid, 0);
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    if (readOwner(location)?.token === owner.token) unlinkSync(location.file);
    return null;
  }
}

async function connect(location: Endpoint, operation: Control) {
  let owner = liveOwner(location);
  if (!owner && operation === 'compute') {
    await start(location);
    owner = liveOwner(location);
  }
  if (!owner) return null;
  const socket = createConnection(location.address(owner.token));
  socket.setTimeout(10_000, () =>
    socket.destroy(new Error('Daemon handshake timed out.')),
  );
  try {
    const input = messages(socket);
    send(socket, {
      identity: operation === 'compute' ? runtimeIdentity(location.root) : '',
      toolCall: operation === 'compute' ? toolCallIdentity() : undefined,
      kind: 'hello',
      operation,
      protocol,
      root: location.root,
    });
    const response = (await input.next()).value;
    if (!response) throw new Error('Daemon disconnected during handshake.');
    if (response.kind === 'failed') throw new Error(response.message);
    socket.setTimeout(0);
    return { input, response, socket };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function ready(location: Endpoint) {
  for (let index = 0; index < 2; index++) {
    const connection = await connect(location, 'compute');
    if (!connection) break;
    if (connection.response.kind === 'ready') return connection;
    connection.socket.destroy();
    if (connection.response.kind !== 'incompatible') break;
  }
  throw new Error('Daemon is unavailable.');
}

export async function manage(
  root: string,
  action: string,
  isJson: boolean,
): Promise<void> {
  const location = endpoint(root);
  if (action === 'start') {
    const connection = await ready(location);
    connection.socket.destroy();
  } else if (action !== 'status' && action !== 'stop') {
    throw new Error('Expected daemon start, status or stop.');
  }
  const connection = await connect(
    location,
    action === 'stop' ? 'stop' : 'status',
  );
  connection?.socket.destroy();
  const response = connection?.response;
  const status =
    response?.kind === 'status'
      ? response.status
      : { lastExit: lastExit(location), root: location.root, running: false };
  if (isJson) process.stdout.write(`${JSON.stringify(status)}\n`);
  else {
    process.stdout.write(
      status.running
        ? `Limina daemon running\n${JSON.stringify(status, null, 2)}\n`
        : action === 'status' && status.lastExit
          ? `Limina daemon stopped\n${JSON.stringify(status.lastExit, null, 2)}\n`
          : 'Limina daemon stopped\n',
    );
  }
}

export async function dispatch(options: {
  command: GovernanceCommand;
  config: ResolvedLiminaConfig;
  configUs: number;
  structured: boolean;
  signal: AbortSignal;
}): Promise<CommandResult> {
  const { command, config, signal, structured } = options;
  const local = () => executeGovernance(command, config, signal, structured);
  const startAt = performance.now();
  const data = transferConfig(config);
  if (!data || data.length > 32 * 1024 * 1024) return local();
  let connection;
  try {
    connection = await ready(endpoint(config.rootDir));
  } catch {
    return local();
  }
  const connectUs = Math.max(
    1,
    Math.round((performance.now() - startAt) * 1000),
  );
  const profile = currentProfile();
  profile?.metric('daemon.connect', ['invocation'], 'us', connectUs);
  profile?.metric('daemon.config', ['invocation'], 'us', options.configUs);
  const client = new DaemonComputeClient(
    connection.socket,
    connection.input,
    signal,
  );
  const session: DaemonSessionContext = {
    capabilitiesForPrepare: commandCapabilitiesForPrepare,
    client,
    command,
    config,
    configPayload: data,
    connectUs,
    force: command.name === 'check' && command.flags.force === true,
    profile: profile !== undefined,
    rehydratePreparedGraph,
    rehydrateValidatedWorkspace,
    replayProfileTelemetry: replayDaemonProfileTelemetry,
  };
  try {
    const queuedAt = performance.now();
    try {
      await client.acquire();
    } catch {
      signal.throwIfAborted();
      client.close();
      return local();
    }
    profile?.metric(
      'daemon.queue',
      ['invocation'],
      'us',
      Math.round((performance.now() - queuedAt) * 1000),
    );
    signal.throwIfAborted();
    return await withDaemonSession(session, () =>
      executeGovernance(command, config, signal, structured),
    );
  } finally {
    client.close();
  }
}
