import { Worker } from 'node:worker_threads';
import type { CommandResult, GovernanceCommand } from '../cli/invocation';
import type { InternalProcessEntry } from '../execution/internal-process-entry';
import type {
  McpWorkerBinding,
  McpWorkerRequest,
  McpWorkerResponse,
} from './protocol';

const CANCEL_GRACE_MS = 5000;

interface Standby {
  worker: Worker;
  ready: boolean;
}

async function retire({ worker, ready }: Standby): Promise<void> {
  if (worker.threadId === -1) return;
  if (!ready) {
    // Interrupting asynchronous module evaluation can crash Node 22.
    worker.ref();
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        worker.off('message', finish);
        worker.off('exit', finish);
        resolve();
      };
      const timeout = setTimeout(finish, CANCEL_GRACE_MS);
      worker.once('message', finish);
      worker.once('exit', finish);
    });
  }
  await worker.terminate();
}

export class McpWorkerPool {
  readonly #entry: InternalProcessEntry;
  readonly #closed = new AbortController();
  readonly #exits = new Set<Promise<void>>();
  #standby?: Standby;

  constructor(entry: InternalProcessEntry, connection: AbortSignal) {
    this.#entry = entry;
    const close = () => this.dispose(connection.reason);
    if (connection.aborted) close();
    else connection.addEventListener('abort', close, { once: true });
  }

  #spawn(): Standby {
    const worker = new Worker(this.#entry.args.at(-1)!, {
      execArgv: this.#entry.args.slice(0, -1),
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.pipe(process.stderr, { end: false });
    const standby = { worker, ready: false };
    worker.once('message', () => {
      standby.ready = true;
    });
    const discard = () => {
      if (this.#standby === standby) this.#standby = undefined;
    };
    worker.once('error', discard);
    const exited = Promise.withResolvers<void>();
    this.#exits.add(exited.promise);
    worker.once('exit', () => {
      discard();
      worker.stderr.unpipe(process.stderr);
      this.#exits.delete(exited.promise);
      exited.resolve();
    });
    return standby;
  }

  warmStandby(): void {
    if (this.#closed.signal.aborted || this.#standby) return;
    this.#standby = this.#spawn();
    this.#standby.worker.unref();
  }

  async run(
    binding: McpWorkerBinding,
    command: GovernanceCommand,
    request: AbortSignal,
  ): Promise<CommandResult> {
    const signal = AbortSignal.any([request, this.#closed.signal]);
    signal.throwIfAborted();
    // Only an unused worker can be shared. Node's resolver caches survive
    // config evaluation even when the config has no visible side effects.
    const handle = this.#standby ?? this.#spawn();
    this.#standby = undefined;
    const { worker } = handle;
    worker.ref();
    const result = Promise.withResolvers<CommandResult>();
    const start = () => {
      worker.postMessage({
        kind: 'run',
        ...binding,
        command,
      } satisfies McpWorkerRequest);
    };
    const onMessage = (message: McpWorkerResponse) => {
      if (message.kind === 'ready') start();
      else if (message.kind === 'error')
        result.reject(new Error(message.message));
      else result.resolve(message.result);
    };
    let grace: NodeJS.Timeout | undefined;
    const cancel = () => {
      if (!handle.ready) {
        result.reject(signal.reason);
        return;
      }
      worker.postMessage({ kind: 'cancel' } satisfies McpWorkerRequest);
      grace = setTimeout(
        () => result.reject(signal.reason),
        CANCEL_GRACE_MS,
      ).unref();
    };
    try {
      this.warmStandby();
      signal.addEventListener('abort', cancel, { once: true });
      worker.once('error', result.reject);
      worker.once('exit', (code) => {
        result.reject(new Error(`MCP configuration worker exited: ${code}`));
      });
      worker.on('message', onMessage);
      if (handle.ready) start();
      return await result.promise;
    } finally {
      clearTimeout(grace);
      signal.removeEventListener('abort', cancel);
      worker.off('message', onMessage);
      await retire(handle);
    }
  }

  async dispose(
    reason: unknown = new Error('MCP worker pool disposed.'),
  ): Promise<void> {
    this.#closed.abort(reason);
    const standby = this.#standby;
    this.#standby = undefined;
    if (standby) await retire(standby);
    await Promise.all(this.#exits);
  }
}
