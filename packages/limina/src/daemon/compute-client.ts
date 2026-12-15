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

export class DaemonComputeClient {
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
    const reply = await this.#request(
      { id: randomUUID(), kind: 'validate-inputs', request },
      'validate-inputs-result',
    );
    return reply.response;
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
