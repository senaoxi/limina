import { Worker } from 'node:worker_threads';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import type { GlobalFlags } from '../cli/types';
import type { InternalProcessEntry } from '../execution/internal-process-entry';
import type { McpWorkerRequest, McpWorkerResponse } from './protocol';

export interface McpWorkerBinding {
  root: string;
  configPath: string;
  flags: GlobalFlags;
}

export interface McpWorkerPoolOptions {
  maxIdle?: number;
  maxReuseCalls?: number;
  graceTimeoutMs?: number;
}

const DEFAULT_MAX_IDLE_WORKERS = 2;
const DEFAULT_MAX_WORKER_REUSE_CALLS = 32;
const DEFAULT_CANCEL_GRACE_MS = 5000;

interface WorkerHandle {
  readonly worker: Worker;
  readonly ready: Promise<void>;
  isReady: boolean;
  isTerminated: boolean;
  hasWarmingListener: boolean;
  uses: number;
  onIdleError?: (error: Error) => void;
  onIdleExit?: (code: number) => void;
}

async function waitWithSignal(
  promise: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function suppressUnhandledRejection(
  promise: Promise<void>,
): Promise<void> {
  try {
    await promise;
  } catch {
    // Claimers still observe rejection through the original promise.
  }
}

export class McpWorkerPool {
  readonly #entry: InternalProcessEntry;
  readonly #signal: AbortSignal;
  readonly #maxIdle: number;
  readonly #maxReuseCalls: number;
  readonly #graceTimeoutMs: number;
  readonly #idle: WorkerHandle[] = [];
  readonly #warming: WorkerHandle[] = [];
  readonly #disposeController = new AbortController();
  #sequence = 0;
  #lastReusable = true;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;

  constructor(
    entry: InternalProcessEntry,
    signal: AbortSignal,
    options: McpWorkerPoolOptions = {},
  ) {
    this.#entry = entry;
    this.#signal = signal;
    this.#maxIdle = options.maxIdle ?? DEFAULT_MAX_IDLE_WORKERS;
    this.#maxReuseCalls =
      options.maxReuseCalls ?? DEFAULT_MAX_WORKER_REUSE_CALLS;
    this.#graceTimeoutMs = options.graceTimeoutMs ?? DEFAULT_CANCEL_GRACE_MS;
    if (signal.aborted) {
      this.#disposed = true;
      this.#disposeController.abort(signal.reason);
    } else {
      signal.addEventListener(
        'abort',
        () => {
          this.dispose();
        },
        { once: true },
      );
    }
  }

  #spawnWorker(): WorkerHandle {
    // Keep user module caches, console output and config side effects out of
    // the stdio server. An opaque config can execute here without reevaluation.
    const worker = new Worker(this.#entry.args.at(-1)!, {
      execArgv: this.#entry.args.slice(0, -1),
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.pipe(process.stderr, { end: false });
    worker.unref();

    const handle: WorkerHandle = {
      worker,
      ready: Promise.resolve(),
      isReady: false,
      isTerminated: false,
      hasWarmingListener: false,
      uses: 0,
    };

    const ready = new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      const onMessage = (message: McpWorkerResponse) => {
        if (message.kind !== 'ready') return;
        cleanup();
        handle.isReady = true;
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number) => {
        cleanup();
        reject(new Error(`MCP configuration worker exited: ${code}`));
      };
      worker.on('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
    });
    suppressUnhandledRejection(ready);
    (handle as { ready: Promise<void> }).ready = ready;

    return handle;
  }

  async #settleWarming(handle: WorkerHandle): Promise<void> {
    try {
      await handle.ready;
      const index = this.#warming.indexOf(handle);
      if (index === -1) return;
      this.#warming.splice(index, 1);
      this.#parkIdle(handle);
    } catch {
      const index = this.#warming.indexOf(handle);
      if (index !== -1) this.#warming.splice(index, 1);
      await this.#terminate(handle);
    }
  }

  #enqueueWarming(handle: WorkerHandle): void {
    this.#warming.push(handle);
    if (handle.hasWarmingListener) return;
    handle.hasWarmingListener = true;
    this.#settleWarming(handle);
  }

  async #acquire(signal: AbortSignal): Promise<WorkerHandle> {
    if (this.#disposed || this.#signal.aborted) {
      throw this.#signal.reason ?? new Error('MCP worker pool is closed.');
    }

    while (this.#idle.length > 0) {
      const candidate = this.#idle.pop()!;
      this.#detachIdleListeners(candidate);
      if (candidate.isTerminated) continue;
      candidate.worker.ref();
      if (!this.#lastReusable || candidate.uses + 1 >= this.#maxReuseCalls) {
        this.warmStandby();
      }
      return candidate;
    }

    const handle = this.#warming.shift() ?? this.#spawnWorker();
    handle.worker.ref();
    if (!handle.isReady) {
      try {
        await waitWithSignal(handle.ready, signal);
      } catch (error) {
        if (
          signal.aborted &&
          !this.#disposed &&
          !this.#signal.aborted &&
          !handle.isTerminated
        ) {
          handle.worker.unref();
          if (handle.isReady) this.#parkIdle(handle);
          else this.#enqueueWarming(handle);
        } else {
          await this.#terminate(handle);
        }
        throw error;
      }
    }

    if (!this.#lastReusable || handle.uses + 1 >= this.#maxReuseCalls) {
      this.warmStandby();
    }
    return handle;
  }

  #parkIdle(handle: WorkerHandle): void {
    if (
      this.#disposed ||
      this.#signal.aborted ||
      handle.isTerminated ||
      this.#idle.length >= this.#maxIdle
    ) {
      this.#terminate(handle);
      return;
    }
    handle.worker.unref();
    const removeDeadIdle = () => {
      const index = this.#idle.indexOf(handle);
      if (index !== -1) this.#idle.splice(index, 1);
      this.#terminate(handle);
    };
    handle.onIdleError = removeDeadIdle;
    handle.onIdleExit = removeDeadIdle;
    handle.worker.once('error', removeDeadIdle);
    handle.worker.once('exit', removeDeadIdle);
    this.#idle.push(handle);
  }

  #detachIdleListeners(handle: WorkerHandle): void {
    if (handle.onIdleError) {
      handle.worker.off('error', handle.onIdleError);
      handle.onIdleError = undefined;
    }
    if (!handle.onIdleExit) return;
    handle.worker.off('exit', handle.onIdleExit);
    handle.onIdleExit = undefined;
  }

  async #terminate(handle: WorkerHandle): Promise<void> {
    if (handle.isTerminated) return;
    handle.isTerminated = true;
    this.#detachIdleListeners(handle);
    try {
      await handle.worker.terminate();
    } catch {
      // Ignore termination errors from an already-exited worker.
    } finally {
      handle.worker.stderr.unpipe(process.stderr);
    }
  }

  async #terminateAll(handles: readonly WorkerHandle[]): Promise<void> {
    await Promise.allSettled(handles.map((handle) => this.#terminate(handle)));
  }

  warmStandby(): void {
    if (
      this.#disposed ||
      this.#signal.aborted ||
      this.#idle.length > 0 ||
      this.#warming.length > 0
    ) {
      return;
    }
    this.#enqueueWarming(this.#spawnWorker());
  }

  async run(
    binding: McpWorkerBinding,
    command: GovernanceCommand,
    signal: AbortSignal,
  ): Promise<CommandResult> {
    const effectiveSignal = AbortSignal.any([
      signal,
      this.#signal,
      this.#disposeController.signal,
    ]);
    effectiveSignal.throwIfAborted();
    const handle = await this.#acquire(effectiveSignal);
    if (effectiveSignal.aborted) {
      if (!this.#disposed && !this.#signal.aborted && !handle.isTerminated) {
        this.#parkIdle(handle);
      } else {
        await this.#terminate(handle);
      }
      effectiveSignal.throwIfAborted();
    }

    const id = ++this.#sequence;
    let grace: NodeJS.Timeout | undefined;
    let wasCancelled = false;
    const cancel = () => {
      wasCancelled = true;
      if (handle.isTerminated) return;
      handle.worker.postMessage({
        kind: 'cancel',
        id,
      } satisfies McpWorkerRequest);
      grace = setTimeout(() => {
        this.#terminate(handle);
      }, this.#graceTimeoutMs).unref();
    };
    effectiveSignal.addEventListener('abort', cancel, { once: true });

    let shouldReuse = false;
    try {
      const outcome = await new Promise<{
        result: CommandResult;
        reusable: boolean;
      }>((resolve, reject) => {
        const cleanup = () => {
          handle.worker.off('message', onMessage);
          handle.worker.off('error', onError);
          handle.worker.off('exit', onExit);
        };
        const onMessage = (message: McpWorkerResponse) => {
          if (message.kind === 'ready' || message.id !== id) return;
          cleanup();
          if (message.kind === 'error') {
            reject(new Error(message.message));
          } else {
            resolve({ result: message.result, reusable: message.reusable });
          }
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onExit = (code: number) => {
          cleanup();
          reject(new Error(`MCP configuration worker exited: ${code}`));
        };
        handle.worker.on('message', onMessage);
        handle.worker.once('error', onError);
        handle.worker.once('exit', onExit);
        handle.worker.postMessage({
          kind: 'run',
          id,
          command,
          root: binding.root,
          configPath: binding.configPath,
        } satisfies McpWorkerRequest);
      });

      handle.uses += 1;
      this.#lastReusable = outcome.reusable;
      shouldReuse =
        outcome.reusable &&
        !wasCancelled &&
        !effectiveSignal.aborted &&
        !this.#disposed &&
        !this.#signal.aborted &&
        !handle.isTerminated &&
        handle.uses < this.#maxReuseCalls;
      return outcome.result;
    } finally {
      clearTimeout(grace);
      effectiveSignal.removeEventListener('abort', cancel);
      if (shouldReuse) {
        this.#parkIdle(handle);
      } else {
        await this.#terminate(handle);
        if (!this.#disposed && !this.#signal.aborted) {
          this.warmStandby();
        }
      }
    }
  }

  dispose(): Promise<void> {
    if (this.#disposePromise) return this.#disposePromise;
    this.#disposed = true;
    this.#disposeController.abort(
      this.#signal.aborted
        ? this.#signal.reason
        : new Error('MCP worker pool disposed.'),
    );
    const handles = [...this.#idle.splice(0), ...this.#warming.splice(0)];
    this.#disposePromise = this.#terminateAll(handles);
    return this.#disposePromise;
  }
}
