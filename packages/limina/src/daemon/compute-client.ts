import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { currentClientGovernanceCollector } from '../application/analysis/daemon-governance-profile';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
import { currentProfile } from '../application/analysis/observability';
import type { Interval } from '../application/analysis/observability-types';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { GovernanceCommand } from '../cli/invocation';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import type { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { OutputTargetError } from '../domain/analysis/output-target';
import { currentExecutionTaskId } from '../execution/task-context';
import {
  DaemonComputeDisconnectedError,
  DaemonGovernanceAbortedError,
} from '../preflight/daemon-bridge';
import type {
  ExecutionSelection,
  GovernanceFactsResponse,
  PrepareConsumerRequest,
  PrepareConsumerResponse,
  PrepareResponse,
  RegisteredExecutionInput,
  ScopedExecutionRequest,
  ValidateInputsRequest,
  ValidateInputsResponse,
  VerifyExecutionInput,
  VerifyExecutionRequest,
  VerifyExecutionResponse,
} from './compute-snapshot';
import {
  captureExecutionInput,
  captureExecutionSelection,
  captureScopedExecution,
  validationBatchKind,
} from './compute-snapshot';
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
  ReadGovernanceDataRequest,
  ReadGovernanceDataResponse,
  ReportGovernanceTask,
  ReportKnipPackagesRequest,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
} from './protocol';
import { frameMeasurement, send } from './protocol';
import { publicationReader } from './publication-blocks';
import type { DaemonTelemetryCollector } from './telemetry';

export class DaemonComputeExecutionError extends Error {
  override readonly name = 'DaemonComputeExecutionError';
}

interface PendingReply {
  profile: RequestProfile | undefined;
  reject: (error: Error) => void;
  receive: (message: Message) => void;
}

interface ExecutionRegistration {
  verified?: RegisteredExecutionInput;
  selected?: { scopeId: string; selection: ExecutionSelection };
}

function isExecutionMatch(
  input: VerifyExecutionInput,
  previous: VerifyExecutionInput | ExecutionSelection,
): boolean {
  const trace = currentIncrementalTrace();
  const start = trace?.now();
  const { inputs, configs, executedConfigs } = input.closure;
  const isRegistered = 'closure' in previous;
  const paths = isRegistered ? previous.closure.inputs : previous.paths;
  let visited = 0;
  let isMatch =
    paths.length === inputs.length &&
    (isRegistered
      ? isDeepStrictEqual(
          { ...previous, closure: { ...previous.closure, inputs } },
          input,
        )
      : isDeepStrictEqual(previous.configs, configs) &&
        isDeepStrictEqual(previous.executedConfigs, executedConfigs));
  while (isMatch && visited < inputs.length) {
    const file = inputs[visited];
    isMatch = typeof file === 'string' && file === paths[visited];
    visited++;
  }
  trace?.emit({
    kind: 'execution-input-list',
    target: trace.path(input.invocation.configPath),
    action: isRegistered
      ? isMatch
        ? 'reused'
        : 'changed'
      : isMatch
        ? 'matched'
        : 'fallback',
    paths: inputs.length,
    visited,
    durationUs: trace.elapsed(start),
  });
  return isMatch;
}

