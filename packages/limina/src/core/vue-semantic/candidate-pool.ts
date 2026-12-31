import { availableEvidenceMemoryBytes } from '#utils/evidence-budget';
import { requestSignal } from '#utils/request-signal';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import {
  vueCandidatePoolBootstrap,
  vueCandidatePoolWorker,
} from './candidate-worker';

export interface PooledVueWorkerResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
  readonly error?: Error;
}

interface InFlightJob {
  readonly id: number;
  readonly maxBuffer: number;
  readonly resolve: (result: PooledVueWorkerResult) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
}

interface QueuedJob {
  readonly vueTscPath: string;
  readonly cwd: string;
  readonly requestPayload: string;
  readonly maxBuffer: number;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
  readonly resolve: (result: PooledVueWorkerResult) => void;
}

interface PooledWorker {
  readonly vueTscPath: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly decoder: StringDecoder;
  busy: boolean;
  bootstrapped: boolean;
  closed: boolean;
  jobsCompleted: number;
  idleTimer: NodeJS.Timeout | undefined;
  inFlight: InFlightJob | undefined;
  stdoutBuffer: string;
  stdoutBytes: number;
  stderrChunks: Buffer[];
  stderrBytes: number;
}

const MAX_POOLED_WORKERS = 2;
const IDLE_TIMEOUT_MS = 15_000;
const MAX_JOBS_PER_WORKER = 64;
const PROCESS_POOL_KEY = Symbol.for('limina.vue-candidate-worker-pool.v2');

const responseFrameSchema = z.object({
  id: z.number().int().positive(),
  status: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
});

interface PoolState {
  nextJobId: number;
  readonly workers: Set<PooledWorker>;
  readonly queue: QueuedJob[];
  exitHookRegistered: boolean;
}

function getPoolState(): PoolState {
  const shared = process as NodeJS.Process & {
    [PROCESS_POOL_KEY]?: PoolState;
  };
  shared[PROCESS_POOL_KEY] ??= {
    nextJobId: 1,
    workers: new Set(),
    queue: [],
    exitHookRegistered: false,
  };
  const state = shared[PROCESS_POOL_KEY];
  if (!state.exitHookRegistered) {
    state.exitHookRegistered = true;
    process.once('exit', () => {
      state.queue.length = 0;
      for (const worker of state.workers) {
        terminateWorker(state, worker);
      }
    });
  }
  return state;
}

function toAbortError(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error(String(reason ?? 'Aborted'));
}

function maxActiveWorkers(): number {
  const budgetSlots = Math.floor(
    availableEvidenceMemoryBytes() / (256 * 1024 ** 2),
  );
  return Math.max(1, Math.min(MAX_POOLED_WORKERS, budgetSlots));
}

function clearIdleTimer(worker: PooledWorker): void {
  if (worker.idleTimer === undefined) return;
  clearTimeout(worker.idleTimer);
  worker.idleTimer = undefined;
}

interface RefableHandle {
  ref?(): void;
  unref?(): void;
}

function setHandleReferenced(handle: unknown, isReferenced: boolean): void {
  const candidate = handle as RefableHandle;
  if (isReferenced) candidate.ref?.();
  else candidate.unref?.();
}

function setWorkerReferenced(
  worker: PooledWorker,
  isReferenced: boolean,
): void {
  setHandleReferenced(worker.child, isReferenced);
  setHandleReferenced(worker.child.stdout, isReferenced);
  setHandleReferenced(worker.child.stderr, isReferenced);
  setHandleReferenced(worker.child.stdin, isReferenced);
}

