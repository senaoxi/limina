import {
  CallerEnvironmentRequired,
  missingCallerEnvironment,
} from '#utils/request-signal';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import {
  createGovernanceObserver,
  DaemonGovernanceCollector,
  runWithDaemonGovernanceCollector,
} from '../application/analysis/daemon-governance-profile';
import {
  currentIncrementalTrace,
  IncrementalTrace,
  runWithIncrementalTrace,
} from '../application/analysis/incremental-trace';
import { runWithProfile } from '../application/analysis/observability';
import { LiminaStructuredError } from '../check-reporting/errors';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { OutputTargetError } from '../domain/analysis/output-target';
import { DaemonComputeService } from './compute-service';
import {
  callerIdentity,
  claimEndpoint,
  endpoint,
  handshakeTimeoutMs,
  newToken,
  protocol,
} from './endpoint';
import { type ExitReason, type IncompatibleTrigger, lastExit } from './exit';
import { prepareReply } from './ipc-profile';
import { type Message, messages, type PrepareRequest, send } from './protocol';
import { DaemonRuntimeMonitor } from './runtime-monitor';
import { WorkspaceSession } from './session';
import { failedStartup, notifyStarter } from './startup';

function readPositiveMs(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const defaultIdleMs = 3 * 60 * 60 * 1000;
const defaultIdleCheckMs = 60_000;

async function prepareEndpoint() {
  try {
    return endpoint(process.argv[2]!);
  } catch (error) {
    await notifyStarter(failedStartup('directory', error));
    throw new Error('Daemon endpoint preparation failed.', { cause: error });
  }
}

const location = await prepareEndpoint();
const token = newToken();
const monitor = new DaemonRuntimeMonitor(location.root, {
  observeToolchains: true,
});
const address = location.address(token);
const version = createRequire(import.meta.url)('limina/package.json').version;
const idleMs = readPositiveMs(
  process.env.LIMINA_DAEMON_IDLE_TIMEOUT_MS,
  defaultIdleMs,
);
const idleCheckMs = readPositiveMs(
  process.env.LIMINA_DAEMON_IDLE_CHECK_MS,
  defaultIdleCheckMs,
);
const previousExit = lastExit(location);

let computeService: DaemonComputeService;
const session = new WorkspaceSession((file) => {
  computeService?.onWorkspaceInvalidated(file);
});
computeService = new DaemonComputeService({
  monitor,
  onIncompatible: (trigger) => {
    shutdown('incompatible', trigger);
  },
  root: location.root,
  session,
});

const state = {
  active: false,
  admitted: false,
  clients: 0,
  idle: undefined as NodeJS.Timeout | undefined,
  startupGrace: undefined as NodeJS.Timeout | undefined,
  startupExpired: false,
  startupSockets: 0,
  draining: undefined as ExitReason | undefined,
  drainingTrigger: undefined as IncompatibleTrigger | undefined,
  lastRunMs: 0,
  release: undefined as Awaited<ReturnType<typeof claimEndpoint>>,
  queued: 0,
  requests: 0,
  stopping: false,
  tail: Promise.resolve(),
};

const server = createServer(async (socket) => {
  // Include sockets before hello, including partial frames and control requests.
  if (!state.admitted) {
    state.startupSockets++;
    socket.once('close', () => {
      state.startupSockets--;
      reconsiderStartupExpiry();
    });
  }
  socket.on('error', () => socket.destroy());
  try {
    await serve(socket);
  } catch {
    if (socket.writable) {
      send(socket, {
        kind: 'failed',
        message: 'Daemon connection failed.',
      });
    }
  } finally {
    socket.end();
  }
});

function reconsiderStartupExpiry(): void {
  if (
    state.startupExpired &&
    state.release &&
    !state.admitted &&
    !state.startupSockets &&
    !state.clients &&
    !state.active &&
    !state.queued &&
    !state.draining &&
    !state.stopping
  )
    shutdown('idle');
}

function startGracePeriod(): void {
  state.startupGrace = setTimeout(
    () => {
      state.startupExpired = true;
      reconsiderStartupExpiry();
    },
    Math.min(idleMs, 2 * handshakeTimeoutMs),
  ).unref();
}

function markAdmitted(): void {
  if (state.admitted) return;
  // Admission is irreversible even if the reply, binding or command is lost.
  state.admitted = true;
  clearTimeout(state.startupGrace);
  state.idle = setTimeout(() => {
    if (state.clients) state.idle?.refresh();
    else shutdown('idle');
  }, idleMs).unref();
}

const idleCheck = setInterval(() => {
  if (
    !state.release ||
    state.clients ||
    state.active ||
    state.stopping ||
    state.draining
  )
    return;
  const trigger = monitor.checkIdle();
  if (trigger !== undefined) shutdown('incompatible', trigger);
}, idleCheckMs).unref();

async function shutdown(
  reason: ExitReason,
  trigger?: IncompatibleTrigger,
): Promise<void> {
  if (state.draining === undefined) {
    state.draining = reason;
    state.drainingTrigger = reason === 'incompatible' ? trigger : undefined;
  }
  if (state.clients || state.stopping) return;
  state.stopping = true;
  clearTimeout(state.startupGrace);
  clearTimeout(state.idle);
  clearInterval(idleCheck);
  monitor.close();
  server.close(() => session.close());
  computeService.close();
  // An interrupted release leaves a dead record for the next starter. Never
  // unlink an owner from an exit callback after losing exclusion.
  try {
    await state.release?.(state.draining, state.drainingTrigger);
  } catch {
    process.exitCode = 1;
  }
}

function status() {
  const { rss, heapUsed, external } = process.memoryUsage();
  const compute = computeService.status();
  return {
    ...session.status(),
    ...compute,
    lastBatch: compute.prewarm.lastBatch,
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
  operation: (queueUs: number) => Promise<void>,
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
  const queuedAt = performance.now();
  await previous;
  try {
    leaveQueue();
    if (signal.aborted || socket.destroyed) return;
    state.active = true;
    state.requests++;
    const began = performance.now();
    try {
      const runtimeMismatch = monitor.checkProcessRuntime();
      if (runtimeMismatch !== undefined) {
        await shutdown('incompatible', runtimeMismatch);
        throw new Error('Daemon runtime changed while waiting.');
      }
      await operation(Math.round((began - queuedAt) * 1000));
    } finally {
      state.lastRunMs = performance.now() - began;
      state.active = false;
      signal.removeEventListener('abort', onAbort);
      state.idle?.refresh();
    }
  } finally {
    next.resolve();
  }
}

async function handlePrepare(options: {
  id: string;
  ownedSnapshots: Set<string>;
  reply: (response: Message) => void;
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
    options.reply({ id, kind: 'prepared', response });
  } catch (error) {
    if (signal.aborted || !socket.writable) return;
    options.reply({
      id,
      kind: 'failed',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof OutputTargetError && { outputTargetFailure: true }),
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
  respond: (response: Message) => void;
  socket: Socket;
}): Promise<void> {
  const { controller, message, ownedSnapshots, socket } = options;
  if (
    message.kind !== 'release-snapshot' &&
    !computeService.isCommandRunning &&
    !(message.kind === 'bind-workspace' && computeService.isCommandWaiting)
  ) {
    if ('id' in message && socket.writable)
      options.respond({
        id: message.id,
        kind: 'failed',
        message: 'Governance has already stopped.',
      });
    return;
  }
  if (message.kind === 'prepare') {
    await handlePrepare({
      id: message.id,
      ownedSnapshots,
      reply: options.respond,
      request: message.request,
      signal: controller.signal,
      socket,
    });
    return;
  }
  const reply = (response: Message) => {
    if (socket.writable && !controller.signal.aborted)
      options.respond(response);
  };
  try {
    const target = 'request' in message ? message.request : message;
    if (
      'snapshotId' in target &&
      target.snapshotId !== undefined &&
      !ownedSnapshots.has(target.snapshotId)
    ) {
      throw new Error('Daemon snapshot is not owned by this connection.');
    }
    switch (message.kind) {
      case 'bind-workspace': {
        const response = await computeService.bindWorkspace(
          message.request,
          controller.signal,
        );
        if (response.reset) ownedSnapshots.clear();
        currentIncrementalTrace()?.emit({
          kind: 'workspace-bound',
          version: session.changes.version,
          generation: session.cache.generation,
          mode: response.analysis?.mode,
          reset: response.reset,
          force: message.request.analysis?.force === true,
          capabilities:
            message.request.analysis?.subscriptionCapabilities ?? [],
        });
        reply({ id: message.id, kind: 'workspace-bound', response });
        break;
      }
      case 'validate-workspace': {
        await computeService.validateWorkspace(controller.signal);
        reply({ id: message.id, kind: 'workspace-validated' });
        break;
      }
      case 'read-governance-data': {
        const response = await computeService.readGovernanceData(
          message.request,
          controller.signal,
        );
        reply({ id: message.id, kind: 'governance-data', response });
        break;
      }
      case 'request-governance-task': {
        if (message.id !== message.request.requestId)
          throw new Error('Mismatched governance request ID.');
        const response = await computeService.requestGovernanceTask(
          message.request,
          controller.signal,
        );
        reply({
          id: message.id,
          kind:
            response.kind === 'skip'
              ? 'governance-task-skip'
              : 'governance-task-execute',
          response,
        });
        break;
      }
      case 'report-governance-task': {
        const isAccepted = computeService.reportGovernanceTask(message.request);
        reply({
          accepted: isAccepted,
          id: message.id,
          kind: 'governance-task-reported',
        });
        break;
      }
      case 'report-knip-packages': {
        const isAccepted = computeService.reportKnipPackages(message.request);
        currentIncrementalTrace()?.emit({
          kind: 'knip-report',
          accepted: isAccepted,
        });
        reply({
          accepted: isAccepted,
          id: message.id,
          kind: 'knip-packages-reported',
        });
        break;
      }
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
      case 'materialize-artifacts': {
        const response = await computeService.materializeArtifacts(
          message.request,
          controller.signal,
        );
        reply({ id: message.id, kind: 'artifacts-materialized', response });
        break;
      }
      case 'open-facts': {
        const manifest = await computeService.openFacts(
          message.request,
          controller.signal,
        );
        reply({ id: message.id, kind: 'fact-manifest', manifest });
        break;
      }
      case 'read-fact-page': {
        const response = computeService.readFactPage(message.request);
        reply({ id: message.id, kind: 'fact-page', response });
        break;
      }
      case 'validate-facts': {
        await computeService.validateFacts(message.request, controller.signal);
        reply({ id: message.id, kind: 'facts-validated' });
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
  socket.setTimeout(handshakeTimeoutMs, () => socket.destroy());
  const input = messages(socket.iterator({ destroyOnReturn: false }));
  const hello = (await input.next()).value;
  if (
    hello?.kind !== 'hello' ||
    hello.root !== location.root ||
    hello.protocol !== protocol
  ) {
    send(socket, { kind: 'incompatible' });
    return;
  }
  if (hello.operation === 'status') {
    send(socket, { kind: 'status', status: status() });
    return;
  }
  if (hello.operation === 'restart') {
    if (state.clients || state.stopping || state.draining) {
      send(socket, { kind: 'busy' });
      return;
    }
    const caller = callerIdentity(location.root);
    const request = computeService.restartBinding();
    if (
      !request ||
      monitor.checkClientHello(hello.runtime) ||
      monitor.checkIdle() ||
      hello.caller?.environment !== caller.environment ||
      hello.caller.resolution !== caller.resolution
    ) {
      send(socket, { kind: 'reload-required' });
      return;
    }
    await shutdown('stop');
    send(socket, { kind: 'restart-binding', request });
    return;
  }
  if (hello.operation === 'stop') {
    if (state.clients) {
      send(socket, { kind: 'busy' });
      return;
    }
    await shutdown('stop');
    send(socket, { kind: 'stopped' });
    return;
  }
  if (state.stopping || state.draining || hello.operation !== 'compute') {
    await shutdown('incompatible');
    send(socket, { kind: 'incompatible' });
    return;
  }
  const runtimeMismatch =
    monitor.checkClientHello(hello.runtime) ?? monitor.checkProcessRuntime();
  if (runtimeMismatch !== undefined) {
    await shutdown('incompatible', runtimeMismatch);
    send(socket, { kind: 'incompatible' });
    return;
  }

  const caller = callerIdentity(location.root);
  if (
    hello.caller?.resolution !== caller.resolution ||
    (hello.caller.cwd !== caller.cwd && !hello.canShareCwd)
  ) {
    send(socket, { kind: 'caller-environment' });
    return;
  }
  const hasCallerEnvironment = hello.caller.environment === caller.environment;
  const shouldCollectGovernanceProfile = hello.governanceProfile === true;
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
    const admissionReply = prepareReply(socket, admission);
    await runSerializedCommand(socket, controller.signal, async (queueUs) => {
      if (callerIdentity(location.root).resolution !== caller.resolution) {
        admissionReply.reply({ id: admission.id, kind: 'foreground-required' });
        return;
      }
      // Only successive opt-in leases share idle work. An untraced or
      // disconnected lease closes the stream and cannot leak a later verdict.
      const previous = session.changes.trace;
      const invocation = admission.incremental;
      const trace = invocation
        ? (previous ?? new IncrementalTrace(randomUUID(), location.root))
        : undefined;
      const governanceProfile = shouldCollectGovernanceProfile
        ? createGovernanceObserver(
            () => new DaemonGovernanceCollector(location.root),
          )
        : undefined;
      session.changes.trace = trace;
      let isEnded = false;
      await runWithDaemonGovernanceCollector(governanceProfile, () =>
        runWithIncrementalTrace(trace, async () => {
          try {
            if (invocation)
              trace?.emit({
                kind: 'command-admitted',
                invocation,
                queueUs,
                history: previous ? 'continuation' : 'start',
                version: session.changes.version,
                generation: session.cache.generation,
              });
            admissionReply.profile?.metric(
              'daemon.ipc.acquire.server.queue',
              ['invocation'],
              'us',
              queueUs,
            );
            computeService.admitCommand((files) => {
              if (socket.writable)
                send(socket, { kind: 'workspace-changed', files });
            }, true);
            markAdmitted();
            admissionReply.reply({ id: admission.id, kind: 'admitted' });
            for await (const message of input) {
              const { profile, reply } = prepareReply(socket, message);
              // A framework that requires the caller environment stops remote
              // compute. The client still owns the permit while it finishes locally.
              if (message.kind === 'begin-finish') {
                if (socket.writable) {
                  const isApproved = computeService.beginFinish();
                  trace?.emit({
                    kind: 'command-finish',
                    version: session.changes.version,
                    approved: isApproved,
                  });
                  reply(
                    isApproved
                      ? { kind: 'finish-approved', id: message.id }
                      : {
                          kind: 'failed',
                          id: message.id,
                          message: 'Governance has already stopped.',
                        },
                  );
                }
                continue;
              }
              if (message.kind === 'end-command') {
                const isPublished =
                  message.published && !controller.signal.aborted;
                computeService.endCommand(isPublished, message.exportPaths);
                if (socket.writable) {
                  if (invocation)
                    trace?.emit({
                      kind: 'command-ended',
                      invocation,
                      publishRequested: isPublished,
                      version: session.changes.version,
                      generation: session.cache.generation,
                    });
                  const daemonProfile = governanceProfile?.snapshot();
                  reply({
                    kind: 'command-ended',
                    id: message.id,
                    ...(trace && {
                      incremental: trace.drain(session.cache.retainedBytes),
                    }),
                    ...(daemonProfile && { daemonProfile }),
                  });
                  isEnded = true;
                }
                break;
              }
              if (!controller.signal.aborted) {
                const dispatch = () =>
                  missingCallerEnvironment.run(
                    hasCallerEnvironment ? undefined : controller,
                    () =>
                      dispatchComputeMessage({
                        controller,
                        message,
                        ownedSnapshots,
                        respond: reply,
                        socket,
                      }),
                  );
                if (profile) await runWithProfile(profile, dispatch);
                else await dispatch();
              }
              if (
                controller.signal.reason instanceof CallerEnvironmentRequired &&
                socket.writable &&
                'id' in message &&
                message.id
              )
                reply({ kind: 'foreground-required', id: message.id });
            }
          } finally {
            computeService.endCommand(false);
            if (!isEnded) session.changes.trace = undefined;
            for (const snapshotId of ownedSnapshots) {
              computeService.releaseSnapshot(snapshotId, true);
            }
          }
        }),
      );
    });
  } finally {
    socket.off('close', cancel);
    socket.off('end', cancel);
    state.clients--;
    computeService.setActiveClients(state.clients);
    if (state.draining) await shutdown(state.draining, state.drainingTrigger);
    else reconsiderStartupExpiry();
  }
}

async function publishOwner(): Promise<void> {
  server.off('error', onListenError);
  let listenerFailure: ReturnType<typeof failedStartup> | undefined;
  server.once('error', (error) => {
    // A failed listener must not strand a lease being acquired asynchronously.
    if (state.release) shutdown('error');
    else listenerFailure = failedStartup('listen-async', error);
  });
  try {
    state.release = await claimEndpoint(
      location,
      token,
      process.argv[3] || undefined,
      process.argv[4]
        ? Number(process.argv[4])
        : Date.now() + handshakeTimeoutMs,
    );
  } catch (error) {
    await shutdown('error');
    await notifyStarter(failedStartup('publish-owner', error));
    return;
  }
  if (!state.release) {
    await shutdown('error');
    await notifyStarter('contended');
    return;
  }
  if (listenerFailure) {
    await shutdown('error');
    await notifyStarter(listenerFailure);
    return;
  }
  startGracePeriod();
  await notifyStarter('ready');
}

async function onListenError(error: Error): Promise<void> {
  await shutdown('error');
  await notifyStarter(failedStartup('listen-async', error));
}

server.once('error', onListenError);
try {
  server.listen(address, publishOwner);
} catch (error) {
  server.off('error', onListenError);
  await shutdown('error');
  await notifyStarter(failedStartup('listen-sync', error));
}
