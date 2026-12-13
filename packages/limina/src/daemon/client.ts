import type { ResolvedLiminaConfig } from '#config/runner';
import { transferConfig } from '#config/transfer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { executeGovernance } from '../cli/governance';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import { clientProfile } from '../cli/profiling';
import {
  daemonEntry,
  endpoint,
  protocol,
  readOwner,
  runtimeIdentity,
  type Endpoint,
} from './endpoint';
import { messages, send, type Control, type Request } from './protocol';

function start(location: Endpoint): Promise<void> {
  const entry = daemonEntry();
  if (!entry) throw new Error('Daemon entry not installed.');
  const args =
    entry.args.length === 1 ? [...process.execArgv, ...entry.args] : entry.args;
  const child = spawn(entry.command, [...args, location.root], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new Error('Daemon startup timed out.')),
      10000,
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
  if (!owner) return undefined;
  try {
    process.kill(owner.pid, 0);
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    if (readOwner(location)?.token === owner.token) unlinkSync(location.file);
    return undefined;
  }
}

async function connect(location: Endpoint, operation: Control) {
  let owner = liveOwner(location);
  if (!owner && operation === 'run') {
    await start(location);
    owner = liveOwner(location);
  }
  if (!owner) return undefined;
  const socket = createConnection(location.address(owner.token));
  socket.setTimeout(10000, () =>
    socket.destroy(new Error('Daemon handshake timed out.')),
  );
  try {
    const input = messages(socket);
    send(socket, {
      kind: 'hello',
      operation,
      protocol,
      root: location.root,
      identity: operation === 'run' ? runtimeIdentity(location.root) : '',
    });
    const response = (await input.next()).value;
    if (!response) throw new Error('Daemon disconnected during handshake.');
    if (response.kind === 'failed') throw new Error(response.message);
    socket.setTimeout(0);
    return { socket, input, response };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function ready(location: Endpoint) {
  for (let i = 0; i < 2; i++) {
    const connection = await connect(location, 'run');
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
  json: boolean,
): Promise<void> {
  const location = endpoint(root);
  if (action === 'start') {
    const connection = await ready(location);
    connection.socket.destroy();
  } else if (action !== 'status' && action !== 'stop')
    throw new Error('Expected daemon start, status or stop.');
  const connection = await connect(
    location,
    action === 'stop' ? 'stop' : 'status',
  );
  connection?.socket.destroy();
  const response = connection?.response;
  const status =
    response?.kind === 'status'
      ? response.status
      : { running: false, root: location.root };
  if (json) process.stdout.write(JSON.stringify(status) + '\n');
  else
    process.stdout.write(
      status.running
        ? 'Limina daemon running\n' + JSON.stringify(status, null, 2) + '\n'
        : 'Limina daemon stopped\n',
    );
}

async function receive(
  socket: Socket,
  input: ReturnType<typeof messages>,
  request: Request,
  signal: AbortSignal,
): Promise<CommandResult> {
  const cancel = () => socket.destroy();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    send(socket, { kind: 'execute', request });
    for await (const message of input) {
      if (message.kind === 'stream')
        process[message.target].write(Buffer.from(message.data, 'base64'));
      if (message.kind === 'failed') throw new Error(message.message);
      if (message.kind === 'done' && message.id === request.id)
        return message.result;
    }
    throw new Error(
      'Daemon disconnected after dispatch. The command was not replayed.',
    );
  } finally {
    signal.removeEventListener('abort', cancel);
    socket.destroy();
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
    // Before execute, this request cannot have acquired mutation authority.
    return local();
  }
  const profile = clientProfile();
  const request: Request = {
    id: randomUUID(),
    config: data.toString('base64'),
    command,
    structured,
    profile: profile && {
      directory: profile.outputDirectory,
      stderr: profile.stderr,
      configUs: options.configUs,
      connectionUs: Math.round((performance.now() - startAt) * 1000),
      startupUs: Math.max(0, Math.round(startAt * 1000) - options.configUs),
    },
  };
  profile?.delegate();
  return receive(connection.socket, connection.input, request, signal);
}