function terminateWorker(
  state: PoolState,
  worker: PooledWorker,
  failure?: Error,
  exitCode: number | null = null,
): void {
  if (worker.closed) return;
  worker.closed = true;
  clearIdleTimer(worker);
  state.workers.delete(worker);
  const inFlight = worker.inFlight;
  worker.inFlight = undefined;
  worker.busy = false;
  if (inFlight !== undefined) {
    if (inFlight.signal !== undefined && inFlight.onAbort !== undefined) {
      inFlight.signal.removeEventListener('abort', inFlight.onAbort);
    }
    const stderrText =
      worker.stderrChunks.length > 0
        ? Buffer.concat(worker.stderrChunks).toString('utf8')
        : '';
    inFlight.resolve({
      stdout: '',
      stderr: stderrText,
      status: exitCode,
      error:
        failure ??
        new Error(
          `Vue candidate worker exited unexpectedly (status: ${String(exitCode)}).`,
        ),
    });
  }
  if (!worker.child.killed) {
    try {
      worker.child.kill();
    } catch {
      // Child already exited.
    }
  }
  setWorkerReferenced(worker, false);
  drainQueue(state);
}

function closeIdleWorkerGracefully(
  state: PoolState,
  worker: PooledWorker,
): void {
  if (worker.closed || worker.busy) return;
  worker.closed = true;
  clearIdleTimer(worker);
  state.workers.delete(worker);
  setWorkerReferenced(worker, false);
  try {
    worker.child.stdin.end();
  } catch {
    // Ignore closed stdin.
  }
  const killTimer = setTimeout(() => {
    if (!worker.child.killed) {
      try {
        worker.child.kill();
      } catch {
        // Already exited.
      }
    }
  }, 1000);
  killTimer.unref();
}

function scheduleIdleTimeout(state: PoolState, worker: PooledWorker): void {
  clearIdleTimer(worker);
  if (worker.closed || worker.busy) return;
  setWorkerReferenced(worker, false);
  worker.idleTimer = setTimeout(() => {
    closeIdleWorkerGracefully(state, worker);
  }, IDLE_TIMEOUT_MS);
  worker.idleTimer.unref();
}

function finishInFlightJob(
  state: PoolState,
  worker: PooledWorker,
  frame: z.infer<typeof responseFrameSchema>,
): void {
  const inFlight = worker.inFlight;
  if (inFlight === undefined || frame.id !== inFlight.id) {
    terminateWorker(
      state,
      worker,
      new Error('Vue candidate worker protocol mismatch.'),
    );
    return;
  }
  worker.inFlight = undefined;
  worker.busy = false;
  worker.jobsCompleted += 1;
  worker.stdoutBytes = 0;
  worker.stderrChunks = [];
  worker.stderrBytes = 0;
  if (inFlight.signal !== undefined && inFlight.onAbort !== undefined) {
    inFlight.signal.removeEventListener('abort', inFlight.onAbort);
  }
  inFlight.resolve({
    stdout: frame.stdout,
    stderr: frame.stderr,
    status: frame.status,
  });
  if (
    worker.jobsCompleted >= MAX_JOBS_PER_WORKER ||
    state.workers.size > maxActiveWorkers()
  ) {
    closeIdleWorkerGracefully(state, worker);
    drainQueue(state);
    return;
  }
  if (!didDrainQueueForWorker(state, worker)) {
    scheduleIdleTimeout(state, worker);
  }
}

function handleWorkerLine(
  state: PoolState,
  worker: PooledWorker,
  line: string,
): void {
  if (!line || worker.closed) return;
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    terminateWorker(
      state,
      worker,
      new Error('Vue candidate worker returned invalid protocol JSON.'),
    );
    return;
  }
  const parsed = responseFrameSchema.safeParse(decoded);
  if (!parsed.success) {
    terminateWorker(
      state,
      worker,
      new Error('Vue candidate worker returned invalid protocol frame.'),
    );
    return;
  }
  finishInFlightJob(state, worker, parsed.data);
}

