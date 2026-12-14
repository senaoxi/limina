import { receiveConfig } from '#config/transfer';
import { linkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { executeGovernance } from '../cli/governance';
import { runResidentProfile } from '../cli/profiling';
import {
  endpoint,
  newToken,
  protocol,
  readOwner,
  runtimeIdentity,
} from './endpoint';
import {
  createClientRenderer,
  installOutputChannels,
  withOutput,
} from './output';
import { messages, type Request, send } from './protocol';
import { WorkspaceSession } from './session';

const location = endpoint(process.argv[2]!);
const token = newToken();
const identity = runtimeIdentity(location.root);
const address = location.address(token);
const version = createRequire(import.meta.url)('limina/package.json').version;
const idleMs = 600_000;
const rssLimit = 512 * 1024 * 1024;
const session = new WorkspaceSession();
const state = {
  requests: 0,
  queued: 0,
  active: false,
  lastRunMs: 0,
  draining: false,
  stopping: false,
  owner: false,
  tail: Promise.resolve(),
};
installOutputChannels();
const server = createServer(async (socket) => {
  socket.on('error', () => socket.destroy());
  try {
    await serve(socket);
  } catch (error) {
    if (socket.writable)
      send(socket, { kind: 'failed', message: String(error) });
  } finally {
    socket.end();
  }
});
const idle = setTimeout(shutdown, idleMs).unref();

function releaseOwner(): void {
  if (state.owner && readOwner(location)?.token === token)
    unlinkSync(location.file);
  state.owner = false;
}

function shutdown(): void {
  if (state.active || state.queued) {
    idle.refresh();
    return;
  }
  if (state.stopping) return;
  state.stopping = true;
  clearTimeout(idle);
  session.close();
  releaseOwner();
  server.close();
}

function status() {
  return {
    ...session.status(),
    running: true,
    protocol,
    version,
    root: location.root,
    pid: process.pid,
    uptime: process.uptime(),
    rss: process.memoryUsage.rss(),
    requests: state.requests,
    queued: state.queued,
    active: state.active,
    lastRunMs: state.lastRunMs,
    draining: state.draining,
  };
}

async function execute(
  socket: Socket,
  request: Request,
  signal: AbortSignal,
  queuedAt: number,
) {
  const config = receiveConfig(Buffer.from(request.config, 'base64'));
  const { command, profile } = request;
  if (
    endpoint(config.rootDir).root !== location.root ||
    !['check', 'graph', 'source', 'proof'].includes(command.name)
  )
    throw new Error('Invalid workspace command.');
  const renderer =
    request.interactive === true && !request.structured
      ? createClientRenderer(socket, signal)
      : undefined;
  const invoke = () =>
    executeGovernance(command, config, signal, request.structured, renderer);
  const run = () =>
    config.cache === false || (command.name === 'check' && command.flags.force)
      ? invoke()
      : session.cache.run(invoke);
  const result = profile
    ? await runResidentProfile(
        {
          command:
            command.name === 'check'
              ? 'limina check'
              : `limina ${command.name} ${command.action}`,
          root: config.rootDir,
          stderr: profile.stderr,
          directory: profile.directory,
          metrics: {
            queue: Math.round((performance.now() - queuedAt) * 1000),
            connect: profile.connectionUs,
            config: profile.configUs,
            startup: profile.startupUs,
          },
        },
        run,
      )
    : await run();
  signal.throwIfAborted();
  send(socket, { kind: 'done', id: request.id, result });
}

async function enqueue(socket: Socket, request: Request) {
  const controller = new AbortController();
  let isWaiting = true;
  const leaveQueue = () => {
    if (isWaiting) state.queued--;
    isWaiting = false;
  };
  const cancel = () => {
    leaveQueue();
    controller.abort(new Error('Daemon client disconnected.'));
  };
  socket.once('close', cancel);
  socket.once('end', cancel);
  const queuedAt = performance.now();
  state.queued++;
  const previous = state.tail;
  const next = Promise.withResolvers<void>();
  state.tail = next.promise;
  await previous;
  try {
    leaveQueue();
    if (controller.signal.aborted || socket.destroyed) return;
    state.active = true;
    state.requests++;
    const began = performance.now();
    try {
      if (runtimeIdentity(location.root) !== identity)
        throw new Error('Daemon runtime changed while waiting.');
      await withOutput(socket, () =>
        execute(socket, request, controller.signal, queuedAt),
      );
    } finally {
      state.lastRunMs = performance.now() - began;
      state.active = false;
      socket.off('close', cancel);
      socket.off('end', cancel);
      idle.refresh();
      if (process.memoryUsage.rss() > rssLimit) {
        session.close();
        if (process.memoryUsage.rss() > rssLimit) state.draining = true;
      }
    }
  } finally {
    if (state.draining) shutdown();
    next.resolve();
  }
}

async function serve(socket: Socket) {
  socket.setTimeout(10_000, () => socket.destroy());
  const input = messages(socket);
  const hello = (await input.next()).value;
  if (hello?.kind !== 'hello' || hello.root !== location.root) return;
  if (hello.operation === 'status') {
    send(socket, { kind: 'status', status: status() });
    return;
  }
  if (hello.operation === 'stop') {
    if (state.active || state.queued) throw new Error('Daemon is busy.');
    shutdown();
    send(socket, { kind: 'stopped' });
    return;
  }
  if (
    state.stopping ||
    state.draining ||
    hello.operation !== 'run' ||
    hello.protocol !== protocol ||
    hello.identity !== identity ||
    runtimeIdentity(location.root) !== identity
  ) {
    state.draining = true;
    // The client may rediscover the workspace as soon as it sees this reply.
    shutdown();
    send(socket, { kind: 'incompatible' });
    return;
  }
  send(socket, { kind: 'ready' });
  const next = (await input.next()).value;
  if (next?.kind !== 'execute') return;
  if (state.stopping || state.draining)
    throw new Error('Daemon is shutting down.');
  socket.setTimeout(0);
  // Resume EOF detection while the command runs, even with the iterator paused.
  socket.resume();
  await enqueue(socket, next.request);
}

function publish() {
  const candidate = `${location.file}.${token}`;
  try {
    writeFileSync(candidate, JSON.stringify({ pid: process.pid, token }), {
      mode: 0o600,
      flag: 'wx',
    });
    linkSync(candidate, location.file);
    state.owner = true;
  } finally {
    unlinkSync(candidate);
  }
}
server.once('error', () => shutdown());
server.listen(address, () => {
  try {
    publish();
    if (process.send) process.send('ready');
  } catch {
    shutdown();
    if (process.send) process.send('unavailable');
  } finally {
    if (process.connected) process.disconnect();
  }
});
process.on('exit', releaseOwner);
