import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { currentProfile } from '../application/analysis/observability';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { GovernanceCommand } from '../cli/invocation';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import type {
  GovernanceExecutionPlan,
  PlanBinding,
  PlanRequest,
} from '../governance/plan';
import { DaemonComputeDisconnectedError } from '../preflight/daemon-bridge';
import type {
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionRequest,
  VerifyExecutionResponse,
} from './compute-snapshot';
import type { messages } from './protocol';
import {
  frameMeasurement,
  type Message,
  type PrepareRequest,
  send,
} from './protocol';

export class DaemonComputeExecutionError extends Error {
  override readonly name = 'DaemonComputeExecutionError';
}

interface PendingReply {
  reject: (error: Error) => void;
  resolve: (message: Message) => void;
}

interface WaitingPlans {
  snapshotId: string;
  plans: PlanBinding[];
  responses: PromiseWithResolvers<readonly ValidateInputsResponse[]>;
  send: () => void;
}

export class DaemonComputeClient {
  #waiting?: WaitingPlans;
  readonly #socket: Socket;
  readonly #pending = new Map<string, PendingReply>();
  readonly #signal: AbortSignal;
  #closed = false;
  #closeError: Error | undefined;
  readonly #onAbort: () => void;

  constructor(
    socket: Socket,
    input: ReturnType<typeof messages>,
    signal: AbortSignal,
  ) {
    this.#socket = socket;
    this.#signal = signal;
    this.#onAbort = () => this.close();
    signal.addEventListener('abort', this.#onAbort, { once: true });
    this.#pump(input);
  }

  async #pump(input: ReturnType<typeof messages>): Promise<void> {
    try {
      for await (const message of input) {
        if (
          !(
            'id' in message &&
            typeof message.id === 'string' &&
            this.#pending.has(message.id)
          )
        ) {
          continue;
        }

        const pending = this.#pending.get(message.id)!;
        this.#pending.delete(message.id);
        if (this.#pending.size === 0) this.#flushPlans();
        if (message.kind === 'failed') {
          if (message.driftPath !== undefined) {
            pending.reject(new AnalysisInputDriftError(message.driftPath));
          } else if (
            message.structuredIssues !== undefined &&
            message.structuredIssues.length > 0
          ) {
            pending.reject(
              new LiminaStructuredError(
                message.message,
                message.structuredIssues as readonly LiminaCheckIssue[],
              ),
            );
          } else {
            pending.reject(new DaemonComputeExecutionError(message.message));
          }
        } else {
          pending.resolve(message);
        }
      }
      this.#failAll(
        new DaemonComputeDisconnectedError(
          'Daemon disconnected during pure compute.',
        ),
      );
    } catch (error) {
      this.#failAll(
        new DaemonComputeDisconnectedError(
          'Daemon connection failed during pure compute.',
          { cause: error },
        ),
      );
    }
  }

  #failAll(error: Error): void {
    this.#signal.removeEventListener('abort', this.#onAbort);
    this.#closed = true;
    this.#closeError ??= error;
    this.#waiting?.responses.reject(error);
    this.#waiting = undefined;
    for (const pending of this.#pending.values()) {
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #request<T extends Message['kind']>(
    message: Message & { id: string },
    expectedKind: T,
  ): Promise<Extract<Message, { kind: T }>> {
    this.#signal.throwIfAborted();
    this.#flushPlans();
    if (this.isClosed) {
      return Promise.reject(
        this.#closeError ??
          new DaemonComputeDisconnectedError('Daemon client is closed.'),
      );
    }
    const observer = currentProfile();
    const started = performance.now();
    return new Promise((resolve, reject) => {
      this.#pending.set(message.id, {
        reject,
        resolve: (reply) => {
          if (observer) {
            observer.metric(
              `daemon.ipc.${message.kind}.roundtrip`,
              ['invocation'],
              'us',
              Math.round((performance.now() - started) * 1000),
            );
            for (const frame of [message, reply]) {
              const measurement = frameMeasurement(frame);
              if (!measurement) continue;
              const key = `daemon.ipc.${frame.kind}`;
              observer.metric(
                `${key}.bytes`,
                ['invocation'],
                'bytes',
                measurement.bytes,
              );
              observer.metric(`${key}.frames`, ['invocation'], 'calls', 1);
              observer.metric(
                `${key}.${frame === reply ? 'decode' : 'encode'}`,
                ['invocation'],
                'us',
                measurement.durationUs,
              );
            }
          }
          if (reply.kind !== expectedKind) {
            reject(
              new DaemonComputeDisconnectedError(
                `Unexpected daemon reply "${reply.kind}" (expected "${expectedKind}").`,
              ),
            );
            return;
          }
          resolve(reply as Extract<Message, { kind: T }>);
        },
      });
      try {
        send(this.#socket, message);
      } catch (error) {
        this.#pending.delete(message.id);
        reject(
          new DaemonComputeDisconnectedError('Failed to send daemon request.', {
            cause: error,
          }),
        );
      }
    });
  }

  #flushPlans(): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.send();
  }

  async #sendValidation(
    request: ValidateInputsRequest,
    peers?: readonly PlanBinding[],
  ): Promise<readonly ValidateInputsResponse[]> {
    const reply = await this.#request(
      { id: randomUUID(), kind: 'validate-inputs', request, peers },
      'validate-inputs-result',
    );
    if (
      !Array.isArray(reply.responses) ||
      reply.responses.length !== 1 + (peers?.length ?? 0)
    )
      throw new DaemonComputeDisconnectedError('Incomplete input validation.');
    return reply.responses;
  }

  get isClosed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  async acquire(): Promise<void> {
    await this.#request({ id: randomUUID(), kind: 'acquire' }, 'admitted');
  }

  async prepare(request: PrepareRequest): Promise<PrepareResponse> {
    const reply = await this.#request(
      { id: randomUUID(), kind: 'prepare', request },
      'prepared',
    );
    return reply.response;
  }

  async prepareConsumer(
    request: PrepareConsumerRequest,
  ): Promise<PrepareConsumerResponse> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'prepare-consumer', request },
        'consumer-prepared',
      )
    ).response;
  }

  async planGovernance(request: PlanRequest): Promise<GovernanceExecutionPlan> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'plan-governance', request },
        'governance-plan',
      )
    ).plan;
  }

  async readPlanInputs(
    request: PlanBinding & { offset: number },
  ): Promise<GovernanceFactsResponse> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'read-plan-inputs', request },
        'plan-inputs',
      )
    ).response;
  }

  async completeGovernance(request: PlanBinding): Promise<void> {
    await this.#request(
      { id: randomUUID(), kind: 'complete-governance', request },
      'governance-completed',
    );
  }

  async commitGovernance(
    request: PlanBinding & { revision: string },
  ): Promise<boolean> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'commit-governance', request },
        'governance-committed',
      )
    ).retained;
  }

  async verifyExecution(
    request: VerifyExecutionRequest,
  ): Promise<VerifyExecutionResponse> {
    const reply = await this.#request(
      { id: randomUUID(), kind: 'verify-execution', request },
      'verify-execution-result',
    );
    return reply.response;
  }

  async validateInputs(
    request: ValidateInputsRequest,
  ): Promise<ValidateInputsResponse> {
    if (
      request.mode !== 'governance' ||
      request.except !== undefined ||
      this.#pending.size === 0
    )
      return (await this.#sendValidation(request))[0]!;

    // Coalesce only strict reads already waiting behind another request.
    // Drain outstanding replies or flush before any intervening send.
    if (this.#waiting?.snapshotId !== request.snapshotId) {
      this.#flushPlans();
      const plans: PlanBinding[] = [];
      const responses =
        Promise.withResolvers<readonly ValidateInputsResponse[]>();
      const observer = currentProfile();
      const queuedAt = performance.now();
      this.#waiting = {
        snapshotId: request.snapshotId,
        plans,
        responses,
        send: AsyncLocalStorage.bind(() => {
          observer?.metric(
            'daemon.ipc.validate-inputs.queue',
            ['invocation'],
            'us',
            Math.round((performance.now() - queuedAt) * 1000),
          );
          observer?.metric(
            'daemon.ipc.validate-inputs.merged',
            ['invocation'],
            'calls',
            plans.length - 1,
          );
          responses.resolve(this.#sendValidation(request, plans.slice(1)));
        }),
      };
    }
    const { plans, responses } = this.#waiting;
    const index = plans.length;
    plans.push(request.plan);
    return (await responses.promise)[index]!;
  }

  async commitPublication(options: {
    publishedIndexBytes: Uint8Array;
    snapshotId: string;
  }): Promise<boolean> {
    if (this.isClosed) return false;
    try {
      const reply = await this.#request(
        {
          id: randomUUID(),
          kind: 'commit-publication',
          publishedIndexBytes: options.publishedIndexBytes,
          snapshotId: options.snapshotId,
        },
        'committed',
      );
      return reply.retained;
    } catch {
      return false;
    }
  }

  releaseSnapshot(snapshotId: string): void {
    if (this.isClosed || !this.#socket.writable) return;
    try {
      this.#flushPlans();
      send(this.#socket, { kind: 'release-snapshot', snapshotId });
    } catch {
      // Socket teardown also releases owned snapshots on the server.
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#signal.removeEventListener('abort', this.#onAbort);
    this.#socket.destroy();
    this.#failAll(
      new DaemonComputeDisconnectedError('Daemon compute client closed.'),
    );
  }
}

export function commandCapabilitiesForPrepare(
  command: GovernanceCommand,
): readonly GovernanceCapabilityId[] {
  switch (command.name) {
    case 'check': {
      return ['graph:check', 'source:check', 'proof:check'];
    }
    case 'graph': {
      return command.action === 'export'
        ? ['dependency-graph']
        : [command.action === 'prepare' ? 'graph:prepare' : 'graph:check'];
    }
    case 'source': {
      return ['source:check'];
    }
    case 'proof': {
      return ['proof:check'];
    }
    default: {
      return ['graph:check', 'source:check', 'proof:check'];
    }
  }
}
