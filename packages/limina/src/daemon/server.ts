import {
  CallerEnvironmentRequired,
  missingCallerEnvironment,
} from '#utils/request-signal';
import { linkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { LiminaStructuredError } from '../check-reporting/errors';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { DaemonComputeService } from './compute-service';
import {
  endpoint,
  newToken,
  protocol,
  readOwner,
  runtimeIdentity,
  toolCallIdentity,
} from './endpoint';
import { type ExitReason, lastExit, recordExit } from './exit';
import { type Message, messages, type PrepareRequest, send } from './protocol';
import { WorkspaceSession } from './session';

const location = endpoint(process.argv[2]!);
const token = newToken();
const identity = runtimeIdentity(location.root);
const address = location.address(token);
const version = createRequire(import.meta.url)('limina/package.json').version;
const idleMs = 600_000;
const previousExit = lastExit(location);

let computeService: DaemonComputeService;
const session = new WorkspaceSession((file) => {
  computeService?.onWorkspaceInvalidated(file);
});
computeService = new DaemonComputeService({
  identity,
  root: location.root,
  session,
});

const state = {
  active: false,
  clients: 0,
  draining: undefined as ExitReason | undefined,
  lastRunMs: 0,
  owner: false,
  queued: 0,
  requests: 0,
  stopping: false,
  tail: Promise.resolve(),
};

const server = createServer(async (socket) => {
  socket.on('error', () => socket.destroy());
  try {
    await serve(socket);
  } catch (error) {
    if (socket.writable) {
      send(socket, {
        kind: 'failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    socket.end();
  }
});

const idle = setTimeout(() => {
  if (state.clients) idle.refresh();
  else shutdown('idle');
}, idleMs).unref();

function releaseOwner(): void {
  if (state.owner && readOwner(location)?.token === token) {
    unlinkSync(location.file);
  }
  state.owner = false;
}

function shutdown(reason: ExitReason): void {
  state.draining ??= reason;
  if (state.clients || state.stopping) return;
  state.stopping = true;
  clearTimeout(idle);
  if (state.owner && readOwner(location)?.token === token) {
    recordExit(location, token, state.draining);
  }
  computeService.close();
  releaseOwner();
  server.close(() => session.close());
}

function status() {
  const { rss, heapUsed, external } = process.memoryUsage();
  return {
    ...session.status(),
    ...computeService.status(),
    active: state.active,
    drainReason: state.draining,
    draining: Boolean(state.draining),
    lastExit: previousExit,
    lastRunMs: state.lastRunMs,
    memory: { heapUsed, external },
    pid: process.pid,
    protocol,
    queued: state.queued,
    requests: state.requests,
    root: location.root,
    running: true,
    uptime: process.uptime(),
    rss,
    version,
  };
}

async function runSerializedCommand(
  socket: Socket,
  signal: AbortSignal,
  operation: () => Promise<void>,
): Promise<void> {
  let isWaiting = true;
  const leaveQueue = () => {
    if (isWaiting) state.queued--;
    isWaiting = false;
  };
  const onAbort = () => leaveQueue();
  signal.addEventListener('abort', onAbort, { once: true });
  state.queued++;
  const previous = state.tail;
  const next = Promise.withResolvers<void>();
  state.tail = next.promise;
  await previous;
  try {
    leaveQueue();
    if (signal.aborted || socket.destroyed) return;
    state.active = true;
    state.requests++;
    const began = performance.now();
    try {
      if (runtimeIdentity(location.root) !== identity) {
        shutdown('incompatible');
        throw new Error('Daemon runtime changed while waiting.');
      }
      await operation();
    } finally {
      state.lastRunMs = performance.now() - began;
      state.active = false;
      signal.removeEventListener('abort', onAbort);
      idle.refresh();
    }
  } finally {
    next.resolve();
  }
}

async function handlePrepare(options: {
  id: string;
  ownedSnapshots: Set<string>;
  request: PrepareRequest;
  signal: AbortSignal;
  socket: Socket;
}): Promise<void> {
  const { id, ownedSnapshots, request, signal, socket } = options;
  try {
    const response = await computeService.prepare(request, signal);
    if (signal.aborted || !socket.writable) {
      computeService.releaseSnapshot(response.snapshotId, true);
      return;
    }
    if (response.dependencyGraph === undefined) {
      ownedSnapshots.add(response.snapshotId);
    }
    send(socket, { id, kind: 'prepared', response });
  } catch (error) {
    if (signal.aborted || !socket.writable) return;
    send(socket, {
      id,
      kind: 'failed',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof AnalysisInputDriftError && {
        driftPath: error.inputPath,
      }),
      ...(error instanceof LiminaStructuredError && {
        structuredIssues: error.issues,
      }),
    });
  }
}

async function dispatchComputeMessage(options: {
  controller: AbortController;
  message: Message;
  ownedSnapshots: Set<string>;
  socket: Socket;
}): Promise<void> {
  const { controller, message, ownedSnapshots, socket } = options;
  if (message.kind === 'prepare') {
    await handlePrepare({
      id: message.id,
      ownedSnapshots,
      request: message.request,
      signal: controller.signal,
      socket,
    });
    return;
  }
  const reply = (response: Message) => {
    if (socket.writable && !controller.signal.aborted) send(socket, response);
  };
  try {
    const target = 'request' in message ? message.request : message;
    if ('snapshotId' in target && !ownedSnapshots.has(target.snapshotId)) {
      throw new Error('Daemon snapshot is not owned by this connection.');
    }
    switch (message.kind) {
      case 'prepare-consumer': {
        const response = await computeService.prepareConsumer(
          message.request,
          controller.signal,
        );
        if (!('unavailable' in response)) {
          ownedSnapshots.delete(message.request.snapshotId);
          ownedSnapshots.add(response.snapshotId);
        }
        reply({ id: message.id, kind: 'consumer-prepared', response });
        break;
      }
      case 'plan-governance': {
        const plan = await computeService.planGovernance(
          message.request,
          controller.signal,
        );
        reply({ id: message.id, kind: 'governance-plan', plan });
        break;
      }
      case 'read-plan-inputs': {
        const response = computeService.readPlanInputs(message.request);
        reply({ id: message.id, kind: 'plan-inputs', response });
        break;
      }
      case 'complete-governance': {
        await computeService.completeGovernance(
          message.request,
          controller.signal,
        );
        reply({ id: message.id, kind: 'governance-completed' });
        break;
      }
      case 'commit-governance': {
        const isRetained = computeService.commitGovernance(message.request);
        reply({
          id: message.id,
          kind: 'governance-committed',
          retained: isRetained,
        });
        break;
      }
      case 'verify-execution': {
        const response = await computeService.verifyExecution(message.request);
        reply({ id: message.id, kind: 'verify-execution-result', response });
        break;
      }
      case 'validate-inputs': {
        const responses = await computeService.validateInputs(
          message.request,
          message.peers,
        );
        reply({ id: message.id, kind: 'validate-inputs-result', responses });
        break;
      }
      case 'read-publication': {
        const bytes = computeService.readPublication(message.request);
        reply({ id: message.id, kind: 'publication-chunk', bytes });
        break;
      }
      case 'commit-publication': {
        const isRetained = computeService.commitPublication(message);
        reply({ id: message.id, kind: 'committed', retained: isRetained });
        break;
      }
      case 'release-snapshot': {
        ownedSnapshots.delete(message.snapshotId);
        computeService.releaseSnapshot(message.snapshotId, false);
        break;
      }
    }
  } catch (error) {
    reply({
      id: 'id' in message ? message.id : undefined,
      kind: 'failed',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof AnalysisInputDriftError && {
        driftPath: error.inputPath,
      }),
      ...(error instanceof LiminaStructuredError && {
        structuredIssues: error.issues,
      }),
    });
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
    if (state.clients) throw new Error('Daemon is busy.');
    shutdown('stop');
    send(socket, { kind: 'stopped' });
    return;
  }
  if (
    state.stopping ||
    state.draining ||
    hello.operation !== 'compute' ||
    hello.protocol !== protocol ||
    hello.identity !== identity ||
    runtimeIdentity(location.root) !== identity
  ) {
    shutdown('incompatible');
    send(socket, { kind: 'incompatible' });
    return;
  }

  state.clients++;
  computeService.setActiveClients(state.clients);
  const controller = new AbortController();
  const ownedSnapshots = new Set<string>();
  const cancel = () =>
    controller.abort(new Error('Daemon client disconnected.'));
  socket.once('close', cancel);
  socket.once('end', cancel);
  try {
    send(socket, { kind: 'ready' });
    const admission = (await input.next()).value;
    if (admission?.kind !== 'acquire') return;
    // The handshake deadline must not bound queue time. Keep the permit
    // through all replans, foreground checker execution and publication.
    socket.setTimeout(0);
    const hasCallerEnvironment = hello.toolCall === toolCallIdentity();
    await runSerializedCommand(socket, controller.signal, async () => {
      try {
        send(socket, { id: admission.id, kind: 'admitted' });
        for await (const message of input) {
          if (!controller.signal.aborted)
            await missingCallerEnvironment.run(
              hasCallerEnvironment ? undefined : controller,
              () =>
                dispatchComputeMessage({
                  controller,
                  message,
                  ownedSnapshots,
                  socket,
                }),
            );
          if (
            controller.signal.reason instanceof CallerEnvironmentRequired &&
            socket.writable &&
            'id' in message &&
            message.id
          )
            send(socket, { kind: 'foreground-required', id: message.id });
        }
      } finally {
        for (const snapshotId of ownedSnapshots) {
          computeService.releaseSnapshot(snapshotId, true);
        }
      }
    });
  } finally {
    socket.off('close', cancel);
    socket.off('end', cancel);
    state.clients--;
    computeService.setActiveClients(state.clients);
    if (state.draining) shutdown(state.draining);
  }
}

function publish() {
  const candidate = `${location.file}.${token}`;
  try {
    writeFileSync(candidate, JSON.stringify({ pid: process.pid, token }), {
      flag: 'wx',
      mode: 0o600,
    });
    linkSync(candidate, location.file);
    state.owner = true;
  } finally {
    unlinkSync(candidate);
  }
}

server.once('error', () => shutdown('error'));
server.listen(address, () => {
  try {
    publish();
    if (process.send) process.send('ready');
  } catch {
    shutdown('error');
    if (process.send) process.send('unavailable');
  } finally {
    if (process.connected) process.disconnect();
  }
});
process.on('exit', releaseOwner);