function spawnPooledWorker(state: PoolState, vueTscPath: string): PooledWorker {
  const child = spawn(
    process.execPath,
    ['-e', vueCandidatePoolBootstrap, vueTscPath],
    {
      // Use a neutral directory so an idle worker never pins a workspace or temp directory.
      cwd: tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const worker: PooledWorker = {
    vueTscPath,
    child,
    decoder: new StringDecoder('utf8'),
    busy: false,
    bootstrapped: false,
    closed: false,
    jobsCompleted: 0,
    idleTimer: undefined,
    inFlight: undefined,
    stdoutBuffer: '',
    stdoutBytes: 0,
    stderrChunks: [],
    stderrBytes: 0,
  };
  state.workers.add(worker);
  child.stdout.on('data', (chunk: Buffer) => {
    if (worker.closed) return;
    const maxBuffer = worker.inFlight?.maxBuffer ?? 32 * 1024 * 1024;
    worker.stdoutBytes += chunk.length;
    if (worker.stdoutBytes > maxBuffer) {
      terminateWorker(
        state,
        worker,
        new Error('stdout maxBuffer length exceeded'),
      );
      return;
    }
    worker.stdoutBuffer += worker.decoder.write(chunk);
    let newlineIndex = worker.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = worker.stdoutBuffer.slice(0, newlineIndex);
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newlineIndex + 1);
      handleWorkerLine(state, worker, line);
      if (worker.closed) return;
      newlineIndex = worker.stdoutBuffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (worker.closed) return;
    const maxBuffer = worker.inFlight?.maxBuffer ?? 32 * 1024 * 1024;
    worker.stderrBytes += chunk.length;
    if (worker.stderrBytes > maxBuffer) {
      terminateWorker(
        state,
        worker,
        new Error('stderr maxBuffer length exceeded'),
      );
      return;
    }
    worker.stderrChunks.push(chunk);
  });
  child.stdin.on('error', () => {
    // Handled by worker error/close events.
  });
  child.on('error', (error) => {
    terminateWorker(state, worker, error);
  });
  child.on('close', (code) => {
    terminateWorker(state, worker, undefined, code);
  });
  return worker;
}

function dispatchToWorker(
  state: PoolState,
  worker: PooledWorker,
  job: {
    cwd: string;
    requestPayload: string;
    maxBuffer: number;
    signal: AbortSignal | undefined;
    resolve: (result: PooledVueWorkerResult) => void;
  },
): void {
  if (job.signal?.aborted) {
    job.resolve({
      stdout: '',
      stderr: '',
      status: null,
      error: toAbortError(job.signal.reason),
    });
    if (!didDrainQueueForWorker(state, worker)) {
      scheduleIdleTimeout(state, worker);
    }
    return;
  }
  clearIdleTimer(worker);
  worker.busy = true;
  worker.stdoutBuffer = '';
  worker.stdoutBytes = 0;
  worker.stderrChunks = [];
  worker.stderrBytes = 0;
  setWorkerReferenced(worker, true);
  const id = state.nextJobId++;
  const onAbort =
    job.signal === undefined
      ? undefined
      : () => {
          terminateWorker(state, worker, toAbortError(job.signal?.reason));
        };
  worker.inFlight = {
    id,
    maxBuffer: job.maxBuffer,
    resolve: job.resolve,
    signal: job.signal,
    onAbort,
  };
  if (onAbort !== undefined && job.signal !== undefined) {
    job.signal.addEventListener('abort', onAbort, { once: true });
  }
  const frame = `{"id":${id},"cwd":${JSON.stringify(job.cwd)},"request":${job.requestPayload}}\n`;
  try {
    if (!worker.bootstrapped) {
      worker.bootstrapped = true;
      worker.child.stdin.write(
        `${JSON.stringify(vueCandidatePoolWorker)}\n`,
        'utf8',
      );
    }
    worker.child.stdin.write(frame, 'utf8');
  } catch (error) {
    terminateWorker(
      state,
      worker,
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

function didDrainQueueForWorker(
  state: PoolState,
  worker: PooledWorker,
): boolean {
  if (worker.closed || worker.busy) return false;
  const matchIndex = state.queue.findIndex(
    (entry) => entry.vueTscPath === worker.vueTscPath,
  );
  if (matchIndex === -1) return false;
  const [next] = state.queue.splice(matchIndex, 1);
  if (next === undefined) return false;
  if (next.signal !== undefined && next.onAbort !== undefined) {
    next.signal.removeEventListener('abort', next.onAbort);
  }
  dispatchToWorker(state, worker, next);
  return true;
}

function findIdleWorker(
  state: PoolState,
  vueTscPath: string,
): PooledWorker | undefined {
  for (const worker of state.workers) {
    if (!worker.closed && !worker.busy && worker.vueTscPath === vueTscPath) {
      return worker;
    }
  }
  return undefined;
}

function findAnyIdleWorker(state: PoolState): PooledWorker | undefined {
  for (const worker of state.workers) {
    if (!worker.closed && !worker.busy) return worker;
  }
  return undefined;
}

function acquireWorkerForPath(
  state: PoolState,
  vueTscPath: string,
): PooledWorker | undefined {
  const matching = findIdleWorker(state, vueTscPath);
  if (matching !== undefined) return matching;
  if (state.workers.size < maxActiveWorkers()) {
    return spawnPooledWorker(state, vueTscPath);
  }
  const idleOther = findAnyIdleWorker(state);
  if (idleOther !== undefined) {
    closeIdleWorkerGracefully(state, idleOther);
    return spawnPooledWorker(state, vueTscPath);
  }
  return undefined;
}

function drainQueue(state: PoolState): void {
  while (state.queue.length > 0) {
    const head = state.queue[0]!;
    const worker = acquireWorkerForPath(state, head.vueTscPath);
    if (worker === undefined) return;
    state.queue.shift();
    if (head.signal !== undefined && head.onAbort !== undefined) {
      head.signal.removeEventListener('abort', head.onAbort);
    }
    dispatchToWorker(state, worker, head);
  }
}

export function runPooledVueCandidateJob(options: {
  vueTscPath: string;
  cwd: string;
  payload: string;
  maxBuffer: number;
}): Promise<PooledVueWorkerResult> {
  const signal = requestSignal();
  if (signal?.aborted) {
    return Promise.resolve({
      stdout: '',
      stderr: '',
      status: null,
      error: toAbortError(signal.reason),
    });
  }
  const state = getPoolState();
  return new Promise((resolve) => {
    const worker = acquireWorkerForPath(state, options.vueTscPath);
    if (worker !== undefined) {
      dispatchToWorker(state, worker, {
        cwd: options.cwd,
        requestPayload: options.payload,
        maxBuffer: options.maxBuffer,
        signal,
        resolve,
      });
      return;
    }
    const queued: QueuedJob = {
      vueTscPath: options.vueTscPath,
      cwd: options.cwd,
      requestPayload: options.payload,
      maxBuffer: options.maxBuffer,
      signal,
      onAbort: undefined,
      resolve,
    };
    if (signal !== undefined) {
      const onAbort = () => {
        const index = state.queue.indexOf(queued);
        if (index !== -1) state.queue.splice(index, 1);
        resolve({
          stdout: '',
          stderr: '',
          status: null,
          error: toAbortError(signal.reason),
        });
      };
      (queued as { onAbort: (() => void) | undefined }).onAbort = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    state.queue.push(queued);
  });
}

export function disposePooledVueCandidateWorkers(): void {
  const state = getPoolState();
  for (const queued of state.queue.splice(0)) {
    if (queued.signal !== undefined && queued.onAbort !== undefined) {
      queued.signal.removeEventListener('abort', queued.onAbort);
    }
    queued.resolve({
      stdout: '',
      stderr: '',
      status: null,
      error: new Error('Vue candidate pool disposed.'),
    });
  }
  for (const worker of state.workers) {
    terminateWorker(state, worker, new Error('Vue candidate pool disposed.'));
  }
}
