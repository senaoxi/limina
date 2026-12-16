import type { ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import { withCheckFileDigests } from '#utils/file-digest';
import { withRequestSignal } from '#utils/request-signal';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { effectiveConfigVersion } from '../config/analysis-version';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import {
  assertObservedGraphInputsStable,
  assertRemainingGraphInputsStable,
} from '../core/analysis-cache/execution-inputs';
import { isExecutionComplete } from '../core/build-graph/candidate-completeness-seal';
import {
  captureProducerBuildInputs,
  issueProducerBuildReceipt,
  type ProducerBuildInputs,
  type ProducerBuildReceipt,
} from '../core/build-graph/producer-receipt';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { collectDependencyGraph } from '../dependency-graph/runner';
import type {
  GovernanceExecutionPlan,
  PlanBinding,
  PlanRequest,
} from '../governance/plan';
import { LiminaPreflightManager } from '../preflight';
import type { StagedDetachedPublication } from '../preflight/analysis-cache-store';
import { executionCompilationDiagnostics } from '../typecheck/admission/compilation';
import type { ExecutionReferenceClosure } from '../typecheck/admission/reference-closure';
import type { TypecheckTarget } from '../typecheck/target-types';
import {
  captureDaemonProfileTelemetry,
  captureExecutionInput,
  type DaemonProfileTelemetry,
  type GovernanceFactsResponse,
  type PrepareConsumerRequest,
  type PrepareConsumerResponse,
  type PrepareResponse,
  type RegisteredExecutionInput,
  sanitizeGraphRoute,
  serializePreparedGraph,
  type ValidateInputsRequest,
  type ValidateInputsResponse,
  validationBatchKind,
  type VerifyExecutionInput,
  type VerifyExecutionRequest,
  type VerifyExecutionResponse,
} from './compute-snapshot';
import { endpoint } from './endpoint';
import {
  GovernancePlanner,
  type LiveGovernancePlan,
} from './governance-planner';
import { IdlePrewarm, type PrewarmBinding } from './prewarm';
import type { PrepareRequest } from './protocol';
import {
  publicationChunk,
  publicationForTransfer,
  type PublicationRead,
} from './publication-blocks';
import { SelectedExecutionInputs } from './selected-execution-inputs';
import type { WorkspaceSession } from './session';

export interface ComputedSnapshot {
  readonly proofInputs?: EpochInputs;
  readonly capabilities: readonly GovernanceCapabilityId[];
  readonly config: ResolvedLiminaConfig;
  readonly entryRoutes?: PrepareResponse['entryRoutes'];
  readonly expectedSourceFiles?: readonly string[];
  readonly generation: number;
  readonly graph: PreparedTsconfigGraph;
  readonly graphRoute?: PrepareResponse['graphRoute'];
  readonly graphRoutes?: PrepareResponse['graphRoutes'];
  readonly hasSvelteCheckProjects: boolean;
  readonly packageOwners: NonNullable<PrepareResponse['packageOwners']>;
  readonly preflight: LiminaPreflightManager;
  readonly storePath: string | undefined;
  readonly telemetry?: DaemonProfileTelemetry;
  readonly workspaceContext: NonNullable<PrepareResponse['workspaceContext']>;
  readonly workspaceDependencyDeclarations: NonNullable<
    PrepareResponse['workspaceDependencyDeclarations']
  >;
  readonly workspacePackages: NonNullable<PrepareResponse['workspacePackages']>;
}

interface LiveSnapshotHandle {
  readonly closures: Map<string, RegisteredExecutionInput>;
  readonly scopes: Map<string, SelectedExecutionInputs>;
  readonly plans: Map<string, LiveGovernancePlan>;
  aborted: boolean;
  readonly generation: number;
  readonly snapshot: ComputedSnapshot;
  readonly producer?: {
    readonly baseline: ProducerBuildInputs;
    readonly request: PrepareRequest;
  };
  stagedPublication?: StagedDetachedPublication;
}

function readPhysicalRevision(
  filePath: string | undefined,
): string | undefined {
  if (filePath === undefined) return undefined;
  try {
    const bytes = readFileSync(filePath);
    return createHash('sha256').update(bytes).digest('hex');
  } catch {
    return undefined;
  }
}

export class DaemonComputeService {
  readonly #planner: GovernancePlanner;
  readonly #root: string;
  readonly #session: WorkspaceSession;
  readonly #liveHandles = new Map<string, LiveSnapshotHandle>();
  readonly #prewarm: IdlePrewarm;

  constructor(options: {
    root: string;
    session: WorkspaceSession;
    identity?: string;
  }) {
    this.#root = options.root;
    this.#session = options.session;
    this.#planner = new GovernancePlanner(options.session);
    this.#prewarm = new IdlePrewarm({
      ...options,
      run: (binding, signal) => this.#runBackgroundPrewarm(binding, signal),
    });
  }

  async #runBackgroundPrewarm(
    binding: PrewarmBinding,
    signal: AbortSignal,
  ): Promise<void> {
    const snapshot = await this.#computePreparedSnapshot({
      capabilities: binding.capabilities,
      command: binding.command,
      config: receiveConfig(binding.configBuffer),
      force: false,
      prewarm: true,
      profile: false,
      purpose: 'auto',
      signal,
    });
    try {
      // Only a foreground build can establish new producer declarations.
      if (snapshot.graph.purpose !== 'complete') return;
      await setImmediate(undefined, { signal });
      snapshot.preflight.assertExecutionConfigurationStable();
      await withRequestSignal(signal, () =>
        withCheckFileDigests(() =>
          withRawSourceConfigCache(() =>
            this.#session.cache.run(
              () =>
                this.#planner.prewarm(snapshot, binding.capabilities, signal),
              'prewarm',
            ),
          ),
        ),
      );
    } finally {
      snapshot.preflight.dispose();
    }
  }

  async #computePreparedSnapshot(options: {
    prewarm?: boolean;
    detached?: boolean;
    capabilities: readonly GovernanceCapabilityId[];
    config: ResolvedLiminaConfig;
    force: boolean;
    command: PrepareRequest['command'];
    consumer?: {
      readonly preflight: LiminaPreflightManager;
      readonly receipt: ProducerBuildReceipt;
    };
    profile: boolean;
    purpose: 'auto' | 'complete' | 'producer-build';
    signal: AbortSignal;
  }): Promise<ComputedSnapshot> {
    const { command, config, force, signal } = options;
    const subscriptionPlan = planCapabilitySubscriptions(
      options.capabilities.length > 0
        ? [...options.capabilities]
        : ['graph:check', 'source:check', 'proof:check'],
    );
    const observer = options.profile
      ? new AnalysisObserver('daemon.prepare', performance.now())
      : undefined;
    observer?.setRoot(config.rootDir);

    const owner =
      config.cache === false
        ? undefined
        : options.consumer
          ? 'consumer'
          : 'prepare';
    const runCore = () =>
      withRequestSignal(signal, () =>
        withCheckFileDigests(() =>
          withRawSourceConfigCache(() =>
            this.#session.cache.run(async () => {
              signal.throwIfAborted();
              const generation = this.#session.cache.generation;
              const preflight =
                options.consumer?.preflight ??
                new LiminaPreflightManager({
                  analysisCache:
                    config.cache !== false &&
                    (options.detached ? 'detached' : 'read-only'),
                  config,
                  forceAnalysisCache: force,
                  signal,
                  subscriptionPlan,
                });
              try {
                if (options.consumer !== undefined) {
                  await preflight.prepareConsumerFromMirrors(
                    options.consumer.receipt,
                  );
                }
                if (options.prewarm)
                  preflight.assertExecutionConfigurationStable();
                const workspaceContext =
                  await preflight.ensureWorkspaceValidated();
                if (options.prewarm) await setImmediate(undefined, { signal });
                signal.throwIfAborted();
                this.#session.observePaths([
                  config.configPath,
                  ...workspaceContext.descriptorCandidates.map(
                    (entry) => entry.path,
                  ),
                  ...workspaceContext.sourceConfigPaths,
                ]);
                const hasSvelteCheckProjects =
                  await preflight.hasSvelteCheckProjects();
                const resolvedPurpose: PreparedTsconfigGraph['purpose'] =
                  options.purpose === 'auto'
                    ? hasSvelteCheckProjects
                      ? 'producer-build'
                      : 'complete'
                    : options.purpose;
                await preflight.ensureCoreAnalysisPrepared();
                if (options.prewarm) await setImmediate(undefined, { signal });
                signal.throwIfAborted();
                const graph: PreparedTsconfigGraph =
                  resolvedPurpose === 'producer-build'
                    ? await preflight.ensureProducerBuildPlan()
                    : await preflight.ensureGeneratedGraph();
                signal.throwIfAborted();

                // Observe owned source files so edits immediately invalidate and trigger prewarm.
                const observedSourceFiles: string[] = [];
                for (const units of graph.governedSources.values()) {
                  for (const unit of units.values()) {
                    observedSourceFiles.push(unit.configPath);
                    for (const file of unit.ownedFileNames) {
                      observedSourceFiles.push(file);
                    }
                  }
                }
                this.#session.observePaths(observedSourceFiles);

                const [
                  workspacePackages,
                  packageOwners,
                  workspaceDependencyDeclarations,
                ] = await Promise.all([
                  preflight.ensureWorkspacePackages(),
                  preflight.ensurePackageOwners(),
                  preflight.ensureWorkspaceDependencyDeclarations(),
                ]);

                let graphRoute: PrepareResponse['graphRoute'];
                let graphRoutes: PrepareResponse['graphRoutes'];
                let entryRoutes: PrepareResponse['entryRoutes'];
                let proofInputs: EpochInputs | undefined;
                let expectedSourceFiles: readonly string[] | undefined;
                if (
                  graph.purpose === 'complete' &&
                  subscriptionPlan.capabilities.some(
                    (capability) => capability !== 'checker:build',
                  )
                ) {
                  graphRoute =
                    await preflight.ensureSourceGraphProjectExtensions();
                  if (command.name === 'check' || command.name === 'proof') {
                    proofInputs = new EpochInputs(
                      preflight.getAnalysisCache()?.cache.inputs,
                    );
                    const [gr, er, esf] = await proofInputs.collect(() =>
                      Promise.all([
                        preflight.ensureGraphProjectRoutes(),
                        preflight.ensureCheckerEntryProjectRoutes(),
                        preflight.ensureExpectedSourceFiles(),
                      ]),
                    );
                    graphRoutes = gr;
                    entryRoutes = er;
                    expectedSourceFiles = [...esf].sort(
                      (left, right) =>
                        Number(left > right) - Number(left < right),
                    );
                  }
                }

                const storePath = preflight.getAnalysisCache()?.storePath;
                const telemetry =
                  observer === undefined
                    ? undefined
                    : captureDaemonProfileTelemetry(observer);

                const snapshot = {
                  capabilities: subscriptionPlan.capabilities,
                  proofInputs,
                  config,
                  entryRoutes,
                  expectedSourceFiles,
                  generation,
                  graph,
                  graphRoute,
                  graphRoutes,
                  hasSvelteCheckProjects,
                  packageOwners,
                  preflight,
                  storePath,
                  telemetry,
                  workspaceContext,
                  workspaceDependencyDeclarations,
                  workspacePackages,
                } satisfies ComputedSnapshot;
                return snapshot;
              } catch (error) {
                preflight.dispose();
                throw error;
              }
            }, owner),
          ),
        ),
      );

    return observer === undefined
      ? runCore()
      : runWithProfile(observer, runCore);
  }

  #registerSnapshot(
    computed: ComputedSnapshot,
    request: PrepareRequest,
  ): PrepareResponse {
    const { config } = computed;
    const snapshotId = randomUUID();
    let stagedPublication: StagedDetachedPublication | undefined;
    try {
      if (
        request.canPublish &&
        config.cache !== false &&
        computed.graph.purpose === 'complete'
      ) {
        stagedPublication = this.#session.cache.run(() =>
          computed.preflight.stageDetachedAnalysisCache(),
        );
      }
      const response: PrepareResponse = {
        cachePublication: publicationForTransfer(stagedPublication?.payload),
        entryRoutes: computed.entryRoutes,
        expectedSourceFiles: computed.expectedSourceFiles,
        frameworkInferenceAmbiguities:
          computed.preflight.getFrameworkInferenceAmbiguities(),
        generation: computed.generation,
        graph: serializePreparedGraph(computed.graph),
        graphRoute:
          computed.graphRoute === undefined
            ? undefined
            : sanitizeGraphRoute(computed.graphRoute),
        graphRoutes: computed.graphRoutes,
        hasSvelteCheckProjects: computed.hasSvelteCheckProjects,
        packageOwners: computed.packageOwners,
        snapshotId,
        telemetry: computed.telemetry,
        workspaceContext: computed.workspaceContext,
        workspaceDependencyDeclarations:
          computed.workspaceDependencyDeclarations,
        workspacePackages: computed.workspacePackages,
      };
      this.#liveHandles.set(snapshotId, {
        aborted: false,
        closures: new Map(),
        plans: new Map(),
        scopes: new Map(),
        generation: computed.generation,
        producer:
          computed.graph.purpose === 'producer-build'
            ? {
                baseline: captureProducerBuildInputs(
                  computed.graph,
                  computed.preflight.providers.projectDependencies.analysisCache
                    ?.inputs,
                ),
                request,
              }
            : undefined,
        snapshot: computed,
        stagedPublication,
      });
      return response;
    } catch (error) {
      stagedPublication?.staged?.close();
      computed.preflight.dispose();
      throw error;
    }
  }

  #livePlan(request: PlanBinding): LiveGovernancePlan {
    const handle = this.#liveHandles.get(request.snapshotId);
    const live = handle?.plans.get(request.domain);
    if (
      !handle ||
      !live ||
      handle.aborted ||
      handle.generation !== request.generation ||
      live.plan.planId !== request.planId
    )
      throw new Error('Governance plan is no longer active.');
    return live;
  }

  async #validateInputs(
    request: ValidateInputsRequest,
    replay: EpochInputReplay,
  ): Promise<ValidateInputsResponse> {
    const handle = this.#liveHandles.get(request.snapshotId);
    if (handle === undefined || handle.aborted) {
      return {
        errorMessage: 'Daemon snapshot is no longer active.',
        ok: false,
      };
    }
    const graph = handle.snapshot.graph;
    try {
      if (request.mode === 'governance') {
        if (!request.plan || request.plan.snapshotId !== request.snapshotId)
          throw new Error('Missing governance input binding.');
        const live = this.#livePlan(request.plan);
        const except = request.except && new Set(request.except);
        await live.validate(except, replay);
        if (except?.size)
          await assertRemainingGraphInputsStable(graph, except, replay);
        else await assertObservedGraphInputsStable(graph, replay);
        return { ok: true };
      }
      if (request.mode === 'graph' || request.mode === 'discard') {
        const except =
          request.mode === 'discard' ? new Set(request.except) : undefined;
        for (const live of handle.plans.values())
          await live.validate(except, replay);
      }
      if (request.mode === 'discard') {
        const outputs = new Set(request.except);
        const controller = handle.snapshot.preflight.getAnalysisCache();
        if (controller === undefined || outputs.size === 0)
          throw new Error(
            'Missing analysis inputs for managed output validation.',
          );
        await assertRemainingGraphInputsStable(graph, outputs, replay);
        await controller.validateRemainingInputs(outputs);
        return { ok: true };
      }
      if (request.mode === 'graph') {
        await assertObservedGraphInputsStable(graph, replay);
        return { ok: true };
      }
      const scopeId =
        request.mode === 'selected' ? request.scopeId : randomUUID();
      const scope =
        request.mode === 'selected'
          ? handle.scopes.get(scopeId)
          : new SelectedExecutionInputs(graph, request);
      if (!scope) throw new Error('Unknown execution input scope.');
      const paths = await scope.validate(request.except, replay);
      handle.scopes.set(scopeId, scope);
      return { ok: true, scopeId, paths };
    } catch (error) {
      return {
        driftPath:
          error instanceof AnalysisInputDriftError
            ? error.inputPath
            : undefined,
        errorMessage: error instanceof Error ? error.message : String(error),
        ok: false,
      };
    }
  }

  setActiveClients(count: number): void {
    this.#prewarm.setActiveClients(count);
  }

  onWorkspaceInvalidated(file: string | undefined): void {
    this.#prewarm.invalidate(file);
  }

  close(): void {
    this.#prewarm.close();
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId);
    }
  }

  status(): {
    activeHandles: number;
    governance: Record<string, number>;
    prewarm: ReturnType<IdlePrewarm['status']>;
  } {
    return {
      activeHandles: this.#liveHandles.size,
      governance: this.#planner.status(),
      prewarm: this.#prewarm.status(),
    };
  }

  async prepare(
    request: PrepareRequest,
    signal: AbortSignal,
  ): Promise<PrepareResponse> {
    const version = await this.#prewarm.begin();
    signal.throwIfAborted();
    const configBuffer = Buffer.from(request.config);
    const config = receiveConfig(configBuffer);
    if (endpoint(config.rootDir).root !== this.#root) {
      throw new Error('Invalid workspace root for daemon prepare request.');
    }

    // Pure-compute graph export path (never writes --output in daemon).
    if (request.needGraphExport !== undefined) {
      const view = request.needGraphExport.view;
      const observer = request.profile
        ? new AnalysisObserver('daemon.export', performance.now())
        : undefined;
      observer?.setRoot(config.rootDir);
      const owner = config.cache === false ? undefined : 'export';
      const runExport = () =>
        withRequestSignal(signal, () =>
          withCheckFileDigests(() =>
            withRawSourceConfigCache(() =>
              this.#session.cache.run(async () => {
                const generation = this.#session.cache.generation;
                const preflight = new LiminaPreflightManager({
                  analysisCache: config.cache !== false && 'read-only',
                  config,
                  signal,
                  subscriptionPlan: planCapabilitySubscriptions([
                    'dependency-graph',
                  ]),
                });
                try {
                  const workspace = await preflight.ensureWorkspaceValidated();
                  this.#session.observePaths([
                    config.configPath,
                    ...workspace.descriptorCandidates.map(
                      (entry) => entry.path,
                    ),
                    ...workspace.sourceConfigPaths,
                  ]);
                  const dependencyGraph = await collectDependencyGraph(config, {
                    providers: preflight.providers,
                    view,
                  });
                  return { dependencyGraph, generation };
                } finally {
                  preflight.dispose();
                }
              }, owner),
            ),
          ),
        );
      const { dependencyGraph, generation } =
        observer === undefined
          ? await runExport()
          : await runWithProfile(observer, runExport);
      return {
        dependencyGraph,
        generation,
        snapshotId: randomUUID(),
        telemetry:
          observer === undefined
            ? undefined
            : captureDaemonProfileTelemetry(observer),
      };
    }

    const capabilities =
      request.subscriptionCapabilities.length > 0
        ? request.subscriptionCapabilities
        : (['graph:check', 'source:check', 'proof:check'] as const);

    const computed = await this.#computePreparedSnapshot({
      capabilities,
      config,
      detached: request.canPublish,
      force: request.force,
      command: request.command,
      profile: request.profile,
      purpose: request.purpose,
      signal,
    });
    this.#prewarm.bind(request, config, configBuffer, capabilities, version);
    return this.#registerSnapshot(computed, request);
  }

  async prepareConsumer(
    request: PrepareConsumerRequest,
    signal: AbortSignal,
  ): Promise<PrepareConsumerResponse> {
    signal.throwIfAborted();
    const handle = this.#liveHandles.get(request.snapshotId);
    if (handle === undefined || handle.aborted) return { unavailable: true };
    const { config, graph, preflight } = handle.snapshot;
    if (
      handle.generation !== request.generation ||
      handle.producer === undefined ||
      graph.purpose !== 'producer-build'
    )
      throw new Error('Invalid producer snapshot for consumer preparation.');

    // Consume the producer exactly once. The new snapshot owns the same
    // preflight, but its providers and execution seals belong to the consumer.
    this.#liveHandles.delete(request.snapshotId);
    const { baseline, request: original } = handle.producer;
    try {
      preflight.assertExecutionConfigurationStable();
      const receipt = await issueProducerBuildReceipt(
        graph,
        baseline,
        config.rootDir,
      );
      signal.throwIfAborted();
      preflight.assertExecutionConfigurationStable();
      if (receipt.identity !== request.receiptIdentity)
        throw new Error('Producer receipt does not match daemon observations.');
      const computed = await this.#computePreparedSnapshot({
        command: original.command,
        capabilities: original.subscriptionCapabilities,
        config,
        consumer: { preflight, receipt },
        force: original.force,
        profile: original.profile,
        purpose: 'complete',
        signal,
      });
      signal.throwIfAborted();
      return this.#registerSnapshot(computed, original);
    } catch (error) {
      preflight.dispose();
      throw error;
    }
  }

  async planGovernance(
    request: PlanRequest,
    signal: AbortSignal,
  ): Promise<GovernanceExecutionPlan> {
    const handle = this.#liveHandles.get(request.snapshotId);
    if (
      !handle ||
      handle.aborted ||
      handle.generation !== request.generation ||
      handle.snapshot.graph.purpose !== 'complete' ||
      effectiveConfigVersion(handle.snapshot.config) !== request.configVersion
    ) {
      throw new Error('Invalid governance snapshot.');
    }
    const live = await withRequestSignal(signal, () =>
      withCheckFileDigests(() =>
        withRawSourceConfigCache(() =>
          this.#session.cache.run(
            () => this.#planner.prepare(handle.snapshot, request, signal),
            request.domain,
          ),
        ),
      ),
    );
    signal.throwIfAborted();
    handle.plans.set(request.domain, live);
    return live.plan;
  }

  readPlanInputs(
    request: PlanBinding & { offset: number },
  ): GovernanceFactsResponse {
    return this.#livePlan(request).read(request.offset);
  }

  async completeGovernance(
    request: PlanBinding,
    signal: AbortSignal,
  ): Promise<void> {
    const live = this.#livePlan(request);
    signal.throwIfAborted();
    await live.complete();
    signal.throwIfAborted();
  }

  commitGovernance(request: PlanBinding & { revision: string }): boolean {
    const live = this.#livePlan(request);
    return (
      request.generation === this.#session.cache.generation &&
      this.#session.cache.run(
        () => live.commit(request.revision),
        `verdict:${request.domain}`,
      )
    );
  }

  async verifyExecution(
    request: VerifyExecutionRequest,
  ): Promise<VerifyExecutionResponse> {
    const handle = this.#liveHandles.get(request.snapshotId);
    if (handle === undefined || handle.aborted) {
      return { verified: false };
    }
    const { configPath } = request.invocation;
    let input: VerifyExecutionInput;
    if ('closureId' in request) {
      const registered = handle.closures.get(configPath);
      if (
        !registered ||
        'closure' in request ||
        registered.closureId !== request.closureId ||
        !isDeepStrictEqual(registered.request.invocation, request.invocation)
      )
        return { verified: false };
      input = registered.request;
    } else {
      if (!request.closure) return { verified: false };
      input = captureExecutionInput(request);
    }
    const graph = handle.snapshot.graph;
    const closure: ExecutionReferenceClosure = {
      configs: new Set(input.closure.configs),
      executedConfigs: new Set(input.closure.executedConfigs),
      governed: [],
      inputs: new Set(input.closure.inputs),
      projects: input.closure.projects as ExecutionReferenceClosure['projects'],
      references: input.closure
        .references as ExecutionReferenceClosure['references'],
    };
    const target = request.invocation as unknown as TypecheckTarget;
    let refusal: VerifyExecutionResponse['refusal'];
    const isVerified = await isExecutionComplete(
      graph,
      closure,
      request.invocation,
      () => {
        const result = executionCompilationDiagnostics(graph, closure, target);
        if (result !== undefined) {
          refusal = {
            decision: result.decision,
            diagnostics: result.diagnostics,
          };
        }
      },
    );
    if (!isVerified && refusal === undefined) {
      const result = executionCompilationDiagnostics(graph, closure, target);
      if (result !== undefined) {
        refusal = {
          decision: result.decision,
          diagnostics: result.diagnostics,
        };
      }
    }
    if (this.#liveHandles.get(request.snapshotId) !== handle)
      return { verified: false };
    if (isVerified && !refusal && !handle.closures.has(configPath)) {
      const closureId = randomUUID();
      handle.closures.set(configPath, { closureId, request: input });
      return { closureId, verified: true };
    }
    return { refusal, verified: isVerified };
  }

  async validateInputs(
    request: ValidateInputsRequest,
    peers: readonly ValidateInputsRequest[] = [],
  ): Promise<readonly ValidateInputsResponse[]> {
    if (!Array.isArray(peers)) throw new Error('Invalid validation batch.');
    const kind = validationBatchKind(request);
    for (const peer of peers) {
      if (
        kind === undefined ||
        peer?.snapshotId !== request.snapshotId ||
        validationBatchKind(peer) !== kind
      )
        throw new Error(
          'Only strict reads of the same kind and snapshot can share validation.',
        );
    }
    const replay = new EpochInputReplay();
    const responses = [await this.#validateInputs(request, replay)];
    for (const peer of peers)
      responses.push(await this.#validateInputs(peer, replay));
    return responses;
  }

  readPublication(request: PublicationRead): readonly Uint8Array[] {
    const handle = this.#liveHandles.get(request.snapshotId);
    return publicationChunk(
      handle?.aborted ? undefined : handle?.stagedPublication?.payload,
      request,
    );
  }

  commitPublication(options: {
    publishedIndexBytes: Uint8Array;
    snapshotId: string;
  }): boolean {
    const handle = this.#liveHandles.get(options.snapshotId);
    if (handle === undefined || handle.aborted) return false;
    const staged = handle.stagedPublication;
    if (staged === undefined) return false;
    const isCurrentGeneration =
      handle.generation === this.#session.cache.generation;
    const publishedRevision = createHash('sha256')
      .update(options.publishedIndexBytes)
      .digest('hex');
    const isPhysicalCurrent =
      handle.snapshot.storePath === undefined ||
      readPhysicalRevision(handle.snapshot.storePath) === publishedRevision;
    let isRetained = false;
    if (isCurrentGeneration && isPhysicalCurrent) {
      this.#session.cache.run(() => {
        staged.staged?.commit();
        isRetained = true;
      }, 'publication');
    }
    staged.staged?.close();
    handle.stagedPublication = undefined;
    // Subsequent readers must adopt the new physical baseline.
    this.#session.cache.drop(staged.candidateKey);
    return isRetained;
  }

  releaseSnapshot(snapshotId: string, isAborted = false): void {
    const handle = this.#liveHandles.get(snapshotId);
    if (handle === undefined) return;
    handle.aborted = isAborted;
    handle.stagedPublication?.staged?.close();
    handle.stagedPublication = undefined;
    this.#liveHandles.delete(snapshotId);
    handle.snapshot.preflight.dispose();
  }
}
