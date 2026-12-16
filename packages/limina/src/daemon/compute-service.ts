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
  currentProfile,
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
import {
  captureProducerBuildInputs,
  issueProducerBuildReceipt,
  type ProducerBuildInputs,
  type ProducerBuildReceipt,
} from '../core/build-graph/producer-receipt';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { collectDependencyGraph } from '../dependency-graph/runner';
import { LiminaPreflightManager } from '../preflight';
import type { StagedDetachedPublication } from '../preflight/analysis-cache-store';
import { executionCompilationEvidence } from '../typecheck/admission/compilation';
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
import type { FactBinding, FactManifest, FactRequest } from './fact-manifest';
import { IdlePrewarm, type PrewarmBinding } from './prewarm';
import type { PrepareRequest } from './protocol';
import {
  publicationChunk,
  publicationForTransfer,
  type PublicationRead,
} from './publication-blocks';
import { SelectedExecutionInputs } from './selected-execution-inputs';
import type { WorkspaceSession } from './session';
import { type LiveFactSet, SnapshotFacts } from './snapshot-facts';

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
  readonly factSets: Map<string, LiveFactSet>;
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

// The nested graph observer has a different clock. Keep consecutive phase
// boundaries on the outer request's clock, including staging after graph work.
function consumerPhaseTimer(profile: AnalysisObserver) {
  let start = profile.now();
  return (phase: string) => {
    const end = profile.now();
    profile.metric(
      `daemon.consumer.${phase}`,
      ['invocation'],
      'us',
      end - start,
    );
    start = end;
  };
}

