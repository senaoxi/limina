import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { currentProfile } from '../application/analysis/observability';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { GovernanceCommand } from '../cli/invocation';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { DaemonComputeDisconnectedError } from '../preflight/daemon-bridge';
import type {
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  RegisteredExecutionInput,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionInput,
  VerifyExecutionResponse,
} from './compute-snapshot';
import { captureExecutionInput, validationBatchKind } from './compute-snapshot';
import type { FactBinding, FactManifest, FactRequest } from './fact-manifest';
import { profileRequest, type RequestProfile } from './ipc-profile';
import type {
  BindWorkspaceRequest,
  BindWorkspaceResponse,
  MaterializeArtifactsRequest,
  MaterializeArtifactsResponse,
  Message,
  messages,
  PrepareRequest,
  ReportGovernanceTask,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
} from './protocol';
import { send } from './protocol';
import { publicationReader } from './publication-blocks';

export class DaemonComputeExecutionError extends Error {
  override readonly name = 'DaemonComputeExecutionError';
}

interface PendingReply {
  profile: RequestProfile | undefined;
  reject: (error: Error) => void;
  resolve: (message: Message) => void;
}

interface WaitingInputs {
  snapshotId: string;
  replay: EpochInputReplay | undefined;
  requests: ValidateInputsRequest[];
  responses: PromiseWithResolvers<readonly ValidateInputsResponse[]>;
  send: () => void;
}

export class DaemonComputeClient {
  #waiting?: WaitingInputs;
  readonly #socket: Socket;
  readonly #pending = new Map<string, PendingReply>();
  readonly #closures = new Map<string, Map<string, RegisteredExecutionInput>>();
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
        if (message.kind === 'response-timing') {
          pending.profile?.receive(message);
          continue;
        }
        this.#pending.delete(message.id);
        if (message.kind === 'foreground-required') {
          pending.profile?.finish('fallback', message);
          pending.reject(
            new DaemonComputeDisconnectedError(
              'Framework configuration requires the caller environment.',
              { reason: 'caller-environment' },
            ),
          );
        } else if (message.kind === 'failed') {
          pending.profile?.finish('failed', message);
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
        if (this.#pending.size === 0) this.#flushInputs();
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
      pending.profile?.finish(
        this.#signal.aborted ? 'cancelled' : 'disconnected',
      );
      pending.reject(error);
    }
    this.#pending.clear();
    this.#closures.clear();
  }

