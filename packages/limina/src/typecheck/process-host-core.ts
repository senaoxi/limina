import type { ChildProcess } from 'node:child_process';
import {
  type CheckerHostResponse,
  type CheckerHostSpawnMeasurement,
  type CheckerHostSpawnSpec,
  type CheckerOutput,
  createCancelledCheckerMeasurement,
  isCheckerHostResponse,
  spawnAndMeasure,
} from './host-protocol';
import {
  ownChildProcessTree,
  terminateChildProcessTree,
  waitForChildProcessTreeTermination,
} from './process-tree';

export type CheckerHostDegradationListener = (reason: string) => void;

const state = { isDegradationNoticeSent: false };

export function notifyCheckerHostDegraded(
  reason: string,
  listener: CheckerHostDegradationListener | undefined,
): void {
  if (state.isDegradationNoticeSent) return;
  state.isDegradationNoticeSent = true;
  listener?.(reason);
}

export function resetCheckerHostDegradationNotice(): void {
  state.isDegradationNoticeSent = false;
}

type HostResult = Extract<CheckerHostResponse, { type: 'result' }>;
type HostPhase =
  | 'awaiting-ready'
  | 'ready'
  | 'dispatch-started'
  | 'settling'
  | 'settled';

export interface CheckerHostOptions {
  onOutput?: CheckerOutput;
  onChild?: (child: ChildProcess) => void;
  onProtocolMessage?: (message: unknown) => void;
  signal?: AbortSignal;
  startedAt: number;
}