export class DaemonComputeService {
  readonly #facts: SnapshotFacts;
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
    this.#facts = new SnapshotFacts(options.session);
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
              () => this.#facts.prewarm(snapshot, binding.capabilities, signal),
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
    consumer?: {
      readonly preflight: LiminaPreflightManager;
      readonly receipt: ProducerBuildReceipt;
      readonly finishPhase?: (phase: string) => void;
    };
    profile: boolean;
    purpose: 'auto' | 'complete' | 'producer-build';
    signal: AbortSignal;
  }): Promise<ComputedSnapshot> {
    const { config, force, signal } = options;
    const finishPhase = options.consumer?.finishPhase;
    const subscriptionPlan = planCapabilitySubscriptions(options.capabilities);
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
                    finishPhase,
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
                finishPhase?.('workspace');
                const hasSvelteCheckProjects =
                  await preflight.hasSvelteCheckProjects();
                finishPhase?.('ownership');
                const resolvedPurpose: PreparedTsconfigGraph['purpose'] =
                  options.purpose === 'auto'
                    ? hasSvelteCheckProjects
                      ? 'producer-build'
                      : 'complete'
                    : options.purpose;
                await preflight.ensureCoreAnalysisPrepared();
                finishPhase?.('core-analysis');
                if (options.prewarm) await setImmediate(undefined, { signal });
                signal.throwIfAborted();
                const graph: PreparedTsconfigGraph =
                  resolvedPurpose === 'producer-build'
                    ? await preflight.ensureProducerBuildPlan()
                    : await preflight.ensureGeneratedGraph();
                finishPhase?.('graph');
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
                this.#session.observeSources(this.#root, observedSourceFiles);

                const [
                  workspacePackages,
                  packageOwners,
                  workspaceDependencyDeclarations,
                ] = await Promise.all([
                  preflight.ensureWorkspacePackages(),
                  preflight.ensurePackageOwners(),
                  preflight.ensureWorkspaceDependencyDeclarations(),
                ]);
                finishPhase?.('workspace-facts');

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
                  if (subscriptionPlan.capabilities.includes('proof:check')) {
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
                  finishPhase?.('routes');
                }

                const storePath = preflight.getAnalysisCache()?.storePath;
                const telemetry =
                  observer === undefined
                    ? undefined
                    : captureDaemonProfileTelemetry(observer);
                finishPhase?.('telemetry');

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
    finishPhase?: (phase: string) => void,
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
        finishPhase?.('stage-publication');
        if (finishPhase && stagedPublication)
          currentProfile()?.metric(
            `daemon.consumer.publication.${stagedPublication.payload.kind}`,
            ['invocation'],
            'calls',
            1,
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
        factSets: new Map(),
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
      finishPhase?.('snapshot');
      return response;
    } catch (error) {
      stagedPublication?.staged?.close();
      computed.preflight.dispose();
      throw error;
    }
  }

  #liveFacts(request: FactBinding): LiveFactSet {
    const handle = this.#liveHandles.get(request.snapshotId);
    const live = handle?.factSets.get(request.domain);
    if (
      !handle ||
      !live ||
      handle.aborted ||
      handle.generation !== request.generation ||
      live.manifest.factId !== request.factId
    )
      throw new Error('Fact set is no longer active.');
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
        if (!request.facts || request.facts.snapshotId !== request.snapshotId)
          throw new Error('Missing governance input binding.');
        const live = this.#liveFacts(request.facts);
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
        for (const live of handle.factSets.values())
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
      governance: this.#facts.status(),
      prewarm: this.#prewarm.status(),
    };
  }

  async prepare(
    request: PrepareRequest,
    signal: AbortSignal,
  ): Promise<PrepareResponse> {
    const capabilities = request.subscriptionCapabilities;
    if (
      capabilities.length === 0 ||
      (request.needGraphExport !== undefined &&
        !capabilities.includes('dependency-graph'))
    )
      throw new Error('Missing analysis subscription.');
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

    const computed = await this.#computePreparedSnapshot({
      capabilities,
      config,
      detached: request.canPublish,
      force: request.force,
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
    const profile = original.profile ? currentProfile() : undefined;
    const finishPhase =
      profile === undefined ? undefined : consumerPhaseTimer(profile);
    try {
      preflight.assertExecutionConfigurationStable();
      finishPhase?.('verify-config');
      const receipt = await issueProducerBuildReceipt(
        graph,
        baseline,
        config.rootDir,
      );
      finishPhase?.('rebuild-receipt');
      signal.throwIfAborted();
      preflight.assertExecutionConfigurationStable();
      const isMatches = receipt.identity === request.receiptIdentity;
      finishPhase?.('compare-receipt');
      if (!isMatches)
        throw new Error('Producer receipt does not match daemon observations.');
      const computed = await this.#computePreparedSnapshot({
        capabilities: original.subscriptionCapabilities,
        config,
        consumer: { preflight, receipt, finishPhase },
        force: original.force,
        profile: original.profile,
        purpose: 'complete',
        signal,
      });
      signal.throwIfAborted();
      return this.#registerSnapshot(computed, original, finishPhase);
    } catch (error) {
      preflight.dispose();
      throw error;
    }
  }

  async openFacts(
    request: FactRequest,
    signal: AbortSignal,
  ): Promise<FactManifest> {
    const handle = this.#liveHandles.get(request.snapshotId);
    if (
      !handle ||
      handle.aborted ||
      handle.generation !== request.generation ||
      handle.snapshot.graph.purpose !== 'complete' ||
      effectiveConfigVersion(handle.snapshot.config) !== request.configVersion
    ) {
      throw new Error('Invalid fact snapshot.');
    }
    const live = await withRequestSignal(signal, () =>
      withCheckFileDigests(() =>
        withRawSourceConfigCache(() =>
          this.#session.cache.run(
            () => this.#facts.prepare(handle.snapshot, request, signal),
            request.domain,
          ),
        ),
      ),
    );
    signal.throwIfAborted();
    if (this.#liveHandles.get(request.snapshotId) !== handle || handle.aborted)
      throw new Error('Fact snapshot expired during collection.');
    handle.factSets.set(request.domain, live);
    return live.manifest;
  }

  readFactPage(
    request: FactBinding & { offset: number },
  ): GovernanceFactsResponse {
    return this.#liveFacts(request).read(request.offset);
  }

  async validateFacts(
    request: FactBinding,
    signal: AbortSignal,
  ): Promise<void> {
    const live = this.#liveFacts(request);
    signal.throwIfAborted();
    await live.complete();
    signal.throwIfAborted();
    if (this.#liveFacts(request) !== live)
      throw new Error('Fact snapshot expired during validation.');
  }

  async verifyExecution(
    request: VerifyExecutionRequest,
  ): Promise<VerifyExecutionResponse> {
    const profile = currentProfile();
    const invalid = (): VerifyExecutionResponse => {
      profile?.metric(
        'daemon.execution.verify.invalid',
        ['invocation'],
        'calls',
        1,
      );
      return { verified: false };
    };
    const handle = this.#liveHandles.get(request.snapshotId);
    if (handle === undefined || handle.aborted) return invalid();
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
        return invalid();
      input = registered.request;
    } else {
      if (!request.closure) return invalid();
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
    const target = input.invocation as unknown as TypecheckTarget;
    const evidence = await executionCompilationEvidence(graph, closure, target);
    if (handle.aborted || this.#liveHandles.get(request.snapshotId) !== handle)
      return invalid();
    if (profile && evidence.observations) {
      if (!evidence.verified)
        profile.metric(
          'daemon.execution.verify.incomplete',
          ['invocation'],
          'calls',
          1,
        );
      for (const kind of ['conflicts', 'missing'] as const)
        profile.metric(
          `daemon.execution.verify.${kind}`,
          ['invocation'],
          'items',
          evidence.observations[kind].length,
        );
    }
    if (evidence.verified && !handle.closures.has(configPath)) {
      const closureId = randomUUID();
      handle.closures.set(configPath, { closureId, request: input });
      return { ...evidence, closureId };
    }
    return evidence;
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
    // Close the batch before the first read. A later arrival needs a new replay.
    const batch = [request, ...peers];
    const handle = this.#liveHandles.get(request.snapshotId);
    const profile =
      request.mode === 'scope' || request.mode === 'selected'
        ? currentProfile()
        : undefined;
    const replay = new EpochInputReplay({
      profileReads: profile !== undefined,
    });
    const responses: ValidateInputsResponse[] = [];
    for (const entry of batch)
      responses.push(await this.#validateInputs(entry, replay));
    if (profile && replay.readProfile) {
      for (const kind of ['unique', 'duplicate', 'reused'] as const)
        profile.metric(
          `daemon.execution.replay.${kind}`,
          ['invocation'],
          'items',
          replay.readProfile[kind],
        );
    }
    if (handle?.aborted || this.#liveHandles.get(request.snapshotId) !== handle)
      return batch.map(() => ({
        ok: false,
        errorMessage: 'Daemon snapshot is no longer active.',
      }));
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
