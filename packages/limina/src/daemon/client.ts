import type { ResolvedLiminaConfig } from '#config/runner';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import path from 'node:path';
import { currentProfile } from '../application/analysis/observability';
import { executeGovernance } from '../cli/governance';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import { prepareDaemonConfigTransfer } from '../preflight/config-observation';
import {
  type DaemonSessionContext,
  withDaemonSession,
} from '../preflight/daemon-bridge';
import {
  commandCapabilitiesForPrepare,
  DaemonComputeClient,
  getSerializedCycleDiagnosticGraph,
} from './compute-client';
import {
  rehydratePreparedGraph,
  rehydrateValidatedWorkspace,
  replayDaemonProfileTelemetry,
} from './compute-snapshot';
import {
  callerIdentity,
  daemonEntry,
  type Endpoint,
  endpoint,
  EndpointFailure,
  endpointFailure,
  handshakeTimeoutMs,
  hasExited,
  protocol,
  readOwner,
  runtimeIdentity,
} from './endpoint';
import { lastExit } from './exit';
import { type Control, messages, send } from './protocol';

function start(
  location: Endpoint,
  expected: string | undefined,
  deadline: number,
): Promise<void> {
  const entry = daemonEntry();
  if (!entry) throw new EndpointFailure('startup', 'unavailable');
  const arguments_ =
    entry.args.length === 1 ? [...process.execArgv, ...entry.args] : entry.args;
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
    const timer = setTimeout(
      () => finish(new EndpointFailure('startup', 'timeout')),
      deadline - Date.now(),
    );
    function finish(error?: Error) {
      clearTimeout(timer);
      child.removeAllListeners('message');
      child.removeAllListeners('exit');
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(endpointFailure('startup', error));
      else resolve();
    }
    child.once('message', (result) =>
      finish(
        result === 'ready' || result === 'contended'
          ? undefined
          : new EndpointFailure('startup', 'unavailable'),
      ),
    );
    child.once('error', finish);
    child.once('exit', () =>
      finish(new EndpointFailure('startup', 'unavailable')),
    );
  });
}

async function connect(
  location: Endpoint,
  operation: Control,
  deadline: number,
  canShareCwd = false,
) {
  let owner = readOwner(location);
  if (!owner || hasExited(owner.pid)) {
    if (operation !== 'compute') {
      if (owner) throw new EndpointFailure('probe-owner', 'process-exited');
      return null;
    }
    await start(location, owner?.revision, deadline);
    owner = readOwner(location);
    if (!owner || hasExited(owner.pid))
      throw new EndpointFailure('startup', 'process-exited');
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new EndpointFailure('connect', 'timeout');
  const socket = createConnection(location.address(owner.token));
  let stage: 'connect' | 'handshake' = 'connect';
  socket.once('connect', () => {
    stage = 'handshake';
  });
  const timer = setTimeout(
    () => socket.destroy(new EndpointFailure(stage, 'timeout')),
    remaining,
  );
  try {
    const input = messages(socket);
    send(socket, {
      identity: operation === 'compute' ? runtimeIdentity(location.root) : '',
      caller:
        operation === 'compute' ? callerIdentity(location.root) : undefined,
      canShareCwd,
      kind: 'hello',
      operation,
      protocol,
      root: location.root,
    });
    const response = (await input.next()).value;
    if (!response) throw new EndpointFailure('handshake', 'disconnected');
    if (response.kind === 'busy' || response.kind === 'caller-environment')
      throw new EndpointFailure('handshake', response.kind);
    if (
      operation === 'compute'
        ? response.kind !== 'ready' && response.kind !== 'incompatible'
        : response.kind !== (operation === 'stop' ? 'stopped' : 'status')
    )
      throw new EndpointFailure('handshake', 'incompatible');
    return { input, response, socket };
  } catch (error) {
    socket.destroy();
    throw endpointFailure(stage, error);
  } finally {
    clearTimeout(timer);
  }
}

async function ready(location: Endpoint, canShareCwd = false) {
  const deadline = Date.now() + handshakeTimeoutMs;
  for (let index = 0; index < 2; index++) {
    const connection = await connect(
      location,
      'compute',
      deadline,
      canShareCwd,
    );
    if (!connection) break;
    if (connection.response.kind === 'ready') return connection;
    connection.socket.destroy();
    if (connection.response.kind !== 'incompatible') break;
  }
  throw new EndpointFailure('handshake', 'incompatible');
}

export async function manage(
  root: string,
  action: string,
  isJson: boolean,
): Promise<void> {
  if (action !== 'start' && action !== 'status' && action !== 'stop')
    throw new Error('Expected daemon start, status or stop.');
  let location: Endpoint;
  let response;
  try {
    location = endpoint(root, action === 'start');
    if (action === 'start') {
      const connection = await ready(location);
      connection.socket.destroy();
    }
    const connection = await connect(
      location,
      action === 'stop' ? 'stop' : 'status',
      Date.now() + handshakeTimeoutMs,
    );
    connection?.socket.destroy();
    response = connection?.response;
  } catch (error) {
    const failure = endpointFailure('connect', error);
    if (!isJson) throw failure;
    process.stderr.write(`${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
    return;
  }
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
  const profile = currentProfile();
  const local = (failure: EndpointFailure) => {
    profile?.metric(
      `daemon.fallback.${failure.stage}.${failure.code}`,
      ['invocation'],
      'calls',
      1,
    );
    return executeGovernance(command, config, signal, structured);
  };
  const startAt = performance.now();
  const transfer = prepareDaemonConfigTransfer(config);
  const data = transfer?.payload;
  if (!transfer || !data || data.length > 32 * 1024 * 1024)
    return local(new EndpointFailure('prepare', 'caller-environment'));
  let connection;
  try {
    // A graph export has no daemon-relative outputs. The caller has already
    // resolved and evaluated the absolute configuration and owns --output.
    const canShareCwd =
      command.name === 'graph' &&
      command.action === 'export' &&
      path.isAbsolute(command.flags.config ?? '') &&
      path.isAbsolute(config.configPath);
    connection = await ready(endpoint(config.rootDir), canShareCwd);
  } catch (error) {
    return local(endpointFailure('connect', error));
  }
  const connectUs = Math.max(
    1,
    Math.round((performance.now() - startAt) * 1000),
  );
  profile?.metric('daemon.connect', ['invocation'], 'us', connectUs);
  profile?.metric('daemon.config', ['invocation'], 'us', options.configUs);
  const client = new DaemonComputeClient(
    connection.socket,
    connection.input,
    signal,
  );
  const session: DaemonSessionContext = {
    cachedGovernanceData: new Map(),
    capabilitiesForPrepare: commandCapabilitiesForPrepare,
    client,
    command,
    config,
    configHash: transfer.configHash,
    configPayload: data,
    connectUs,
    force: command.name === 'check' && command.flags.force === true,
    getSerializedCycleDiagnosticGraph,
    profile: profile !== undefined,
    rehydratePreparedGraph,
    rehydrateValidatedWorkspace,
    replayProfileTelemetry: replayDaemonProfileTelemetry,
  };
  try {
    const queuedAt = performance.now();
    try {
      await client.acquire();
      await client.bindWorkspace({
        config: data,
        configHash: transfer.configHash,
        regions: config.regions,
        rootDir: config.rootDir,
      });
    } catch (error) {
      signal.throwIfAborted();
      client.close();
      return local(endpointFailure('queue', error));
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
