import type { ResolvedLiminaConfig } from '#config/runner';
import {
  type AnalysisProviderSet,
  type CheckerSelectionResolution,
  type CoreAnalysisPhaseObserver,
  createAnalysisProviders,
  type SubscriptionPlan,
  type WorkspaceValidatedHandoff,
} from '#core';
import type {
  AnalyzedTsconfigGraph,
  GeneratedTsconfigGraphResult,
  PreparedTsconfigGraph,
  ProducerBuildPlan,
  SourceCheckGraph,
} from '#core/build-graph/runner';
import type { ImportAnalysisContext } from '#core/import-analysis/runner';
import type * as CheckerRoutes from '#core/tsconfig/actions';
import type * as Workspace from '#core/workspace/actions';
import { workflowMode } from '#utils/workflow-mode';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  AnalysisMetricsRecorder,
  AnalysisRun,
} from '../application/analysis/analysis-run';
import {
  type AnalysisObserver,
  currentProfile,
  observeAsyncWork,
  observeWork,
} from '../application/analysis/observability';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import {
  type EpochInputs,
  releasePhysicalObservationMemos,
} from '../core/analysis-cache/epoch-inputs';
import { EvidenceScope } from '../core/analysis-cache/evidence-scope';
import { registerRemoteGraphInputValidator } from '../core/analysis-cache/execution-inputs';
import { registerRemoteCompletenessVerifier } from '../core/build-graph/candidate-completeness-seal';
import {
  bindCollectionGeneration,
  retireCollectionGeneration,
} from '../core/build-graph/collection-generation';
import type { FrameworkInferenceAmbiguity } from '../core/build-graph/core-collection-run';
import {
  graphPreparationWork,
  observeGraphRequest,
  recordGraphPreparation,
} from '../core/build-graph/graph-profile';
import {
  copyProducerHandoff,
  type ProducerHandoffContext,
  readCapturedLockedHandoffs,
  readProducerDeclarationProofs,
} from '../core/build-graph/producer-handoff';
import {
  assertProducerBuildReceipt,
  type ProducerBuildReceipt,
} from '../core/build-graph/producer-receipt';
import { createSvelteDeclarationBindings } from '../core/build-graph/svelte-consumer-view';
import {
  prepareSourceProjectFacts,
  type SourceGovernanceFacts,
} from '../core/facts/source-projects';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ActiveFrameworkSourceFamily } from '../core/workspace/expected-source-files';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type * as ValidatedWorkspace from '../core/workspace/validated-context';
import type {
  PrepareConsumerResponse,
  PrepareResponse,
} from '../daemon/compute-snapshot';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  type AnalysisCacheController,
  validateManagedOutputDrift,
} from './analysis-cache';
import {
  publishDetachedAnalysisCache,
  type StagedDetachedPublication,
} from './analysis-cache-store';
import { PreflightGenerationCache } from './cache';
import {
  bindHydratedGraph,
  currentDaemonSession,
  DaemonComputeDisconnectedError,
  type DaemonSessionContext,
} from './daemon-bridge';
import { registerPreflightGenerationAdvancer } from './generation';
import {
  capturePendingMaterializationWait,
  ensurePreflightGraphMaterialized,
  type MaterializationAccessObserver,
  materializeProducerDeclarationMirrors,
  observeMaterializationRequest,
  recordActiveMaterializationReceipt,
  type RemoteMaterializationOutcome,
} from './materialization';
import type { PackageEntrySelectionPlan } from './package-entry-selection';
import { withAnalysisProfileMetrics } from './profile-metrics';
import * as queries from './queries';
import { createPreflightReadQueries } from './read-queries';
import * as setup from './setup';
import { TaskReadView, type TaskReadViewKind } from './task-read-view';
import type {
  LiminaPreflightManagerOptions,
  MaterializationReceipt,
  PackageEntryPlanOptions,
} from './types';
export class LiminaPreflightManager {
  static forCliCheck(
    options: Pick<
      LiminaPreflightManagerOptions,
      'config' | 'analysisCache' | 'forceAnalysisCache' | 'subscriptionPlan'
    >,
  ): LiminaPreflightManager {
    const capabilities = options.subscriptionPlan?.capabilities;
    const sourceOnly =
      workflowMode() === 'active' &&
      capabilities?.includes('source:check') &&
      capabilities.every(
        (task) => task === 'proof:check' || task === 'source:check',
      );
    const manager = new LiminaPreflightManager(
      sourceOnly
        ? {
            ...options,
            analysisCache: options.analysisCache && 'read-only',
            sourceQueries: 'standalone',
            sourceOnly,
          }
        : options,
    );
    manager.#ownedCheck = workflowMode() === 'active';
    return manager;
  }
  #evidence = new EvidenceScope();
  readonly #instanceId = randomUUID();
  readonly #generatedGraphProvider:
    | (() => Promise<GeneratedTsconfigGraphResult>)
    | undefined;
  readonly #metrics: AnalysisMetricsRecorder;
  readonly #profilingMetrics: AnalysisMetricsRecorder | undefined;
  readonly #signal: AbortSignal;
  readonly #sourceOnly: boolean;
  readonly #subscriptionPlan: SubscriptionPlan | undefined;
  #ownedCheck = false;
  #tasks:
    | { cache: PreflightGenerationCache; providers: AnalysisProviderSet }
    | { checkers: GeneratedTsconfigGraphResult['checkers'] | undefined };
  #generation = 0;
  #providerGeneration = 0;
  #providerReason = 'initial';
  #privateExecutionView = false;
  #svelteRouteExcluded = false;
  readonly #usesCustomProviders: boolean;
  #analysisCache: AnalysisCacheController | undefined;
  readonly #configuration: { assertStable(): void };
  readonly #retainedProviders = new Map<AnalysisProviderSet, number>();
  readonly #deferredDisposals = new Set<AnalysisProviderSet>();
  #disposed = false;
  #producerReceipt: ProducerBuildReceipt | undefined;
  #frameworkInferenceAmbiguities:
    | readonly FrameworkInferenceAmbiguity[]
    | undefined;
  #consumerPreparation:
    | { receipt: ProducerBuildReceipt; promise: Promise<void> }
    | undefined;
  readonly #initialOptions: LiminaPreflightManagerOptions;
  #daemonSession: DaemonSessionContext | undefined;
  #daemonCanPublish = false;
  // A checker still validating its original graph can outlive a managed refresh.
  readonly #retiredSnapshots: (() => void)[] = [];
  #daemonNeedsReplan = false;
  #daemonLastWriteFailed = false;
  #daemonPending: Promise<void> | undefined;
  #daemonPrepared:
    | {
        graph: PreparedTsconfigGraph;
        response: PrepareResponse;
        managedOutputs: Map<string, EpochInputs>;
        snapshotId: string;
      }
    | undefined;
  artifactNamespace: LiminaArtifactNamespace;
  readonly config: ResolvedLiminaConfig;
  run: AnalysisRun;
  constructor(rawOptions: LiminaPreflightManagerOptions) {
    const options = withAnalysisProfileMetrics(rawOptions);
    this.#initialOptions = options;
    this.config = options.config;
    this.#generatedGraphProvider = options.generatedGraphProvider;
    this.#metrics = setup.resolveMetrics(options);
    this.#profilingMetrics = options.metrics;
    this.#signal = setup.resolveSignal(options);
    this.#subscriptionPlan = options.subscriptionPlan;
    this.#usesCustomProviders = options.providers !== undefined;
    this.#sourceOnly =
      options.sourceOnly === true &&
      workflowMode() === 'active' &&
      options.generatedGraphProvider === undefined &&
      !this.#usesCustomProviders;
    this.artifactNamespace = setup.resolveArtifactNamespace(options);
    const activeDaemon =
      options.providers === undefined &&
      options.generatedGraphProvider === undefined &&
      options.cacheBlockReadFilter === undefined
        ? currentDaemonSession()
        : undefined;
    this.#daemonSession =
      activeDaemon !== undefined &&
      activeDaemon.config.configPath === options.config.configPath
        ? activeDaemon
        : undefined;
    this.#daemonCanPublish =
      options.analysisCache === true && options.config.cache !== false;
    try {
      this.#analysisCache =
        this.#daemonSession === undefined
          ? this.#evidence.run(() =>
              setup.createAnalysisCache(options, this.artifactNamespace),
            )
          : undefined;
      this.#configuration = setup.observeExecutionConfig(
        options,
        this.#analysisCache,
      );
      const providers = this.#evidence.run(() =>
        setup.resolveProviders({
          analysisCache: this.#analysisCache?.cache,
          artifactNamespace: this.artifactNamespace,
          managerOptions: options,
        }),
      );
      this.#tasks = { cache: new PreflightGenerationCache(0), providers };
    } catch (error) {
      this.#evidence.dispose();
      throw error;
    }
    this.run = this.#createRun();
    registerPreflightGenerationAdvancer(this, () =>
      this.#replaceProviderGeneration({ advance: true }),
    );
  }
  #releaseDaemonPrepared(): void {
    if (this.#daemonPrepared !== undefined) {
      this.#daemonSession?.client.releaseSnapshot(
        this.#daemonPrepared.snapshotId,
      );
      this.#daemonPrepared = undefined;
    }
    this.#daemonPending = undefined;
  }
  #fallbackFromDaemon(isInitial: boolean): void {
    this.#releaseDaemonPrepared();
    this.#daemonSession = undefined;
    this.#daemonNeedsReplan = false;
    if (
      (isInitial && this.#retainedProviders.has(this.providers)) ||
      this.#analysisCache !== undefined ||
      this.#usesCustomProviders
    ) {
      return;
    }

    this.#analysisCache = this.#evidence.run(() =>
      setup.createAnalysisCache(this.#initialOptions, this.artifactNamespace),
    );
    if (!('cache' in this.#tasks)) {
      return;
    }
    this.#disposeProviders();
    const providers = this.#evidence.run(() =>
      setup.resolveProviders({
        analysisCache: this.#analysisCache?.cache,
        artifactNamespace: this.artifactNamespace,
        managerOptions: this.#initialOptions,
      }),
    );
    this.#tasks = {
      cache: new PreflightGenerationCache(this.#generation),
      providers,
    };
    this.run = this.#createRun();
  }
  async #ensureDaemonPrepared(
    requestedPurpose: 'auto' | 'complete' | 'producer-build' = 'auto',
  ): Promise<boolean> {
    const session = this.#daemonSession;
    if (session === undefined || this.#producerReceipt !== undefined) {
      return false;
    }
    if (
      this.#daemonPrepared !== undefined &&
      !this.#daemonNeedsReplan &&
      (requestedPurpose === 'auto' ||
        this.#daemonPrepared.graph.purpose === requestedPurpose)
    ) {
      return true;
    }
    if (this.#daemonPending !== undefined) {
      await this.#daemonPending;
      if (
        this.#daemonPrepared !== undefined &&
        !this.#daemonNeedsReplan &&
        (requestedPurpose === 'auto' ||
          this.#daemonPrepared.graph.purpose === requestedPurpose)
      ) {
        return true;
      }
    }
    const isReplan = this.#daemonNeedsReplan;
    const isInitial = !isReplan && this.#daemonPrepared === undefined;
    const load = (async () => {
      if (isReplan) {
        this.#releaseDaemonPrepared();
        this.#daemonNeedsReplan = false;
      }
      const response = await session.client.prepare({
        canPublish: this.#daemonCanPublish,
        config: session.configPayload,
        force:
          this.#initialOptions.forceAnalysisCache === true || session.force,
        profile: session.profile || currentProfile() !== undefined,
        outputBuildTarget: this.#initialOptions.outputBuildTarget,
        purpose:
          this.#initialOptions.outputBuildTarget === undefined
            ? requestedPurpose
            : 'complete',
        subscriptionCapabilities:
          this.#subscriptionPlan?.capabilities ??
          session.capabilitiesForPrepare(session.command),
      });
      this.#hydrateDaemonSnapshot(session, response);
    })();
    this.#daemonPending = load;
    try {
      await load;
      return true;
    } catch (error) {
      if (error instanceof DaemonComputeDisconnectedError) {
        error.reportFallback();
        this.#fallbackFromDaemon(isInitial);
        return false;
      }
      throw error;
    } finally {
      if (this.#daemonPending === load) this.#daemonPending = undefined;
    }
  }
  #hydrateDaemonSnapshot(
    session: DaemonSessionContext,
    response: PrepareResponse,
  ): PreparedTsconfigGraph {
    session.replayProfileTelemetry(currentProfile(), response.telemetry);
    if (
      response.workspaceContext === undefined ||
      response.graph === undefined
    ) {
      throw new Error('Daemon prepare response is missing core snapshot.');
    }
    const workspaceContext = session.rehydrateValidatedWorkspace(
      response.workspaceContext,
    );
    this.providers.workspace.hydrateValidatedContext(workspaceContext);
    const graph = session.rehydratePreparedGraph({
      namespace: this.artifactNamespace,
      serialized: response.graph,
    });
    if (
      graph.artifactPlan.scope?.sourceConfigPath !==
      this.#initialOptions.outputBuildTarget
    )
      throw new Error('Daemon returned a different build target.');
    const snapshotId = response.snapshotId;
    const managedOutputs = new Map<string, EpochInputs>();
    bindHydratedGraph(graph, {
      managedOutputs,
      client: session.client,
      config: this.config,
      generation: response.generation,
      snapshotId,
    });
    registerRemoteGraphInputValidator(graph, {
      executionInputData: response.graph.executionInputData,
      assertGraphStable: async () => {
        const check = await session.client.validateInputs({
          mode: 'graph',
          snapshotId,
        });
        if (check.ok) {
          return;
        }

        if (check.driftPath !== undefined) {
          throw new AnalysisInputDriftError(check.driftPath);
        }
        throw new Error(
          check.errorMessage ?? 'Observed graph inputs are no longer valid.',
        );
      },
      selectScope: (selection) => {
        let scopeId: string | undefined;
        return async (except, replay) => {
          const check = await session.client.validateInputs(
            {
              ...(scopeId === undefined
                ? { mode: 'scope' as const, ...selection }
                : { mode: 'selected' as const, scopeId }),
              snapshotId,
              except,
            },
            replay,
          );
          if (!check.ok) {
            if (check.driftPath !== undefined)
              throw new AnalysisInputDriftError(check.driftPath);
            throw new Error(
              check.errorMessage ?? 'Observed execution inputs drifted.',
            );
          }
          scopeId = check.scopeId;
          return check.paths ?? [];
        };
      },
    });
    registerRemoteCompletenessVerifier(graph, {
      desiredRevision: graph.artifactPlan.desiredRevision,
      verifyExecution: (closure, invocation) =>
        session.client.verifyExecution({
          closure,
          invocation,
          snapshotId,
        }),
    });
    this.#daemonPrepared = {
      graph,
      response,
      snapshotId,
      managedOutputs,
    };
    if (response.frameworkInferenceAmbiguities !== undefined) {
      this.#frameworkInferenceAmbiguities =
        response.frameworkInferenceAmbiguities;
    }
    const cache = this.#cache;
    cache.validatedWorkspaceContext = Promise.resolve(workspaceContext);
    if (response.workspacePackages !== undefined) {
      cache.workspacePackages = Promise.resolve([
        ...response.workspacePackages,
      ]);
    }
    if (response.packageOwners !== undefined) {
      cache.packageOwners = Promise.resolve([...response.packageOwners]);
    }
    if (response.workspaceDependencyDeclarations !== undefined) {
      cache.workspaceDependencies = Promise.resolve([
        ...response.workspaceDependencyDeclarations,
      ]);
    }
    if (response.expectedSourceFiles !== undefined) {
      cache.expectedSourceFiles = Promise.resolve(
        new Set(response.expectedSourceFiles),
      );
    }
    if (response.graphRoute !== undefined) {
      cache.sourceGraphProjectExtensions = Promise.resolve(response.graphRoute);
    }
    if (response.graphRoutes !== undefined) {
      cache.graphProjectRoutes = Promise.resolve(response.graphRoutes);
    }
    if (response.entryRoutes !== undefined) {
      cache.checkerEntryProjectRoutes = Promise.resolve(response.entryRoutes);
    }
    if (graph.purpose === 'complete') {
      cache.generatedGraph = Promise.resolve(graph);
    } else {
      cache.producerBuildPlan = Promise.resolve(graph);
    }
    return graph;
  }
  get #activeTasks() {
    if (!('cache' in this.#tasks))
      throw new Error('Check tasks have finished.');
    return this.#tasks;
  }
  get #cache(): PreflightGenerationCache {
    return this.#activeTasks.cache;
  }
  #ensureCheckerRouteSnapshot(): Promise<CheckerRoutes.CheckerRouteSnapshotCollection> {
    this.#cache.checkerRouteSnapshot ??= queries.loadCheckerRouteSnapshot(
      this.config,
      this.ensureSourceGraph(),
      () => this.run.metrics,
    );
    return this.#cache.checkerRouteSnapshot;
  }
  #assertDefaultProvidersCanAdvance(): void {
    if (!this.#usesCustomProviders) return;
    throw new Error(
      'Custom analysis providers support generation 0 only and cannot advance.',
    );
  }
  #refreshProducerDiscovery(): void {
    // A prior read-only full-graph observation may predate artifact replanning.
    // Start the new phase with fresh discovery, without resolving consumers.
    if (
      !this.#usesCustomProviders &&
      this.#cache.materializationSlot.receipt === undefined &&
      this.#cache.producerBuildPlan === undefined &&
      this.#cache.generatedGraph !== undefined &&
      this.#producerReceipt === undefined
    )
      this.#replaceProviderGeneration({
        slot: this.#cache.materializationSlot,
        reason: 'producer-discovery',
      });
  }
  async #materializeThroughDaemon(
    graph: PreparedTsconfigGraph,
  ): Promise<RemoteMaterializationOutcome> {
    const session = this.#daemonSession;
    const prepared = this.#daemonPrepared;
    if (
      session === undefined ||
      prepared === undefined ||
      prepared.graph !== graph
    ) {
      return 'local';
    }
    const response = await session.client.materializeArtifacts({
      snapshotId: prepared.snapshotId,
    });
    return response.kind;
  }
  #refreshProviderGenerationForMaterialization(): void {
    const slot = this.#cache.materializationSlot;
    if (this.#daemonSession !== undefined) {
      if (this.#producerReceipt === undefined) {
        this.#daemonNeedsReplan = true;
      } else {
        // Replanning must keep this invocation's actual producer receipt.
        // The daemon has already consumed the producer snapshot.
        this.#releaseDaemonPrepared();
        this.#daemonSession = undefined;
        this.#openConsumerCache();
      }
    }
    this.#replaceProviderGeneration({
      slot,
      reason: 'materialization-replan',
    });
  }
  #replaceProviderGeneration(
    options: {
      advance?: true;
      slot?: PreflightGenerationCache['materializationSlot'];
      clearDiagnostics?: true;
      refreshReason?: 'producer-handoff';
      producerHandoff?: {
        shouldContinueAnalysisCache: boolean;
        providerHandoff?: ProducerHandoffContext;
        workspaceHandoff?: WorkspaceValidatedHandoff;
      };
      reason?: string;
    } = {},
  ): void {
    this.#assertActive();
    this.#configuration.assertStable();
    this.#assertDefaultProvidersCanAdvance();
    if (options.advance || options.clearDiagnostics) {
      this.#frameworkInferenceAmbiguities = undefined;
    }
    if ('cache' in this.#tasks) this.#disposeProviders();
    if (!options.producerHandoff?.shouldContinueAnalysisCache) {
      this.#evidence.run(() =>
        this.#analysisCache?.refresh(options.refreshReason),
      );
    }
    const analysisCache = this.#analysisCache?.cache;
    if (options.advance) {
      this.#generation += 1;
      this.#producerReceipt = undefined;
      this.#svelteRouteExcluded = false;
    }
    this.#providerGeneration += 1;
    this.#providerReason =
      options.reason ?? options.refreshReason ?? 'generation-advance';
    const cache = new PreflightGenerationCache(this.#generation, options.slot);
    this.artifactNamespace = createLiminaArtifactNamespace({
      generation: this.#providerGeneration,
      rootDir: this.config.rootDir,
    });
    const providers = this.#evidence.run(() =>
      createAnalysisProviders(
        this.config,
        this.artifactNamespace,
        this.#profilingMetrics,
        {
          analysisCache,
          outputBuildTarget: this.#initialOptions.outputBuildTarget,
          producerHandoff: options.producerHandoff?.providerHandoff,
          subscriptionPlan: this.#subscriptionPlan,
          workspace: {
            handoff: options.producerHandoff?.workspaceHandoff,
            selection: this.#initialOptions.workspaceSelection,
          },
        },
      ),
    );
    this.#tasks = { cache, providers };
    if (this.#producerReceipt !== undefined)
      this.providers.buildGraph.useProducerBuildReceipt(this.#producerReceipt);
    this.run = this.#createRun();
  }
  #disposeProviderSet(providerSet: AnalysisProviderSet): void {
    if ((this.#retainedProviders.get(providerSet) ?? 0) > 0) {
      this.#deferredDisposals.add(providerSet);
      return;
    }
    this.#deferredDisposals.delete(providerSet);
    providerSet.dispose?.();
  }
  #disposeProviders(): void {
    retireCollectionGeneration(this.providers.projectDependencies);
    this.#disposeProviderSet(this.providers);
  }
  #assertActive(): void {
    if (this.#disposed) throw new Error('Preflight manager has been disposed.');
  }
  #createRun(): AnalysisRun {
    bindCollectionGeneration(
      this.providers.projectDependencies,
      this.#generation,
      this.#providerGeneration,
    );
    return setup.createPreflightRun({
      generation: this.#generation,
      instanceId: this.#instanceId,
      providerGeneration: this.#providerGeneration,
      rootDir: this.config.rootDir,
      metrics: this.#metrics,
      signal: this.#signal,
    });
  }
  #retryCoreAnalysis(): void {
    const previous = this.#cache;
    this.#replaceProviderGeneration({
      slot: previous.materializationSlot,
      clearDiagnostics: true,
      reason: 'analysis-retry',
    });
    this.#cache.coreAnalysis = previous.coreAnalysis;
  }
  #retryAnalysis(purpose: AnalyzedTsconfigGraph['purpose']): void {
    const previous = this.#cache;
    this.#replaceProviderGeneration({
      slot: previous.materializationSlot,
      clearDiagnostics: true,
      reason: 'analysis-retry',
    });
    if (purpose === 'source') {
      this.#cache.sourceGraph = previous.sourceGraph;
    } else if (purpose === 'complete') {
      this.#cache.generatedGraph = previous.generatedGraph;
    } else {
      this.#cache.producerBuildPlan = previous.producerBuildPlan;
      this.#cache.producerMaterializationSlot =
        previous.producerMaterializationSlot;
    }
  }
  async #captureProducerHandoff(
    receipt: ProducerBuildReceipt,
    producer: ProducerBuildPlan | undefined,
    mode: 'continue' | 'verify' = 'continue',
  ): Promise<
    | {
        shouldContinueAnalysisCache: boolean;
        providerHandoff?: ProducerHandoffContext;
        workspaceHandoff?: WorkspaceValidatedHandoff;
      }
    | undefined
  > {
    if (
      this.#usesCustomProviders ||
      !('cache' in this.#tasks) ||
      producer !== receipt.plan ||
      receipt.plan.dependencyAnalysis?.outcome?.buildAdmission.state !==
        'admitted'
    )
      return undefined;
    const workspaceHandoff = this.providers.workspace.captureValidatedHandoff();
    const lockedProjects = readCapturedLockedHandoffs(
      this.providers.projectDependencies,
    );
    const declarationProofs = readProducerDeclarationProofs(receipt.plan);
    const shouldContinueAnalysisCache =
      this.#analysisCache !== undefined &&
      (await this.#analysisCache.tryContinueProducerHandoff(mode));
    if (mode === 'continue' && this.#analysisCache !== undefined)
      currentProfile()?.metric(
        shouldContinueAnalysisCache
          ? 'svelte.consumer.epoch-continued'
          : 'svelte.consumer.epoch-ineligible',
        ['invocation'],
        'calls',
        1,
      );
    const canReuseVueLocked =
      this.#analysisCache === undefined || shouldContinueAnalysisCache;
    const hasProviderHandoff =
      (lockedProjects?.size ?? 0) > 0 || (declarationProofs?.size ?? 0) > 0;
    if (
      !shouldContinueAnalysisCache &&
      workspaceHandoff === undefined &&
      !hasProviderHandoff
    )
      return undefined;
    return {
      shouldContinueAnalysisCache,
      workspaceHandoff,
      providerHandoff: hasProviderHandoff
        ? {
            lockedProjects:
              lockedProjects === undefined
                ? new Map()
                : new Map(lockedProjects),
            canReuseVueLocked,
            declarationProofs: declarationProofs ?? new Map(),
          }
        : undefined,
    };
  }
  #openConsumerCache(): boolean {
    if (this.#analysisCache !== undefined || this.#usesCustomProviders)
      return false;
    this.#analysisCache = this.#evidence.run(() =>
      setup.createAnalysisCache(this.#initialOptions, this.artifactNamespace),
    );
    this.#analysisCache?.assertConfigurationStable();
    return this.#analysisCache !== undefined;
  }

  async #prepareConsumerPhase(receipt: ProducerBuildReceipt): Promise<void> {
    const profile = currentProfile();
    const token = this.run.snapshotToken;
    await observeAsyncWork(profile, 'svelte.consumer.mirrors', () =>
      materializeProducerDeclarationMirrors(
        receipt,
        this.artifactNamespace,
        this.config.rootDir,
      ),
    );
    observeWork(profile, 'svelte.consumer.validate', () =>
      this.#assertProducerCurrent(receipt, token),
    );
    const session = this.#daemonSession;
    const prepared = this.#daemonPrepared;
    const producer = this.getMaterializedProducerGraph();
    if (
      session !== undefined &&
      prepared?.graph === receipt.plan &&
      producer === receipt.plan
    ) {
      let response: PrepareConsumerResponse;
      try {
        response = await session.client.prepareConsumer({
          generation: prepared.response.generation,
          receiptIdentity: receipt.identity,
          snapshotId: prepared.snapshotId,
        });
      } catch (error) {
        if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
        error.reportFallback();
        response = { unavailable: true };
      }
      observeWork(profile, 'svelte.consumer.validate', () =>
        this.#assertProducerCurrent(receipt, token),
      );
      if (!('unavailable' in response)) {
        if (response.graph?.purpose !== 'complete')
          throw new Error('Daemon did not return a complete consumer graph.');
        const graph = observeWork(profile, 'svelte.consumer.hydrate', () => {
          this.#producerReceipt = receipt;
          this.#replaceProviderGeneration({
            refreshReason: 'producer-handoff',
          });
          return this.#hydrateDaemonSnapshot(session, response);
        });
        observeWork(profile, 'svelte.consumer.validate', () =>
          assertProducerBuildReceipt(receipt, graph),
        );
        // The server has its own issued receipt. Admission here must retain
        // the original foreground object, including its declaration closure.
        graph.producerBuildReceipt = receipt;
        profile?.metric('daemon.consumer.prepared', ['invocation'], 'calls', 1);
        return;
      }
      profile?.metric('daemon.consumer.fallback', ['invocation'], 'calls', 1);
    }
    await observeAsyncWork(profile, 'svelte.consumer.local-handoff', () =>
      this.#adoptProducer(receipt, producer, token),
    );
  }

  #assertProducerCurrent(
    receipt: ProducerBuildReceipt,
    token: AnalysisRun['snapshotToken'],
  ): void {
    this.assertExecutionConfigurationStable();
    if (token !== this.run.snapshotToken)
      throw new Error('Consumer preparation generation changed.');
    assertProducerBuildReceipt(receipt);
  }

  async #adoptProducer(
    receipt: ProducerBuildReceipt,
    producer: ProducerBuildPlan | undefined,
    token: AnalysisRun['snapshotToken'],
    finishPhase?: (phase: string) => void,
  ): Promise<void> {
    let producerHandoff = await this.#captureProducerHandoff(receipt, producer);
    finishPhase?.('capture-handoff');
    this.#assertProducerCurrent(receipt, token);
    finishPhase?.('recheck-inputs');
    this.#releaseDaemonPrepared();
    this.#daemonSession = undefined;
    // A local fallback from a remote producer has no local epoch. Keep the
    // fresh consumer baseline under this command's force and publication policy.
    if (this.#openConsumerCache()) {
      producerHandoff = {
        ...producerHandoff,
        shouldContinueAnalysisCache: true,
      };
    }
    this.#producerReceipt = receipt;
    this.#replaceProviderGeneration({
      refreshReason: 'producer-handoff',
      producerHandoff,
    });
    finishPhase?.('replace-providers');
  }
  #recordSvelteRoute(hasSvelte: boolean): boolean {
    if (!hasSvelte) this.#svelteRouteExcluded = true;
    return hasSvelte;
  }
  async #validateSvelteRoute<T extends AnalyzedTsconfigGraph>(
    pending: Promise<T>,
    isCurrent: () => boolean,
    assertCurrent?: () => void,
  ): Promise<T> {
    const graph = await pending;
    assertCurrent?.();
    const profile = currentProfile();
    const work = profile?.start('graph.prepare.preflight');
    if (
      this.#svelteRouteExcluded &&
      (graph.governedSources.get('svelte-check')?.size ?? 0) > 0
    ) {
      const error = new Error(
        'Svelte route inputs changed; rerun the command.',
      );
      if (work !== undefined)
        profile?.fail(work, error, 'svelte-route-changed');
      throw error;
    }
    if (profile !== undefined && work !== undefined) {
      if (isCurrent()) {
        const producer = graphPreparationWork(profile, graph);
        if (producer !== undefined) profile.link('uses-result', work, producer);
        recordGraphPreparation(profile, graph, 'preflight', work);
        profile.finish(work);
      } else {
        profile.finish(work, 'superseded', 'graph-request-replaced');
      }
    }
    return graph;
  }
  #observeProviderRun(profile: AnalysisObserver): string {
    return profile.provider(
      this.providers.buildGraph,
      this.#generation,
      this.#providerGeneration,
      this.#providerReason,
      this.run,
    );
  }
  #captureInferenceDiagnostics(generation: number): void {
    if (generation !== this.#generation) return;
    const ambiguities =
      this.providers.buildGraph.getFrameworkInferenceAmbiguities?.();
    if (ambiguities !== undefined)
      this.#frameworkInferenceAmbiguities = ambiguities;
  }
  async #observeInferenceDiagnostics<T>(pending: Promise<T>): Promise<T> {
    const generation = this.#generation;
    try {
      return await pending;
    } finally {
      this.#captureInferenceDiagnostics(generation);
    }
  }
  async #refreshAfterManagedOutputs(
    purpose: PreparedTsconfigGraph['purpose'],
  ): Promise<MaterializationReceipt> {
    const generation = this.run.generation;
    this.assertExecutionConfigurationStable();
    this.#assertDefaultProvidersCanAdvance();
    const pending = new LiminaPreflightManager(
      setup.managedRefreshOptions(
        {
          outputBuildTarget: this.#initialOptions.outputBuildTarget,
          config: this.config,
          metrics: this.#profilingMetrics,
          signal: this.#signal,
          subscriptionPlan: this.#subscriptionPlan,
        },
        this.#providerGeneration + 1,
      ),
    );
    // A fresh, read-only snapshot observes the actual outputs. A consumer
    // bound to a producer receipt still needs the local handoff path.
    const session = this.#daemonSession;
    const previous = this.#daemonPrepared;
    const shouldUseDaemon =
      purpose === 'complete' &&
      !this.#producerReceipt &&
      previous !== undefined &&
      session !== undefined &&
      !session.client.isClosed;
    if (shouldUseDaemon) pending.#daemonSession = session;
    pending.#generation = this.#generation;
    pending.#providerGeneration = this.#providerGeneration + 1;
    pending.#providerReason = 'managed-output-refresh';
    pending.#privateExecutionView = true;
    pending.#svelteRouteExcluded = this.#svelteRouteExcluded;
    pending.run = pending.#createRun();
    if (purpose === 'complete' && this.#producerReceipt !== undefined) {
      pending.#producerReceipt = this.#producerReceipt;
      pending.providers.buildGraph.useProducerBuildReceipt(
        this.#producerReceipt,
      );
    }
    try {
      const receipt =
        await pending.ensureExecutionArtifactsMaterialized(purpose);
      this.assertExecutionConfigurationStable();
      if (generation !== this.run.generation)
        throw new Error(
          'Managed output refresh generation changed before publication.',
        );
      // Publish one execution view only after its graph and artifacts are ready.
      if (pending.#frameworkInferenceAmbiguities !== undefined)
        this.#frameworkInferenceAmbiguities =
          pending.#frameworkInferenceAmbiguities;
      this.#disposeProviders();
      if (shouldUseDaemon) {
        this.#retiredSnapshots.push(() =>
          session.client.releaseSnapshot(previous.snapshotId),
        );
        this.#daemonSession = pending.#daemonSession;
        this.#daemonPrepared = pending.#daemonPrepared;
        this.#daemonCanPublish = false;
        this.#daemonNeedsReplan = false;
      }
      this.#activeTasks.cache = pending.#cache;
      this.providers = pending.providers;
      this.#evidence.dispose();
      this.#evidence = pending.#evidence;
      this.artifactNamespace = pending.artifactNamespace;
      this.#providerGeneration = pending.#providerGeneration;
      this.#providerReason = pending.#providerReason;
      this.run = pending.run;
      // A handoff is recollected independently; the preceding epoch cannot publish it.
      this.#analysisCache = undefined;
      recordActiveMaterializationReceipt(
        receipt,
        this.#cache.materializationSlot,
        this.run,
      );
      return receipt;
    } catch (error) {
      if (
        generation === this.run.generation &&
        pending.#frameworkInferenceAmbiguities !== undefined
      )
        this.#frameworkInferenceAmbiguities =
          pending.#frameworkInferenceAmbiguities;
      pending.dispose();
      throw error;
    }
  }
  #releaseCheckTasks(controller: AnalysisCacheController): void {
    if (
      !this.#ownedCheck ||
      this.#usesCustomProviders ||
      this.#retainedProviders.size > 0
    )
      return;
    const checkers = this.getMaterializedCheckers();
    this.#disposeProviders();
    this.#tasks = { checkers };
    this.#producerReceipt = undefined;
    controller.cache.inputs.releaseMemos();
    releasePhysicalObservationMemos(controller.cache.inputs);
  }
  #requestGraph<T extends SourceCheckGraph>(
    purpose: T['purpose'],
    cached: () => Promise<T> | undefined,
    getGraph: (providers: AnalysisProviderSet) => Promise<T>,
    willObserveJoin?: true,
  ): Promise<T> {
    const captureAttempt = () => ({
      cache: this.#cache,
      providerGeneration: this.#providerGeneration,
      providerReason: this.#providerReason,
      providers: this.providers,
      run: this.run,
    });
    let attempt = workflowMode() === 'active' ? captureAttempt() : undefined;
    const isAttemptCurrent = () =>
      attempt === undefined ||
      (!this.#disposed &&
        attempt.run.snapshotToken === this.run.snapshotToken &&
        attempt.cache === this.#cache &&
        attempt.providers === this.providers);
    const assertCurrent = () => {
      if (attempt === undefined) return;
      this.#assertActive();
      if (!isAttemptCurrent())
        throw new Error(
          'Graph inputs changed before preparation completed. Rerun the command.',
        );
    };
    const request: Promise<T> = observeGraphRequest(
      purpose,
      cached(),
      () =>
        this.#observeInferenceDiagnostics(
          this.#validateSvelteRoute(
            queries.loadAnalyzedGraph({
              cache: this.#analysisCache,
              canRetry: isAttemptCurrent,
              configObservation: this.#configuration,
              source: {
                ensureWorkspaceValidated: () => {
                  if (attempt === undefined)
                    return this.ensureWorkspaceValidated();
                  assertCurrent();
                  return (attempt.cache.validatedWorkspaceContext ??=
                    attempt.providers.workspace.getValidatedContext());
                },
              },
              getGraph: () => {
                assertCurrent();
                return getGraph(attempt?.providers ?? this.providers);
              },
              providerRun: (profile) =>
                attempt === undefined
                  ? this.#observeProviderRun(profile)
                  : profile.provider(
                      attempt.providers.buildGraph,
                      Number(attempt.run.generation),
                      attempt.providerGeneration,
                      attempt.providerReason,
                      attempt.run,
                    ),
              refresh: () => {
                assertCurrent();
                this.#retryAnalysis(purpose);
                if (attempt !== undefined) attempt = captureAttempt();
              },
            }),
            () => cached() === request,
            assertCurrent,
          ),
        ),
      'preflight',
      willObserveJoin,
    );
    return request;
  }
  get providers(): AnalysisProviderSet {
    return this.#activeTasks.providers;
  }
  set providers(value: AnalysisProviderSet) {
    this.#activeTasks.providers = value;
  }
  refreshAfterManagedOutputs(
    purpose: PreparedTsconfigGraph['purpose'] = 'complete',
  ): Promise<MaterializationReceipt> {
    const refresh = () => this.#refreshAfterManagedOutputs(purpose);
    return (
      observeMaterializationRequest(
        purpose,
        purpose === 'complete' ? 'receipt' : 'applied',
        refresh,
      )?.promise ?? refresh()
    );
  }

  assertExecutionConfigurationStable(): void {
    this.#assertActive();
    this.#signal.throwIfAborted();
    this.#configuration.assertStable();
  }
  recordManagedOutput(
    token: string,
    path: string,
    observation: EpochInputs,
  ): void {
    if (token !== this.run.snapshotToken) return;
    if (this.#daemonCanPublish)
      this.#daemonPrepared?.managedOutputs.set(path, observation);
    this.#analysisCache?.recordManagedOutput(path, observation);
  }
  get isUsingCustomProviders(): boolean {
    return (
      this.#usesCustomProviders || this.#generatedGraphProvider !== undefined
    );
  }
  get isForcedAnalysis(): boolean {
    return (
      this.#initialOptions.forceAnalysisCache === true ||
      this.#daemonSession?.force === true
    );
  }
  get daemonSnapshotId(): string | undefined {
    return this.#daemonNeedsReplan
      ? undefined
      : this.#daemonPrepared?.snapshotId;
  }
  get isAnalysisCacheEnabled(): boolean {
    return (
      this.#analysisCache !== undefined ||
      (this.#daemonSession !== undefined && this.config.cache !== false)
    );
  }
  get lastAnalysisCacheStorageFailed(): boolean {
    return (
      this.#analysisCache?.lastPublishStorageFailed === true ||
      this.#daemonLastWriteFailed
    );
  }

  stageDetachedAnalysisCache(
    firstBatch?: symbol,
  ): StagedDetachedPublication | undefined {
    this.assertExecutionConfigurationStable();
    return this.#evidence.run(() =>
      this.#analysisCache?.stageDetachedPublication(firstBatch),
    );
  }

  getAnalysisCache(): AnalysisCacheController | undefined {
    return this.#analysisCache;
  }

  async publishAnalysisCache(): Promise<void> {
    this.assertExecutionConfigurationStable();
    if (this.#sourceOnly) {
      await this.#analysisCache?.publishSourceQueries();
      return;
    }
    if (
      this.#daemonSession !== undefined &&
      this.#daemonPrepared !== undefined
    ) {
      this.#daemonLastWriteFailed = false;
      const publication = this.#daemonPrepared.response.cachePublication;
      if (publication === undefined || !this.#daemonCanPublish) return;
      const session = this.#daemonSession;
      const snapshotId = this.#daemonPrepared.snapshotId;
      const token = this.run.snapshotToken;
      const { managedOutputs } = this.#daemonPrepared;
      const assertOwner = () => {
        this.#assertActive();
        this.#signal.throwIfAborted();
        this.assertExecutionConfigurationStable();
        if (
          this.run.snapshotToken !== token ||
          this.#daemonPrepared?.snapshotId !== snapshotId
        )
          throw new Error('Analysis owner changed before publication.');
      };
      const validate = async (outputs?: ReadonlySet<string>) => {
        assertOwner();
        const check = await session.client.validateInputs({
          mode: outputs ? 'discard' : 'graph',
          except: outputs && [...outputs],
          snapshotId,
        });
        assertOwner();
        if (check.ok) return;
        if (check.driftPath !== undefined)
          throw new AnalysisInputDriftError(check.driftPath);
        throw new Error(
          check.errorMessage ?? 'Observed inputs drifted before publication.',
        );
      };
      let result: Awaited<ReturnType<typeof publishDetachedAnalysisCache>>;
      try {
        result = await publishDetachedAnalysisCache({
          assertCurrent: validate,
          namespace: this.artifactNamespace,
          publication,
          readBlock:
            publication.kind === 'write' && publication.deferred
              ? session.client.publicationReader(
                  snapshotId,
                  publication.deferred,
                )
              : undefined,
        });
      } catch (error) {
        assertOwner();
        await validateManagedOutputDrift(error, managedOutputs, validate);
        assertOwner();
        const profile = currentProfile();
        profile?.decision(
          'analysis-snapshot',
          {
            stage: 'publication',
            outcome: 'not-published',
            causes: [{ code: 'managed-output-drift-discard' }],
          },
          profile.path(this.config.configPath),
        );
        return;
      }
      this.#daemonLastWriteFailed = result.lastWriteFailed;
      if (result.published && result.publishedIndexBytes !== undefined) {
        await session.client.commitPublication({
          publishedIndexBytes: result.publishedIndexBytes,
          snapshotId,
        });
      }
      return;
    }
    const controller = this.#analysisCache;
    if (controller === undefined) return;
    const token = this.run.snapshotToken;
    if (!this.#usesCustomProviders) this.providers.releaseDependencyMemos();
    this.#releaseCheckTasks(controller);
    await this.#evidence.run(() =>
      controller.publish(() => {
        this.#assertActive();
        this.#signal.throwIfAborted();
        if (
          this.#analysisCache !== controller ||
          this.run.snapshotToken !== token
        )
          throw new Error('Analysis owner changed before publication.');
      }),
    );
  }
  captureTaskReadView(task: TaskReadViewKind): TaskReadView | undefined {
    if (this.#disposed || !('cache' in this.#tasks)) return undefined;
    const cache = this.#cache;
    const providers = this.providers;
    const run = this.run;
    const snapshot = Object.freeze({
      managerId: this.#instanceId,
      snapshotToken: run.snapshotToken,
      generation: run.generation,
      providerGeneration: this.#providerGeneration,
      namespace: this.artifactNamespace,
      producerReceipt: this.#producerReceipt,
      materializationReceipt: cache.materializationSlot.receipt,
    });
    const isCurrent = () =>
      !this.#disposed &&
      this.run.snapshotToken === snapshot.snapshotToken &&
      this.#cache === cache &&
      this.providers === providers &&
      this.artifactNamespace === snapshot.namespace &&
      this.#producerReceipt === snapshot.producerReceipt &&
      cache.materializationSlot.receipt === snapshot.materializationReceipt;
    return new TaskReadView({
      snapshot,
      task,
      providers,
      queries:
        workflowMode() === 'active'
          ? createPreflightReadQueries({
              cache,
              config: this.config,
              providers,
              run,
              ...(this.#sourceOnly && {
                ensureSourceGraph: () => {
                  if (cache.sourceGraph !== undefined) return cache.sourceGraph;
                  if (!isCurrent())
                    throw new Error(
                      'Task input view changed. Rerun the command.',
                    );
                  return this.ensureSourceGraph();
                },
              }),
              ensureGeneratedGraph: () => {
                const graph = cache.generatedGraph;
                if (graph !== undefined)
                  return observeGraphRequest(
                    'complete',
                    graph,
                    () => graph,
                    'preflight',
                  );
                if (!isCurrent())
                  throw new Error(
                    'Task input view changed. Rerun the command.',
                  );
                return this.ensureGeneratedGraph();
              },
            })
          : undefined,
      analysisCache: this.#analysisCache?.cache,
      assertConfigurationStable: () =>
        this.assertExecutionConfigurationStable(),
      peekCachedQuery: (query) => cache[query],
      isCurrent,
      release: this.retainActiveProviders(),
    });
  }

  retainActiveProviders(): () => void {
    const providerSet = this.providers;
    this.#retainedProviders.set(
      providerSet,
      (this.#retainedProviders.get(providerSet) ?? 0) + 1,
    );
    let isReleased = false;
    return () => {
      if (isReleased) return;
      isReleased = true;
      const remaining = (this.#retainedProviders.get(providerSet) ?? 1) - 1;
      if (remaining > 0) {
        this.#retainedProviders.set(providerSet, remaining);
        return;
      }
      this.#retainedProviders.delete(providerSet);
      if (!this.#deferredDisposals.has(providerSet)) return;
      this.#deferredDisposals.delete(providerSet);
      providerSet.dispose?.();
    };
  }
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#releaseDaemonPrepared();
    for (const release of this.#retiredSnapshots.splice(0)) release();
    try {
      if (!('cache' in this.#tasks)) return;
      if (workflowMode() !== 'legacy') {
        this.#disposeProviders();
        return;
      }
      for (const providerSet of this.#deferredDisposals) {
        providerSet.dispose?.();
      }
      this.#deferredDisposals.clear();
      this.#retainedProviders.clear();
      this.providers.dispose?.();
    } finally {
      this.#evidence.dispose();
    }
  }
  ensureGeneratedGraph(
    willObserveJoin?: true,
  ): Promise<GeneratedTsconfigGraphResult> {
    if (
      this.#daemonSession !== undefined &&
      this.#producerReceipt === undefined
    ) {
      if (
        this.#daemonPrepared !== undefined &&
        !this.#daemonNeedsReplan &&
        this.#daemonPrepared.graph.purpose === 'complete'
      ) {
        return Promise.resolve(this.#daemonPrepared.graph);
      }
      return (async () => {
        if (await this.#ensureDaemonPrepared('complete')) {
          const graph = this.#daemonPrepared?.graph;
          if (graph?.purpose === 'complete') return graph;
        }
        return this.ensureGeneratedGraph(willObserveJoin);
      })();
    }
    const request = this.#requestGraph(
      'complete',
      () => this.#cache.generatedGraph,
      (providers) =>
        this.#generatedGraphProvider?.() ?? providers.buildGraph.getGraph(),
      willObserveJoin,
    );
    this.#cache.generatedGraph ??= request;
    return request;
  }
  ensureSourceGraph(): Promise<SourceCheckGraph> {
    if (!this.#sourceOnly) return this.ensureGeneratedGraph();
    const request = this.#requestGraph(
      'source',
      () => this.#cache.sourceGraph,
      (providers) => providers.buildGraph.getSourceGraph(),
    );
    this.#cache.sourceGraph ??= request;
    return request;
  }
  getMaterializedCheckers():
    | GeneratedTsconfigGraphResult['checkers']
    | undefined {
    return 'checkers' in this.#tasks
      ? this.#tasks.checkers
      : this.getMaterializedGraph()?.checkers;
  }
  getMaterializedGraph(): GeneratedTsconfigGraphResult | undefined {
    const graph = this.#cache.materializationSlot.receipt?.graph;
    return graph?.purpose === 'complete' ? graph : undefined;
  }
  getMaterializedProducerGraph(): ProducerBuildPlan | undefined {
    const graph = this.#cache.producerMaterializationSlot.receipt?.graph;
    return graph?.purpose === 'producer-build' ? graph : undefined;
  }
  requiresPostBuildGraphFinalization(): boolean {
    const graph = this.getMaterializedGraph();
    return (
      graph === undefined ||
      (graph.governedSources.get('svelte-check')?.size ?? 0) > 0
    );
  }
  getFrameworkInferenceAmbiguities(): readonly FrameworkInferenceAmbiguity[] {
    return this.#frameworkInferenceAmbiguities ?? [];
  }
  async hasSvelteCheckProjects(): Promise<boolean> {
    const materialized = this.getMaterializedGraph();
    if (materialized !== undefined)
      return this.#recordSvelteRoute(
        (materialized.governedSources.get('svelte-check')?.size ?? 0) > 0,
      );
    if (
      this.#daemonSession !== undefined &&
      this.#producerReceipt === undefined
    ) {
      if (await this.#ensureDaemonPrepared('auto')) {
        return this.#recordSvelteRoute(
          this.#daemonPrepared?.response.hasSvelteCheckProjects === true,
        );
      }
    }
    this.#refreshProducerDiscovery();
    await this.ensureWorkspaceValidated();
    const generation = this.#generation;
    try {
      return this.#recordSvelteRoute(
        !(await this.providers.buildGraph.canExcludeSvelteCheckProjects()) &&
          (await this.providers.buildGraph.hasSvelteCheckProjects()),
      );
    } finally {
      this.#captureInferenceDiagnostics(generation);
    }
  }
  ensureProducerBuildPlan(willObserveJoin?: true): Promise<ProducerBuildPlan> {
    if (
      this.#daemonSession !== undefined &&
      this.#producerReceipt === undefined
    ) {
      if (
        this.#daemonPrepared !== undefined &&
        !this.#daemonNeedsReplan &&
        this.#daemonPrepared.graph.purpose === 'producer-build'
      ) {
        return Promise.resolve(this.#daemonPrepared.graph);
      }
      return (async () => {
        if (await this.#ensureDaemonPrepared('producer-build')) {
          const graph = this.#daemonPrepared?.graph;
          if (graph?.purpose === 'producer-build') return graph;
        }
        return this.ensureProducerBuildPlan(willObserveJoin);
      })();
    }
    this.#refreshProducerDiscovery();
    const request: Promise<ProducerBuildPlan> = observeGraphRequest(
      'producer-build',
      this.#cache.producerBuildPlan,
      () =>
        this.#observeInferenceDiagnostics(
          this.#validateSvelteRoute(
            queries.loadAnalyzedGraph({
              cache: this.#analysisCache,
              configObservation: this.#configuration,
              source: this,
              getGraph: () => this.providers.buildGraph.getProducerBuildPlan(),
              providerRun: (profile) => this.#observeProviderRun(profile),
              refresh: () => this.#retryAnalysis('producer-build'),
            }),
            () => this.#cache.producerBuildPlan === request,
          ),
        ),
      'preflight',
      willObserveJoin,
    );
    this.#cache.producerBuildPlan ??= request;
    return request;
  }
  canRetainProducer(plan: ProducerBuildPlan, revision: string): boolean {
    const source = this.#analysisCache;
    if (
      !source ||
      workflowMode() !== 'active' ||
      source.producerHandoffRevision !== revision ||
      plan.checkers.some(({ name }) => name === 'astro') ||
      source.cache.vue.hasPersistentContexts
    )
      return false;
    const proofs = readProducerDeclarationProofs(plan);
    if (proofs?.values().some((proof) => proof.requiresPluginObservation))
      return false;
    const declarations = plan.sourceToDts.get('vue-tsc');
    if (declarations?.values().some((id) => !proofs?.has(id))) return false;
    const outputs = plan.configToOutputBuild.get('vue-tsc');
    if (
      outputs
        ?.values()
        .some(
          (module) => module.kind === 'project' && !proofs?.has(module.path),
        )
    )
      return false;
    const locked = readCapturedLockedHandoffs(
      this.providers.projectDependencies,
    );
    if (
      locked
        ?.entries()
        .some(([file, entry]) => entry.vueIdentity && !declarations?.has(file))
    )
      return false;
    for (const scope of source.cache.currentRecordScopes())
      if (!source.cache.allContextsMatchPrevious(scope)) return false;
    return true;
  }
  // The foreground already materialized the mirrors. Never re-run that write
  // or install a materialization receipt on the read-only daemon.
  async prepareConsumerFromMirrors(
    receipt: ProducerBuildReceipt,
    finishPhase?: (phase: string) => void,
    producer: LiminaPreflightManager = this,
    retainedRevision?: string,
  ): Promise<boolean> {
    const token = producer.run.snapshotToken;
    const plan = await producer.#cache.producerBuildPlan;
    if (plan !== receipt.plan || producer.#producerReceipt !== undefined)
      throw new Error(
        'Producer plan is not active in this analysis generation.',
      );
    producer.#assertProducerCurrent(receipt, token);
    finishPhase?.('verify-inputs');
    for (const [file, binding] of createSvelteDeclarationBindings(
      receipt,
      this.config.rootDir,
    )) {
      if (readFileSync(file, 'utf8') !== binding.content)
        throw new Error(
          `Producer declaration mirror changed after build: ${file}`,
        );
    }
    finishPhase?.('verify-mirrors');
    if (producer !== this) {
      const source = producer.#analysisCache;
      const target = this.#analysisCache;
      if (
        retainedRevision === undefined ||
        !source ||
        !target ||
        source.storePath !== target.storePath ||
        source.storeIdentity !== target.storeIdentity ||
        source.producerHandoffRevision !== retainedRevision ||
        target.producerHandoffRevision !== retainedRevision
      )
        return false;
      const handoff = await producer.#captureProducerHandoff(
        receipt,
        plan,
        'verify',
      );
      finishPhase?.('capture-handoff');
      producer.#assertProducerCurrent(receipt, token);
      this.assertExecutionConfigurationStable();
      finishPhase?.('recheck-inputs');
      if (!handoff?.shouldContinueAnalysisCache) return false;
      const providerHandoff = copyProducerHandoff(
        handoff.providerHandoff,
        source.cache,
        target.cache,
      );
      if (!providerHandoff) return false;
      this.#producerReceipt = receipt;
      this.#replaceProviderGeneration({
        refreshReason: 'producer-handoff',
        producerHandoff: {
          ...handoff,
          providerHandoff: handoff.providerHandoff && providerHandoff,
        },
      });
      finishPhase?.('replace-providers');
      return true;
    }
    await this.#adoptProducer(receipt, plan, token, finishPhase);
    return true;
  }

  async prepareConsumerPhase(receipt: ProducerBuildReceipt): Promise<void> {
    observeWork(currentProfile(), 'svelte.consumer.validate', () =>
      assertProducerBuildReceipt(receipt),
    );
    if (this.#producerReceipt === receipt) return;
    if (this.#consumerPreparation !== undefined) {
      if (this.#consumerPreparation.receipt !== receipt)
        throw new Error(
          'A different producer receipt is already preparing consumers.',
        );
      await this.#consumerPreparation.promise;
      return;
    }
    const pending = { receipt, promise: this.#prepareConsumerPhase(receipt) };
    this.#consumerPreparation = pending;
    try {
      await pending.promise;
    } finally {
      if (this.#consumerPreparation === pending)
        this.#consumerPreparation = undefined;
    }
  }
  hasProducerReceipt(): boolean {
    return this.#producerReceipt !== undefined;
  }
  assertProducerReceiptCurrent(): void {
    if (this.#producerReceipt !== undefined)
      assertProducerBuildReceipt(this.#producerReceipt);
  }
  ensureExecutionGraph(
    purpose: PreparedTsconfigGraph['purpose'],
  ): Promise<PreparedTsconfigGraph> {
    return purpose === 'producer-build'
      ? this.ensureProducerBuildPlan()
      : this.ensureGeneratedGraph();
  }
  ensureExecutionArtifactsMaterialized(
    purpose: PreparedTsconfigGraph['purpose'],
    onAccess?: MaterializationAccessObserver,
  ): Promise<MaterializationReceipt> {
    if (purpose === 'complete')
      return this.ensureGeneratedArtifactsMaterialized(onAccess);
    const currentNamespace = () => this.artifactNamespace;
    const currentRun = () => this.run;
    const slot = this.#cache.producerMaterializationSlot;
    return ensurePreflightGraphMaterialized({
      getCurrentSlot: () => this.#cache.producerMaterializationSlot,
      getPendingGraph: () => this.#cache.producerBuildPlan,
      materializeRemote: (graph) => this.#materializeThroughDaemon(graph),
      onAccess,
      refreshProviders: () => {
        if (this.#daemonSession !== undefined) {
          this.#daemonNeedsReplan = true;
        }
        this.#replaceProviderGeneration({ reason: 'materialization-replan' });
        this.#cache.producerMaterializationSlot = slot;
      },
      purpose,
      slot,
      source: {
        get artifactNamespace() {
          return currentNamespace();
        },
        get run() {
          return currentRun();
        },
        ensureGeneratedGraph: (willObserveJoin) =>
          this.ensureProducerBuildPlan(willObserveJoin),
      },
    });
  }
  ensureWorkspaceValidated(
    replay?: ValidatedWorkspace.DirectoryReplay,
  ): Promise<ValidatedWorkspace.ValidatedWorkspaceContext> {
    const command = this.#daemonSession?.command;
    const shouldDeferGraphUntilBuild =
      command?.name === 'check' && command.pipeline !== undefined;
    if (
      command !== undefined &&
      !shouldDeferGraphUntilBuild &&
      this.#producerReceipt === undefined
    ) {
      return this.#cache.validatedWorkspaceContext === undefined
        ? (async () =>
            (await this.#ensureDaemonPrepared('auto')) &&
            this.#cache.validatedWorkspaceContext !== undefined
              ? this.#cache.validatedWorkspaceContext
              : this.ensureWorkspaceValidated())()
        : this.#cache.validatedWorkspaceContext;
    }
    this.#cache.validatedWorkspaceContext ??=
      this.providers.workspace.getValidatedContext(replay);
    return this.#cache.validatedWorkspaceContext;
  }
  async ensureGeneratedArtifactsMaterialized(
    onAccess?: MaterializationAccessObserver,
  ): Promise<MaterializationReceipt<GeneratedTsconfigGraphResult>> {
    const slot = this.#cache.materializationSlot;
    const pending = ensurePreflightGraphMaterialized({
      getCurrentSlot: () => this.#cache.materializationSlot,
      getActiveView: () => (this.#privateExecutionView ? undefined : this.run),
      getPendingGraph: () => this.#cache.generatedGraph,
      materializeRemote: (graph) => this.#materializeThroughDaemon(graph),
      onAccess,
      willObserveJoin: true,
      purpose: 'complete',
      refreshProviders: () =>
        this.#refreshProviderGenerationForMaterialization(),
      slot,
      source: this,
    });
    const finishWait = capturePendingMaterializationWait(slot, pending);
    let receipt: MaterializationReceipt;
    try {
      receipt = await pending;
      finishWait?.('shared');
    } catch (error) {
      finishWait?.('failed');
      throw error;
    }
    if (receipt.graph.purpose !== 'complete')
      throw new Error(
        'Final graph materialization requires complete admission.',
      );
    return receipt as MaterializationReceipt<GeneratedTsconfigGraphResult>;
  }
  ensureWorkspacePackages(): Promise<Workspace.WorkspacePackage[]> {
    this.#cache.workspacePackages ??= queries.loadWorkspacePackages(
      this.ensureWorkspaceValidated(),
    );
    return this.#cache.workspacePackages;
  }
  ensurePackageOwners(): Promise<Workspace.PackageOwner[]> {
    this.#cache.packageOwners ??= this.providers.workspace.getPackageOwners();
    return this.#cache.packageOwners;
  }
  ensureWorkspaceLookupIndex(): Promise<WorkspaceLookupIndex> {
    this.#cache.workspaceLookup ??= this.providers.workspace.getLookupIndex();
    return this.#cache.workspaceLookup;
  }
  ensureWorkspacePathIndex(): Promise<ValidatedWorkspace.WorkspaceRegionPathIndex> {
    return this.providers.workspace.getPathIndex();
  }
  ensureWorkspaceDependencyDeclarations(): Promise<
    WorkspaceDependencyDeclaration[]
  > {
    this.#cache.workspaceDependencies ??=
      this.providers.workspace.getWorkspaceDependencyDeclarations();
    return this.#cache.workspaceDependencies;
  }
  ensureCoreAnalysisPrepared(options?: {
    onPhase?: CoreAnalysisPhaseObserver;
  }): Promise<CheckerSelectionResolution> {
    if (this.#cache.coreAnalysis !== undefined) {
      return this.#cache.coreAnalysis;
    }
    if (
      this.#daemonSession !== undefined &&
      this.#producerReceipt === undefined
    ) {
      const prepared = (async (): Promise<CheckerSelectionResolution> => {
        if (
          (await this.#ensureDaemonPrepared('auto')) &&
          this.#daemonPrepared !== undefined
        ) {
          return {
            frozenProjectsByConfigPath: new Map(),
            ownershipPlan: this.#daemonPrepared.graph.ownershipPlan,
            selections: [],
          };
        }
        this.#cache.coreAnalysis = undefined;
        return this.ensureCoreAnalysisPrepared(options);
      })();
      this.#cache.coreAnalysis = prepared;
      return prepared;
    }
    const generation = this.#generation;
    const analyze = async () => {
      await this.ensureWorkspaceValidated();
      const profile = currentProfile();
      if (profile === undefined) {
        return this.providers.ownership.getOwnershipProjection(options);
      }
      const providerRun = this.#observeProviderRun(profile);
      return profile.withProviderRun(providerRun, () =>
        this.providers.ownership.getOwnershipProjection(options),
      );
    };
    const pending = this.#observeInferenceDiagnostics(
      this.#analysisCache === undefined
        ? (async () => {
            this.assertExecutionConfigurationStable();
            const resolution = await analyze();
            this.assertExecutionConfigurationStable();
            return resolution;
          })()
        : this.#analysisCache.analyze({
            analyze,
            refresh: () => this.#retryCoreAnalysis(),
          }),
    );
    const run = async (): Promise<CheckerSelectionResolution> => {
      try {
        return await pending;
      } catch (error) {
        if (
          this.#cache.coreAnalysis === wrapped &&
          generation === this.#generation
        ) {
          this.#cache.coreAnalysis = undefined;
        }
        throw error;
      }
    };
    const wrapped = run();
    this.#cache.coreAnalysis = wrapped;
    return wrapped;
  }
  ensureOwnershipProjection(): ReturnType<
    AnalysisProviderSet['ownership']['getOwnershipProjection']
  > {
    return this.providers.ownership.getOwnershipProjection();
  }
  async ensureSourceGraphProjectExtensions(): Promise<CheckerRoutes.CollectSourceGraphProjectExtensionsResult> {
    this.#cache.sourceGraphProjectExtensions ??=
      queries.loadSourceGraphProjectExtensions(
        this.config,
        Promise.all([
          this.#ensureCheckerRouteSnapshot(),
          this.ensureSourceGraph(),
        ]),
      );
    return this.#cache.sourceGraphProjectExtensions;
  }
  ensureSourceGovernanceFacts(
    graphRoute: CheckerRoutes.CollectSourceGraphProjectExtensionsResult,
  ): Promise<SourceGovernanceFacts> {
    return (this.#cache.sourceGovernance ??= (async () => {
      const [generatedGraph, workspaceLookup, pathIndex] = await Promise.all([
        this.ensureGeneratedGraph(),
        this.ensureWorkspaceLookupIndex(),
        this.ensureWorkspacePathIndex(),
      ]);
      return prepareSourceProjectFacts({
        generatedGraph,
        graphRoute,
        workspaceLookup,
        pathIndex,
        providers: this.providers,
        rootDir: this.config.rootDir,
      });
    })());
  }

  async ensureGraphProjectRoutes(): Promise<CheckerRoutes.CollectCheckerGraphProjectRoutesResult> {
    this.#cache.graphProjectRoutes ??= queries.loadGraphProjectRoutes(
      this.config,
      this.#ensureCheckerRouteSnapshot(),
    );
    return this.#cache.graphProjectRoutes;
  }
  async ensureCheckerEntryProjectRoutes(): Promise<CheckerRoutes.CollectCheckerGraphProjectRoutesResult> {
    this.#cache.checkerEntryProjectRoutes ??=
      queries.loadCheckerEntryProjectRoutes(
        this.config,
        this.#ensureCheckerRouteSnapshot(),
      );
    return this.#cache.checkerEntryProjectRoutes;
  }
  ensureExpectedSourceFiles(
    families?: ReadonlySet<ActiveFrameworkSourceFamily>,
  ): Promise<Set<string>> {
    this.#cache.expectedSourceFiles ??= queries.loadExpectedSourceFiles(
      this.config,
      this.ensureWorkspaceValidated(),
      {
        families,
        coreAnalysis: this.#cache.coreAnalysis,
        generatedGraph: this.#cache.generatedGraph,
        workspacePathIndex: () => this.ensureWorkspacePathIndex(),
      },
    );
    return this.#cache.expectedSourceFiles;
  }
  async ensurePackageEntrySelectionPlan(
    options: PackageEntryPlanOptions,
  ): Promise<PackageEntrySelectionPlan> {
    return queries.loadPackageEntrySelectionPlan(this, options);
  }
  get importAnalysis(): ImportAnalysisContext {
    return this.providers.imports.context;
  }
}