  #request<T extends Message['kind']>(
    message: Message & { id: string },
    expectedKind: T | readonly T[],
    queuedAt?: number,
  ): Promise<Extract<Message, { kind: T }>> {
    this.#signal.throwIfAborted();
    this.#flushInputs();
    if (this.isClosed) {
      return Promise.reject(
        this.#closeError ??
          new DaemonComputeDisconnectedError('Daemon client is closed.'),
      );
    }
    const allowed = Array.isArray(expectedKind)
      ? expectedKind
      : ([expectedKind] as readonly T[]);
    const observer = currentProfile();
    const outgoing = observer ? { ...message, trace: true } : message;
    const profile = observer && profileRequest(observer, outgoing, queuedAt);
    return new Promise((resolve, reject) => {
      this.#pending.set(message.id, {
        profile,
        reject,
        resolve: (reply) => {
          if (!allowed.includes(reply.kind as T)) {
            profile?.finish('failed');
            reject(
              new DaemonComputeDisconnectedError(
                `Unexpected daemon reply "${reply.kind}" (expected "${allowed.join('" | "')}").`,
              ),
            );
            return;
          }
          profile?.finish('success', reply);
          resolve(reply as Extract<Message, { kind: T }>);
        },
      });
      try {
        send(this.#socket, outgoing);
      } catch (error) {
        this.#pending.delete(message.id);
        profile?.finish('failed');
        reject(
          new DaemonComputeDisconnectedError('Failed to send daemon request.', {
            cause: error,
          }),
        );
      }
    });
  }

  #flushInputs(): void {
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.send();
  }

  async #sendValidation(
    request: ValidateInputsRequest,
    peers?: readonly ValidateInputsRequest[],
    queuedAt?: number,
  ): Promise<readonly ValidateInputsResponse[]> {
    const reply = await this.#request(
      { id: randomUUID(), kind: 'validate-inputs', request, peers },
      'validate-inputs-result',
      queuedAt,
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

  async bindWorkspace(
    request: BindWorkspaceRequest,
  ): Promise<BindWorkspaceResponse> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'bind-workspace', request },
        'workspace-bound',
      )
    ).response;
  }

  async validateWorkspace(): Promise<void> {
    await this.#request(
      { id: randomUUID(), kind: 'validate-workspace' },
      'workspace-validated',
    );
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
  ): Promise<RequestGovernanceTaskResponse> {
    const reply = await this.#request(
      { id: randomUUID(), kind: 'request-governance-task', request },
      ['governance-task-skip', 'governance-task-execute'] as const,
    );
    if (reply.kind === 'governance-task-skip') {
      return {
        dataVersion: reply.dataVersion,
        kind: 'skip',
        ...(reply.summary !== undefined && { summary: reply.summary }),
        ...(reply.telemetry !== undefined && { telemetry: reply.telemetry }),
      };
    }
    return {
      dataVersion: reply.dataVersion,
      kind: 'execute',
      ...(reply.reuseClientData !== undefined && {
        reuseClientData: reply.reuseClientData,
      }),
      ...(reply.payload !== undefined && { payload: reply.payload }),
      ...(reply.telemetry !== undefined && { telemetry: reply.telemetry }),
    };
  }

  async reportGovernanceTask(request: ReportGovernanceTask): Promise<boolean> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'report-governance-task', request },
        'governance-task-reported',
      )
    ).accepted;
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
    this.#closures.delete(request.snapshotId);
    return (
      await this.#request(
        { id: randomUUID(), kind: 'prepare-consumer', request },
        'consumer-prepared',
      )
    ).response;
  }

  async materializeArtifacts(
    request: MaterializeArtifactsRequest,
  ): Promise<MaterializeArtifactsResponse> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'materialize-artifacts', request },
        'artifacts-materialized',
      )
    ).response;
  }

  async openFacts(request: FactRequest): Promise<FactManifest> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'open-facts', request },
        'fact-manifest',
      )
    ).manifest;
  }

  async readFactPage(
    request: FactBinding & { offset: number },
  ): Promise<GovernanceFactsResponse> {
    return (
      await this.#request(
        { id: randomUUID(), kind: 'read-fact-page', request },
        'fact-page',
      )
    ).response;
  }

  async validateFacts(request: FactBinding): Promise<void> {
    await this.#request(
      { id: randomUUID(), kind: 'validate-facts', request },
      'facts-validated',
    );
  }

  async verifyExecution(
    input: VerifyExecutionInput,
  ): Promise<VerifyExecutionResponse> {
    const { invocation, snapshotId } = input;
    let closures = this.#closures.get(snapshotId);
    if (!closures) {
      closures = new Map();
      this.#closures.set(snapshotId, closures);
    }
    const registered = closures.get(invocation.configPath);
    const request =
      registered && isDeepStrictEqual(registered.request, input)
        ? { closureId: registered.closureId, invocation, snapshotId }
        : captureExecutionInput(input);
    const reply = await this.#request(
      { id: randomUUID(), kind: 'verify-execution', request },
      'verify-execution-result',
    );
    const { closureId } = reply.response;
    if (closureId && 'closure' in request)
      closures.set(request.invocation.configPath, { closureId, request });
    return reply.response;
  }

  async validateInputs(
    request: ValidateInputsRequest,
    replay?: EpochInputReplay,
  ): Promise<ValidateInputsResponse> {
    const kind = validationBatchKind(request);
    if (
      kind === undefined ||
      (kind === 'governance' ? this.#pending.size === 0 : replay === undefined)
    )
      return (await this.#sendValidation(request))[0]!;

    const phase = kind === 'execution' ? replay : undefined;
    if (
      this.#waiting?.snapshotId !== request.snapshotId ||
      this.#waiting.replay !== phase
    ) {
      this.#flushInputs();
      const requests: ValidateInputsRequest[] = [];
      const responses =
        Promise.withResolvers<readonly ValidateInputsResponse[]>();
      const queuedAt = currentProfile()?.now();
      this.#waiting = {
        snapshotId: request.snapshotId,
        replay: phase,
        requests,
        responses,
        send: AsyncLocalStorage.bind(() => {
          responses.resolve(
            this.#sendValidation(request, requests.slice(1), queuedAt),
          );
        }),
      };
      if (kind === 'execution') {
        queueMicrotask(() => {
          if (this.#waiting?.requests === requests) this.#flushInputs();
        });
      }
    }
    const { requests, responses } = this.#waiting;
    const index = requests.length;
    requests.push(request);
    return (await responses.promise)[index]!;
  }

  publicationReader(
    snapshotId: string,
    batches: readonly (readonly string[])[],
  ): ReturnType<typeof publicationReader> {
    return publicationReader(snapshotId, batches, async (request) => {
      const reply = await this.#request(
        { id: randomUUID(), kind: 'read-publication', request },
        'publication-chunk',
      );
      return reply.bytes;
    });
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
    this.#closures.delete(snapshotId);
    if (this.isClosed || !this.#socket.writable) return;
    try {
      this.#flushInputs();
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
    case 'checker': {
      return ['checker:build'];
    }
    default: {
      return ['graph:check', 'source:check', 'proof:check'];
    }
  }
}