/**
One already-owned process group, with no retry after a launch attempt.
*/
export class CheckerProcessHost {
  readonly #controller = new AbortController();
  readonly #completion: Promise<CheckerHostSpawnMeasurement>;
  readonly #requested = Promise.withResolvers<void>();
  #request?: {
    spec: CheckerHostSpawnSpec;
    onDegraded?: CheckerHostDegradationListener;
  };
  #dispatch?: () => void;

  constructor(child: ChildProcess, options: CheckerHostOptions) {
    this.#completion = this.#run(child, options);
  }

  #run(
    child: ChildProcess,
    options: CheckerHostOptions,
  ): Promise<CheckerHostSpawnMeasurement> {
    const releaseOwnership = ownChildProcessTree(child);
    options.onChild?.(child);
    const signal =
      options.signal === undefined
        ? this.#controller.signal
        : AbortSignal.any([options.signal, this.#controller.signal]);
    let phase: HostPhase = 'awaiting-ready';
    let result: HostResult | undefined;
    let cancelled: CheckerHostSpawnMeasurement | undefined;
    let cleanupTimer: NodeJS.Timeout | undefined;
    const closed = new Promise<void>((resolve) => child.once('close', resolve));

    return new Promise((resolve) => {
      const finish = async (error?: Error): Promise<void> => {
        if (phase === 'settling' || phase === 'settled') return;
        const hasStartedDispatch = phase === 'dispatch-started';
        phase = 'settling';
        clearTimeout(cleanupTimer);
        // An unused supervisor has no command to shut down gracefully.
        if (
          this.#request === undefined &&
          signal.aborted &&
          child.pid !== undefined
        )
          child.kill('SIGKILL');
        terminateChildProcessTree(child);
        const cleanupError = await waitForChildProcessTreeTermination(child);
        if (cleanupError === undefined) await closed;
        releaseOwnership();
        // A supervisor can fail before authorization. Only a real request can
        // authorize a warning or direct fallback. Disposal wakes this wait too.
        if (this.#request === undefined) await this.#requested.promise;
        let measurement: CheckerHostSpawnMeasurement;
        if (signal.aborted)
          cancelled ??= createCancelledCheckerMeasurement(signal);
        if (cleanupError !== undefined) {
          measurement = { status: 1, error: cleanupError, durationMs: 0 };
        } else if (cancelled !== undefined) {
          measurement = {
            ...cancelled,
            ...(result !== undefined && {
              commandDurationMs: result.commandDurationMs,
            }),
          };
        } else if (!hasStartedDispatch && this.#request !== undefined) {
          try {
            notifyCheckerHostDegraded(
              `${error?.message ?? 'checker supervisor unavailable'} — executing directly before dispatch`,
              this.#request.onDegraded,
            );
            // Cleanup can yield. Cancellation must be checked again by the direct owner.
            measurement = await spawnAndMeasure(this.#request.spec, {
              signal,
              onChild: options.onChild,
              onOutput: options.onOutput,
            });
          } catch (error) {
            measurement = {
              status: 1,
              durationMs: 0,
              error: error instanceof Error ? error : new Error(String(error)),
            };
          }
        } else if (error !== undefined || result === undefined) {
          measurement = {
            status: 1,
            durationMs: 0,
            error:
              error ??
              new Error(
                'Checker supervisor exited without a result; execution status is unknown.',
              ),
          };
        } else {
          measurement = {
            status: result.status,
            durationMs: 0,
            commandDurationMs: result.commandDurationMs,
            ...(result.errorMessage !== undefined && {
              error: new Error(result.errorMessage),
            }),
          };
        }
        signal.removeEventListener('abort', handleAbort);
        this.#dispatch = undefined;
        phase = 'settled';
        resolve({
          ...measurement,
          durationMs: performance.now() - options.startedAt,
        });
      };
      const fail = (reason: string): void => {
        finish(new Error(reason));
      };
      const handleAbort = (): void => {
        cancelled ??= createCancelledCheckerMeasurement(signal);
        this.#requested.resolve();
        finish();
      };
      this.#dispatch = () => {
        if (phase !== 'ready' || this.#request === undefined) return;
        phase = 'dispatch-started';
        const { beforeDispatch, ...request } = this.#request.spec;
        try {
          beforeDispatch?.(child.pid!);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if (signal.aborted) return;
        try {
          child.send({ ...request, type: 'spawn' }, (error) => {
            if (error !== null)
              fail(
                `Checker supervisor launch transport failed: ${error.message}`,
              );
          });
        } catch (error) {
          fail(`Checker supervisor launch transport failed: ${String(error)}`);
        }
      };
      child.on('message', (message: unknown) => {
        options.onProtocolMessage?.(message);
        if (phase === 'settling' || phase === 'settled') return;
        if (!isCheckerHostResponse(message)) {
          fail('Checker supervisor sent an invalid protocol message.');
        } else if (phase === 'awaiting-ready' && message.type === 'ready') {
          phase = 'ready';
          this.#dispatch?.();
        } else if (
          phase === 'dispatch-started' &&
          result === undefined &&
          message.type === 'result'
        ) {
          result = message;
          // A well-behaved supervisor exits after sending. A stuck one still has
          // a bounded cleanup path; receipt alone never releases the target.
          cleanupTimer = setTimeout(() => {
            finish();
          }, 1000);
        } else {
          fail('Checker supervisor sent an unexpected protocol message.');
        }
      });
      child.once('error', (error) => {
        finish(error);
      });
      child.once('close', () => {
        finish();
      });
      child.once('disconnect', () => {
        if (result === undefined)
          fail(
            'Checker supervisor channel closed before a result; execution status is unknown.',
          );
      });
      signal.addEventListener('abort', handleAbort, { once: true });
      if (signal.aborted) handleAbort();
    });
  }
  async dispose(): Promise<void> {
    this.#controller.abort(new Error('Checker supervisor disposed.'));
    await this.#completion;
  }

  spawnMeasured(
    spec: CheckerHostSpawnSpec,
    onDegraded: CheckerHostDegradationListener | undefined,
  ): Promise<CheckerHostSpawnMeasurement> {
    if (this.#request !== undefined)
      throw new Error('Checker supervisor already has a request.');
    this.#request = { spec, onDegraded };
    this.#requested.resolve();
    this.#dispatch?.();
    return this.#completion;
  }
}