function selectExecution(
  input: VerifyExecutionInput,
  selected: NonNullable<ExecutionRegistration['selected']>,
): ScopedExecutionRequest | undefined {
  if (!isExecutionMatch(input, selected.selection)) return undefined;
  const { closure, invocation, snapshotId } = input;
  const { projects, references } = closure;
  const evidence = Object.hasOwn(closure, 'projects')
    ? { projects, references }
    : { references };
  return { invocation, snapshotId, scopeId: selected.scopeId, evidence };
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
  readonly #executions = new Map<string, Map<string, ExecutionRegistration>>();
  readonly #signal: AbortSignal;
  readonly #governance = new AbortController();
  readonly #telemetry: DaemonTelemetryCollector | undefined;
  #closed = false;
  #closeError: Error | undefined;
  readonly #onAbort: () => void;
  readonly governanceSignal: AbortSignal;

  constructor(
    socket: Socket,
    input: ReturnType<typeof messages>,
    signal: AbortSignal,
    telemetry?: DaemonTelemetryCollector,
  ) {
    this.#socket = socket;
    this.#signal = signal;
    this.#telemetry = telemetry;
    this.governanceSignal = AbortSignal.any([signal, this.#governance.signal]);
    this.#onAbort = () => this.close();
    signal.addEventListener('abort', this.#onAbort, { once: true });
    this.#pump(input);
  }

  async #pump(input: ReturnType<typeof messages>): Promise<void> {
    try {
      for await (const message of input) {
        // Notifications have no request id. Keep the socket alive for cleanup
        // and the final acknowledgement while foreground work unwinds.
        if (message.kind === 'workspace-changed') {
          const error = new DaemonGovernanceAbortedError(message.files);
          this.#governance.abort(error);
          this.#rejectPending(error);
          continue;
        }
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
        pending.receive(message);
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
    this.#rejectPending(error);
  }

  #rejectPending(error: Error): void {
    this.#waiting?.responses.reject(error);
    this.#waiting = undefined;
    for (const pending of this.#pending.values()) {
      pending.profile?.finish(
        this.governanceSignal.aborted ? 'cancelled' : 'disconnected',
      );
      pending.reject(error);
    }
    this.#pending.clear();
    this.#executions.clear();
  }

  #request<T extends Message['kind']>(
    message: Message & { id: string },
    expectedKind: T | readonly T[],
    queuedAt?: number,
  ): Promise<Extract<Message, { kind: T }>> {
    this.#signal.throwIfAborted();
    if (message.kind !== 'end-command') this.governanceSignal.throwIfAborted();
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
    const telemetry = this.#telemetry;
    const governanceCollector = currentClientGovernanceCollector();
    const shouldMeasure =
      telemetry !== undefined || governanceCollector !== undefined;
    const taskId = shouldMeasure ? currentExecutionTaskId() : undefined;
    const startUs = shouldMeasure ? Math.round(performance.now() * 1000) : 0;
    const recordTelemetry = (reply?: Message) => {
      if (!shouldMeasure) return;
      const interval: Interval = [
        startUs,
        Math.round(performance.now() * 1000),
      ];
      const requestFrame = frameMeasurement(outgoing);
      const replyFrame =
        reply === undefined ? undefined : frameMeasurement(reply);
      const serverTiming = reply?.serverTiming;
      const serverWorkUs = serverTiming?.workUs ?? 0;
      const bytes = (requestFrame?.bytes ?? 0) + (replyFrame?.bytes ?? 0);
      if (governanceCollector !== undefined && message.kind !== 'end-command') {
        governanceCollector.recordRpc({
          id: message.id,
          taskId,
          kind: message.kind,
          interval,
          serverWorkUs,
          bytes,
        });
      }
      if (telemetry === undefined) return;
      const computeSummary =
        reply?.kind === 'prepared' ? reply.response.computeSummary : undefined;
      telemetry.recordRpc({
        bytes,
        codecUs:
          (requestFrame?.durationUs ?? 0) +
          (serverTiming?.decodeUs ?? 0) +
          (replyFrame?.durationUs ?? 0),
        computeSummary,
        interval,
        replyKind: reply?.kind,
        requestKind: message.kind,
        serverWorkUs,
        taskId,
      });
    };
    return new Promise((resolve, reject) => {
      this.#pending.set(message.id, {
        profile,
        reject: (error) => {
          recordTelemetry();
          reject(error);
        },
        receive: (reply) => {
          // A rejected request still received a frame and may have run work.
          // Only local cancellation and transport failure lack a reply.
          recordTelemetry(reply);
          if (reply.kind === 'foreground-required') {
            profile?.finish('fallback', reply);
            reject(
              new DaemonComputeDisconnectedError(
                'Framework configuration requires the caller environment.',
                { reason: 'caller-environment' },
              ),
            );
            return;
          }
          if (reply.kind === 'failed') {
            profile?.finish('failed', reply);
            if (reply.driftPath !== undefined) {
              reject(new AnalysisInputDriftError(reply.driftPath));
            } else if (reply.outputTargetFailure) {
              reject(new OutputTargetError(reply.message));
            } else if (reply.structuredIssues?.length) {
              reject(
                new LiminaStructuredError(
                  reply.message,
                  reply.structuredIssues as readonly LiminaCheckIssue[],
                ),
              );
            } else {
              reject(new DaemonComputeExecutionError(reply.message));
            }
            return;
          }
          if (!allowed.includes(reply.kind as T)) {
            profile?.finish('failed', reply);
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
        recordTelemetry();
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

  #validationBatch(
    request: ValidateInputsRequest,
    phase: EpochInputReplay | undefined,
  ): WaitingInputs {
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
      if (phase !== undefined) {
        queueMicrotask(() => {
          if (this.#waiting?.requests === requests) this.#flushInputs();
        });
      }
    }
    return this.#waiting;
  }

  #execution(snapshotId: string, configPath: string): ExecutionRegistration {
    let targets = this.#executions.get(snapshotId);
    if (!targets) {
      targets = new Map();
      this.#executions.set(snapshotId, targets);
    }
    let target = targets.get(configPath);
    if (!target) {
      target = {};
      targets.set(configPath, target);
    }
    return target;
  }

  get isClosed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  async acquire(): Promise<void> {
    const trace = currentIncrementalTrace();
    trace?.expectDaemon();
    await this.#request(
      {
        id: randomUUID(),
        kind: 'acquire',
        ...(trace && { incremental: trace.id }),
      },
      'admitted',
    );
  }

  async beginFinish(): Promise<void> {
    await this.#request(
      { id: randomUUID(), kind: 'begin-finish' },
      'finish-approved',
    );
  }

  async endCommand(
    isPublished: boolean,
    exportPaths?: readonly string[],
  ): Promise<void> {
    const response = await this.#request(
      {
        id: randomUUID(),
        kind: 'end-command',
        published: isPublished,
        exportPaths,
      },
      'command-ended',
    );
    if (response.incremental)
      currentIncrementalTrace()?.receiveDaemon(response.incremental);
    if (response.daemonProfile)
      currentClientGovernanceCollector()?.receiveDaemonProfile(
        response.daemonProfile,
      );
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

  async readGovernanceData(
    request: ReadGovernanceDataRequest,
    rpcId?: string,
  ): Promise<ReadGovernanceDataResponse> {
    return (
      await this.#request(
        { id: rpcId ?? randomUUID(), kind: 'read-governance-data', request },
        'governance-data',
      )
    ).response;
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
  ): Promise<RequestGovernanceTaskResponse> {
    const reply = await this.#request(
      { id: request.requestId, kind: 'request-governance-task', request },
      ['governance-task-skip', 'governance-task-execute'] as const,
    );
    return reply.response;
  }

  async reportGovernanceTask(
    request: ReportGovernanceTask,
    rpcId?: string,
  ): Promise<boolean> {
    return (
      await this.#request(
        { id: rpcId ?? randomUUID(), kind: 'report-governance-task', request },
        'governance-task-reported',
      )
    ).accepted;
  }

  async reportKnipPackages(
    request: ReportKnipPackagesRequest,
    rpcId?: string,
  ): Promise<boolean> {
    return (
      await this.#request(
        { id: rpcId ?? randomUUID(), kind: 'report-knip-packages', request },
        'knip-packages-reported',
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
    this.#executions.delete(request.snapshotId);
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
    const target = this.#execution(snapshotId, invocation.configPath);
    const registered = target.verified;
    let captured: VerifyExecutionInput | undefined;
    let request: VerifyExecutionRequest;
    if (registered && isExecutionMatch(input, registered.request)) {
      request = { closureId: registered.closureId, invocation, snapshotId };
    } else {
      const { selected } = target;
      const scoped = selected && selectExecution(input, selected);
      captured =
        scoped && selected
          ? captureScopedExecution(scoped, selected.selection)
          : captureExecutionInput(input);
      request = scoped ?? captured;
    }
    const reply = await this.#request(
      { id: randomUUID(), kind: 'verify-execution', request },
      'verify-execution-result',
    );
    const { closureId } = reply.response;
    if (closureId && captured && reply.response.verified) {
      target.verified = { closureId, request: captured };
      delete target.selected;
    }
    return reply.response;
  }

  async validateInputs(
    input: ValidateInputsRequest,
    replay?: EpochInputReplay,
  ): Promise<ValidateInputsResponse> {
    const selection = captureExecutionSelection(input);
    const target =
      selection &&
      this.#execution(input.snapshotId, selection.executedConfigs[0]!);
    const request = selection ? { ...input, ...selection } : input;
    const kind = validationBatchKind(request);
    let reply: ValidateInputsResponse;
    if (
      kind === undefined ||
      (kind === 'governance' ? this.#pending.size === 0 : replay === undefined)
    ) {
      reply = (await this.#sendValidation(request))[0]!;
    } else {
      const { requests, responses } = this.#validationBatch(
        request,
        kind === 'execution' ? replay : undefined,
      );
      const index = requests.length;
      requests.push(request);
      reply = (await responses.promise)[index]!;
    }
    if (target && selection && reply.ok && reply.scopeId)
      target.selected = { scopeId: reply.scopeId, selection };
    return reply;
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
    this.#executions.delete(snapshotId);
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
    case 'build': {
      return ['checker:build'];
    }
    case 'checker': {
      return command.action === 'check'
        ? ['checker:build', 'checker:typecheck']
        : ['checker:build'];
    }
    default: {
      return ['graph:check', 'source:check', 'proof:check'];
    }
  }
}
