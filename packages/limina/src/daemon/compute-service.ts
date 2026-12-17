import type { ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import { collectUserTsconfigGraph } from '#core/tsconfig/actions';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { withCheckFileDigests } from '#utils/file-digest';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import {
  missingCallerEnvironment,
  withCallerEnvironmentTracker,
  withRequestSignal,
} from '#utils/request-signal';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'pathe';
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
  getObservedGraphInputPaths,
} from '../core/analysis-cache/execution-inputs';
import { resolveOwnershipEntries } from '../core/build-graph/checker-ownership-entries';
import { FileOwnerLookup } from '../core/build-graph/file-owner-lookup';
import { peekGovernedSourceConfig } from '../core/build-graph/governed-sources';
import { getCycleDiagnosticGraph } from '../core/build-graph/problems';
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
import type {
  BindWorkspaceRequest,
  BindWorkspaceResponse,
  DerivedReferenceGraphData,
  DerivedReferenceGraphEdge,
  GovernanceDataKind,
  GovernanceTaskSummary,
  PrepareRequest,
  RegionFileOwnersData,
  ReportGovernanceTask,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
} from './protocol';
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
  readonly changeVersion: number;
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
  readonly usedCallerEnvironment: boolean;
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
  usedCallerEnvironment: boolean;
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

interface GovernanceTaskMemoEntry {
  readonly dataKind: GovernanceDataKind;
  readonly passedVersion: string;
  readonly summary?: GovernanceTaskSummary;
}

interface CachedGovernanceData {
  readonly changeVersion: number;
  readonly dataVersion: string;
  readonly payload: unknown;
  readonly stamps: ReadonlyMap<string, string>;
}

interface CachedGraphCheckMeta {
  readonly desiredRevision: string;
  readonly producerReceiptIdentity: string | undefined;
  readonly usedCallerEnvironment: boolean;
}

const graphCheckMissVersion = 'graph-check:miss';
const transientLiminaSegments = new Set([
  '.state',
  'cache',
  'check',
  'profiles',
  'source-check',
  'tsbuildinfo',
]);
const ignoredStampDirectories = new Set([
  '.git',
  '.limina',
  '.tsbuild',
  'node_modules',
]);

function isQualifiedConfigHash(hash: string | undefined): hash is string {
  return hash !== undefined && !hash.startsWith('unqualified:');
}

function isTransientLiminaPath(normalized: string): boolean {
  const segments = normalized.split('/');
  const index = segments.indexOf('.limina');
  if (index === -1) return false;
  const child = segments[index + 1];
  return child === undefined || transientLiminaSegments.has(child);
}

function collectGraphCheckObservedPaths(
  handle: LiveSnapshotHandle,
  live: LiveFactSet,
  root: string,
): Set<string> {
  const { graph, workspaceContext } = handle.snapshot;
  const files = new Set<string>();
  const addFile = (rawPath: string) => {
    const normalized = normalizeAbsolutePath(rawPath);
    if (!isTransientLiminaPath(normalized) && !isInsideNodeModules(normalized))
      files.add(normalized);
  };
  if (handle.snapshot.config.configPath.length > 0) {
    addFile(handle.snapshot.config.configPath);
  }
  for (const entry of workspaceContext.descriptorCandidates) {
    addFile(entry.path);
  }
  for (const entry of workspaceContext.sourceConfigPaths) {
    addFile(entry);
  }
  for (const units of graph.governedSources.values()) {
    for (const unit of units.values()) {
      addFile(unit.configPath);
      for (const file of unit.ownedFileNames) addFile(file);
      for (const file of unit.declarationFileNames) addFile(file);
      const parsedSource = peekGovernedSourceConfig(unit);
      if (parsedSource !== undefined) {
        for (const entry of parsedSource.configClosure) addFile(entry.filePath);
      }
    }
  }
  const graphInputPaths = getObservedGraphInputPaths(graph);
  if (graphInputPaths !== undefined) {
    for (const file of graphInputPaths) addFile(file);
  }
  for (const file of live.observedPaths()) addFile(file);

  const normalizedRoot = normalizeAbsolutePath(root);
  const observed = new Set(files);
  for (const file of files) {
    if (file === normalizedRoot || !isPathInsideDirectory(file, normalizedRoot))
      continue;
    const directory = path.dirname(file);
    if (!isPathInsideDirectory(directory, normalizedRoot)) continue;
    const relative = path.relative(normalizedRoot, directory);
    if (
      relative === '' ||
      relative
        .split('/')
        .every((segment) => !ignoredStampDirectories.has(segment))
    ) {
      observed.add(directory);
    }
  }
  return observed;
}

function statStamp(filePath: string): string {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      const real = statSync(filePath);
      return `l:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${real.dev}:${real.ino}:${real.size}:${real.mtimeMs}:${real.ctimeMs}`;
    }
    return `f:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

function captureStamps(files: Iterable<string>): Map<string, string> {
  const stamps = new Map<string, string>();
  for (const file of files) {
    const normalized = normalizeAbsolutePath(file);
    if (!stamps.has(normalized)) {
      stamps.set(normalized, statStamp(normalized));
    }
  }
  return stamps;
}

function areStampsCurrent(stamps: ReadonlyMap<string, string>): boolean {
  for (const [file, expected] of stamps) {
    if (statStamp(file) !== expected) return false;
  }
  return true;
}

function buildDerivedReferenceGraphData(
  rootDirectory: string,
  graph: PreparedTsconfigGraph,
): DerivedReferenceGraphData {
  const dtsToSource = new Map<string, string>();
  const nodeCheckers = new Map<string, string>();
  for (const [checkerName, units] of graph.governedSources) {
    for (const unit of units.values()) {
      const sourcePath = normalizeAbsolutePath(unit.configPath);
      nodeCheckers.set(sourcePath, checkerName);
      if ('dtsConfigPath' in unit.buildProjection) {
        dtsToSource.set(
          normalizeAbsolutePath(unit.buildProjection.dtsConfigPath),
          sourcePath,
        );
      }
    }
  }
  const edgeKinds = new Map<string, DerivedReferenceGraphEdge>();
  for (const edge of graph.dependencyEdges) {
    if (edge.kind === 'framework-schedule') continue;
    const from = normalizeAbsolutePath(edge.fromConfigPath);
    const to = normalizeAbsolutePath(edge.toConfigPath);
    const key = `${from}\0${to}`;
    if (!edgeKinds.has(key)) {
      edgeKinds.set(key, { from, kind: edge.kind, to });
    }
  }
  for (const units of graph.governedSources.values()) {
    for (const unit of units.values()) {
      const from = normalizeAbsolutePath(unit.configPath);
      for (const reference of unit.declarationReferences) {
        const normalizedReference = normalizeAbsolutePath(reference);
        const to = dtsToSource.get(normalizedReference) ?? normalizedReference;
        const key = `${from}\0${to}`;
        if (!edgeKinds.has(key)) {
          edgeKinds.set(key, { from, kind: 'implicit', to });
        }
      }
    }
  }
  const nodes = nodeCheckers.keys().toArray().sort(compareCodeUnits);
  const checkersRecord: Record<string, string> = {};
  for (const node of nodes) {
    checkersRecord[node] = nodeCheckers.get(node)!;
  }
  const edges = edgeKinds
    .values()
    .toArray()
    .sort(
      (left, right) =>
        compareCodeUnits(left.from, right.from) ||
        compareCodeUnits(left.to, right.to) ||
        compareCodeUnits(left.kind, right.kind),
    );
  const dataVersion = analysisHash([
    'derived-reference-graph-v1',
    rootDirectory,
    nodes,
    checkersRecord,
    edges,
  ]);
  return {
    dataVersion,
    edges,
    nodeCheckers: checkersRecord,
    nodes,
    rootDir: rootDirectory,
  };
}

function buildRegionFileOwnersData(
  rootDirectory: string,
  graph: PreparedTsconfigGraph,
): RegionFileOwnersData {
  const inputs: { configPath: string; fileNames: string[] }[] = [];
  const allFiles = new Set<string>();
  for (const units of graph.governedSources.values()) {
    for (const unit of units.values()) {
      const fileNames = [
        ...new Set([...unit.ownedFileNames, ...unit.declarationFileNames]),
      ];
      for (const file of fileNames) allFiles.add(normalizeAbsolutePath(file));
      inputs.push({
        configPath: normalizeAbsolutePath(unit.configPath),
        fileNames,
      });
    }
  }
  const lookup = new FileOwnerLookup(inputs);
  const ownersByFile: Record<string, readonly string[]> = {};
  for (const file of [...allFiles].sort(compareCodeUnits)) {
    ownersByFile[file] = lookup.get(file) ?? [];
  }
  const dataVersion = analysisHash([
    'region-file-owners-v1',
    rootDirectory,
    ownersByFile,
  ]);
  return { dataVersion, ownersByFile, rootDir: rootDirectory };
}

export class DaemonComputeService {
  readonly #facts: SnapshotFacts;
  readonly #root: string;
  readonly #session: WorkspaceSession;
  readonly #liveHandles = new Map<string, LiveSnapshotHandle>();
  readonly #prewarm: IdlePrewarm;
  readonly #taskMemo = new Map<string, GovernanceTaskMemoEntry>();
  readonly #latestData = new Map<GovernanceDataKind, CachedGovernanceData>();
  #boundConfigHash: string | undefined;
  #boundConfig: ResolvedLiminaConfig | undefined;
  #configResets = 0;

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
    const callerTracker = { accessed: false };
    const runCore = () =>
      withCallerEnvironmentTracker(callerTracker, () =>
        withRequestSignal(signal, () =>
          withCheckFileDigests(() =>
            withRawSourceConfigCache(() =>
              this.#session.cache.run(async () => {
                signal.throwIfAborted();
                const generation = this.#session.cache.generation;
                const changeVersion = this.#session.changes.version;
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
                  if (options.prewarm)
                    await setImmediate(undefined, { signal });
                  signal.throwIfAborted();
                  this.#session.observePaths([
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
                  if (options.prewarm)
                    await setImmediate(undefined, { signal });
                  signal.throwIfAborted();
                  const graph: PreparedTsconfigGraph =
                    resolvedPurpose === 'producer-build'
                      ? await preflight.ensureProducerBuildPlan()
                      : await preflight.ensureGeneratedGraph();
                  finishPhase?.('graph');
                  signal.throwIfAborted();

                  // Observe owned source files and local tsconfig extends closures so edits invalidate immediately.
                  const observedSourceFiles: string[] = [];
                  for (const units of graph.governedSources.values()) {
                    for (const unit of units.values()) {
                      observedSourceFiles.push(unit.configPath);
                      for (const file of unit.ownedFileNames) {
                        observedSourceFiles.push(file);
                      }
                      const parsedSource = peekGovernedSourceConfig(unit);
                      if (parsedSource !== undefined) {
                        this.#session.observeExtendedConfigs(
                          unit.configPath,
                          parsedSource.configClosure.map(
                            (entry) => entry.filePath,
                          ),
                        );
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
                    changeVersion,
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
                    usedCallerEnvironment: callerTracker.accessed,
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
        usedCallerEnvironment: computed.usedCallerEnvironment,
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
        const validatedVersion = this.#session.changes.version;
        await live.validate(except, replay);
        if (except?.size) {
          await assertRemainingGraphInputsStable(graph, except, replay);
        } else {
          await assertObservedGraphInputsStable(graph, replay);
          if (validatedVersion > live.validatedChangeVersion) {
            live.validatedChangeVersion = validatedVersion;
          }
        }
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

  #areChangesCoveredByStamps(
    sinceVersion: number,
    stamps: ReadonlyMap<string, string>,
  ): boolean {
    if (sinceVersion === this.#session.changes.version) return true;
    const changes = this.#session.changes.since(sinceVersion);
    return (
      !changes.overflow &&
      changes.files.every((file) => stamps.has(normalizeAbsolutePath(file)))
    );
  }

  #graphCheckHandleMismatch(
    meta: CachedGraphCheckMeta,
    snapshotId: string | undefined,
  ): string | undefined {
    const mismatchFor = (handle: LiveSnapshotHandle): string | undefined => {
      if (handle.snapshot.graph.purpose !== 'complete') return 'handle-purpose';
      if (
        handle.snapshot.graph.artifactPlan.desiredRevision !==
        meta.desiredRevision
      ) {
        return 'handle-revision';
      }
      return handle.snapshot.graph.producerBuildReceipt?.identity ===
        meta.producerReceiptIdentity
        ? undefined
        : 'handle-receipt';
    };
    if (snapshotId !== undefined) {
      const handle = this.#liveHandles.get(snapshotId);
      return handle === undefined || handle.aborted
        ? 'handle-missing'
        : mismatchFor(handle);
    }
    for (const handle of this.#liveHandles.values()) {
      if (handle.aborted) continue;
      const mismatch = mismatchFor(handle);
      if (mismatch !== undefined) return mismatch;
    }
    return undefined;
  }

  #trySkipGraphCheck(
    request: RequestGovernanceTask,
  ): RequestGovernanceTaskResponse {
    const recordMiss = (reason: string): RequestGovernanceTaskResponse => {
      currentProfile()?.metric(
        `daemon.execution.graph-check.miss.${reason}`,
        ['invocation'],
        'calls',
        1,
      );
      return {
        dataVersion: graphCheckMissVersion,
        kind: 'execute',
      };
    };
    if (
      !request.cache ||
      this.#boundConfig?.cache === false ||
      this.#session.isDegraded ||
      !isQualifiedConfigHash(this.#boundConfigHash)
    ) {
      return recordMiss('ineligible');
    }
    const memo = this.#taskMemo.get(request.taskId);
    const cached = this.#latestData.get('graph-check');
    if (
      memo === undefined ||
      cached === undefined ||
      memo.dataKind !== 'graph-check' ||
      memo.passedVersion !== cached.dataVersion
    ) {
      return recordMiss('empty');
    }
    if (!this.#areChangesCoveredByStamps(cached.changeVersion, cached.stamps)) {
      return recordMiss('change-version');
    }
    const meta = cached.payload as CachedGraphCheckMeta;
    if (
      meta.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      return recordMiss('caller-environment');
    }
    const handleMismatch = this.#graphCheckHandleMismatch(
      meta,
      request.snapshotId,
    );
    if (handleMismatch !== undefined) {
      return recordMiss(handleMismatch);
    }
    if (!areStampsCurrent(cached.stamps)) {
      this.#latestData.delete('graph-check');
      this.#taskMemo.delete(request.taskId);
      return recordMiss('stamps');
    }
    return {
      dataVersion: cached.dataVersion,
      kind: 'skip',
      ...(memo.summary !== undefined && { summary: memo.summary }),
    };
  }

  #recordGraphCheckPass(request: ReportGovernanceTask): boolean {
    if (
      request.snapshotId === undefined ||
      this.#boundConfig?.cache === false ||
      this.#session.isDegraded ||
      !isQualifiedConfigHash(this.#boundConfigHash)
    ) {
      return false;
    }
    const configHash = this.#boundConfigHash;
    const handle = this.#liveHandles.get(request.snapshotId);
    if (
      handle === undefined ||
      handle.aborted ||
      handle.snapshot.graph.purpose !== 'complete' ||
      handle.snapshot.config.cache === false
    ) {
      return false;
    }
    const live = handle.factSets.get('graph');
    const verifiedVersion =
      live === undefined
        ? -1
        : Math.max(live.manifest.changeVersion, live.validatedChangeVersion);
    const hasGenerationAdvanced =
      handle.generation !== this.#session.cache.generation;
    if (
      live === undefined ||
      verifiedVersion !== this.#session.changes.version ||
      (hasGenerationAdvanced &&
        live.validatedChangeVersion !== verifiedVersion) ||
      live.manifest.configVersion !==
        effectiveConfigVersion(handle.snapshot.config)
    ) {
      return false;
    }
    const stamps = captureStamps(
      collectGraphCheckObservedPaths(handle, live, this.#root),
    );
    if (
      hasGenerationAdvanced &&
      !this.#areChangesCoveredByStamps(handle.snapshot.changeVersion, stamps)
    ) {
      return false;
    }
    currentProfile()?.metric(
      'daemon.execution.graph-check.stamps',
      ['invocation'],
      'items',
      stamps.size,
    );
    const desiredRevision = handle.snapshot.graph.artifactPlan.desiredRevision;
    const producerReceiptIdentity =
      handle.snapshot.graph.producerBuildReceipt?.identity;
    const dataVersion = analysisHash([
      'graph-check-v1',
      configHash,
      desiredRevision,
      producerReceiptIdentity ?? '',
      live.digest,
    ]);
    const meta: CachedGraphCheckMeta = {
      desiredRevision,
      producerReceiptIdentity,
      usedCallerEnvironment: handle.usedCallerEnvironment,
    };
    this.#latestData.set('graph-check', {
      changeVersion: verifiedVersion,
      dataVersion,
      payload: meta,
      stamps,
    });
    this.#taskMemo.set(request.taskId, {
      dataKind: 'graph-check',
      passedVersion: dataVersion,
      summary: request.summary,
    });
    return true;
  }

  async #ensureGovernanceData(
    dataKind: Exclude<GovernanceDataKind, 'graph-check'>,
    signal: AbortSignal,
  ): Promise<CachedGovernanceData> {
    const config = this.#boundConfig;
    if (config === undefined) {
      throw new Error('Daemon workspace is not bound.');
    }
    const existing = this.#latestData.get(dataKind);
    const currentChangeVersion = this.#session.changes.version;
    if (
      existing !== undefined &&
      existing.changeVersion === currentChangeVersion &&
      areStampsCurrent(existing.stamps)
    ) {
      return existing;
    }

    if (dataKind === 'user-tsconfig-graph') {
      const preflight = new LiminaPreflightManager({
        analysisCache: false,
        config,
        signal,
      });
      try {
        const workspaceContext = await preflight.ensureWorkspaceValidated();
        const pathIndex = await preflight.ensureWorkspacePathIndex();
        const observed: string[] = [
          ...workspaceContext.descriptorCandidates.map((entry) => entry.path),
          ...workspaceContext.sourceConfigPaths,
        ];
        this.#session.observePaths(observed);
        let entryConfigPaths: readonly string[] = [];
        if (workspaceContext.sourceConfigPaths.length > 0) {
          try {
            const entries = await resolveOwnershipEntries({
              config,
              packageRootForPath: (configPath) =>
                pathIndex.findPackageForPath(configPath)?.directory,
              sourceConfigPaths: workspaceContext.sourceConfigPaths,
            });
            entryConfigPaths = entries.activeEntryPaths;
          } catch {
            entryConfigPaths = [];
          }
        }
        const userGraph = collectUserTsconfigGraph({
          config,
          entryConfigPaths,
          isInActivatedRegion: (configPath) =>
            pathIndex.isSourceConfigPath(configPath),
        });
        for (const node of userGraph.nodes) {
          this.#session.observeExtendedConfigs(
            node.configPath,
            node.extendedSourceFiles,
            node.unresolvedExtends,
          );
          for (const file of node.extendedSourceFiles) observed.push(file);
          for (const file of node.unresolvedExtends) observed.push(file);
          for (const edge of node.references) observed.push(edge.resolvedPath);
        }
        const entry: CachedGovernanceData = {
          changeVersion: this.#session.changes.version,
          dataVersion: userGraph.dataVersion,
          payload: userGraph,
          stamps: captureStamps(observed),
        };
        this.#latestData.set(dataKind, entry);
        return entry;
      } finally {
        preflight.dispose();
      }
    }

    let graph: PreparedTsconfigGraph | undefined;
    const observed: string[] = [];
    for (const handle of this.#liveHandles.values()) {
      if (
        !handle.aborted &&
        handle.snapshot.graph.purpose === 'complete' &&
        handle.generation === this.#session.cache.generation
      ) {
        graph = handle.snapshot.graph;
        for (const entry of handle.snapshot.workspaceContext
          .sourceConfigPaths) {
          observed.push(entry);
        }
        break;
      }
    }
    let ownedPreflight: LiminaPreflightManager | undefined;
    if (graph === undefined) {
      try {
        const snapshot = await this.#computePreparedSnapshot({
          capabilities: ['graph:check'],
          config,
          force: false,
          profile: false,
          purpose: 'complete',
          signal,
        });
        ownedPreflight = snapshot.preflight;
        graph = snapshot.graph;
        for (const entry of snapshot.workspaceContext.sourceConfigPaths) {
          observed.push(entry);
        }
      } catch (error) {
        const diagnostic = getCycleDiagnosticGraph(error);
        if (diagnostic === undefined) throw error;
        graph = diagnostic;
      }
    }
    try {
      for (const units of graph.governedSources.values()) {
        for (const unit of units.values()) {
          observed.push(unit.configPath);
          for (const file of unit.ownedFileNames) observed.push(file);
          for (const file of unit.declarationFileNames) observed.push(file);
          const parsedSource = peekGovernedSourceConfig(unit);
          if (parsedSource !== undefined) {
            for (const entry of parsedSource.configClosure) {
              observed.push(entry.filePath);
            }
          }
        }
      }
      const stamps = captureStamps(observed);
      const changeVersion = this.#session.changes.version;
      const derived = buildDerivedReferenceGraphData(config.rootDir, graph);
      const derivedEntry: CachedGovernanceData = {
        changeVersion,
        dataVersion: derived.dataVersion,
        payload: derived,
        stamps,
      };
      this.#latestData.set('derived-reference-graph', derivedEntry);
      const owners = buildRegionFileOwnersData(config.rootDir, graph);
      const ownersEntry: CachedGovernanceData = {
        changeVersion,
        dataVersion: owners.dataVersion,
        payload: owners,
        stamps,
      };
      this.#latestData.set('region-file-owners', ownersEntry);
      return dataKind === 'derived-reference-graph'
        ? derivedEntry
        : ownersEntry;
    } finally {
      ownedPreflight?.dispose();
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
    this.#taskMemo.clear();
    this.#latestData.clear();
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId);
    }
  }

  async bindWorkspace(
    request: BindWorkspaceRequest,
    signal: AbortSignal,
  ): Promise<BindWorkspaceResponse> {
    signal.throwIfAborted();
    if (endpoint(request.rootDir).root !== this.#root) {
      throw new Error('Invalid workspace root for daemon bind request.');
    }
    if (this.#boundConfigHash === request.configHash) {
      return { configHash: request.configHash, reset: false };
    }
    const isReset = this.#boundConfigHash !== undefined;
    await this.#prewarm.reset();
    signal.throwIfAborted();
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId, true);
    }
    this.#taskMemo.clear();
    this.#latestData.clear();
    if (isReset) {
      this.#session.resetForConfigChange();
      this.#configResets++;
    }
    const config = receiveConfig(Buffer.from(request.config));
    this.#boundConfigHash = request.configHash;
    this.#boundConfig = config;
    return { configHash: request.configHash, reset: isReset };
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
    signal: AbortSignal,
  ): Promise<RequestGovernanceTaskResponse> {
    await this.#prewarm.preempt();
    await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    if (request.dataKind === 'graph-check') {
      return this.#trySkipGraphCheck(request);
    }
    const snapshot = await this.#ensureGovernanceData(request.dataKind, signal);
    const memo = this.#taskMemo.get(request.taskId);
    if (
      memo !== undefined &&
      request.cache &&
      memo.dataKind === request.dataKind &&
      memo.passedVersion === snapshot.dataVersion
    ) {
      return {
        dataVersion: snapshot.dataVersion,
        kind: 'skip',
        ...(memo.summary !== undefined && { summary: memo.summary }),
      };
    }
    const isReuse =
      request.clientHasVersion !== undefined &&
      request.clientHasVersion === snapshot.dataVersion;
    return {
      dataVersion: snapshot.dataVersion,
      kind: 'execute',
      ...(isReuse ? { reuseClientData: true } : { payload: snapshot.payload }),
    };
  }

  reportGovernanceTask(request: ReportGovernanceTask): boolean {
    if (request.status === 'error') {
      if (request.dataKind === 'graph-check') {
        this.#taskMemo.delete(request.taskId);
        this.#latestData.delete('graph-check');
        return true;
      }
      if (
        this.#taskMemo.get(request.taskId)?.passedVersion ===
        request.dataVersion
      ) {
        this.#taskMemo.delete(request.taskId);
      }
      return true;
    }
    if (request.dataKind === 'graph-check') {
      return this.#recordGraphCheckPass(request);
    }
    const latest = this.#latestData.get(request.dataKind);
    if (
      latest === undefined ||
      latest.dataVersion !== request.dataVersion ||
      latest.changeVersion !== this.#session.changes.version ||
      !areStampsCurrent(latest.stamps)
    ) {
      if (latest !== undefined && !areStampsCurrent(latest.stamps)) {
        this.#latestData.delete(request.dataKind);
      }
      return false;
    }
    this.#taskMemo.set(request.taskId, {
      dataKind: request.dataKind,
      passedVersion: request.dataVersion,
      summary: request.summary,
    });
    return true;
  }

  status(): {
    activeHandles: number;
    boundConfigHash: string | undefined;
    configResets: number;
    governance: Record<string, number>;
    prewarm: ReturnType<IdlePrewarm['status']>;
    taskMemoSize: number;
  } {
    return {
      activeHandles: this.#liveHandles.size,
      boundConfigHash: this.#boundConfigHash,
      configResets: this.#configResets,
      governance: this.#facts.status(),
      prewarm: this.#prewarm.status(),
      taskMemoSize: this.#taskMemo.size,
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
      const response = this.#registerSnapshot(computed, original, finishPhase);
      if (handle.usedCallerEnvironment) {
        const nextHandle = this.#liveHandles.get(response.snapshotId);
        if (nextHandle !== undefined) nextHandle.usedCallerEnvironment = true;
      }
      return response;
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
    const callerTracker = { accessed: false };
    const live = await withCallerEnvironmentTracker(callerTracker, () =>
      withRequestSignal(signal, () =>
        withCheckFileDigests(() =>
          withRawSourceConfigCache(() =>
            this.#session.cache.run(
              () => this.#facts.prepare(handle.snapshot, request, signal),
              request.domain,
            ),
          ),
        ),
      ),
    );
    if (callerTracker.accessed) handle.usedCallerEnvironment = true;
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
    const validatedVersion = this.#session.changes.version;
    await live.complete();
    signal.throwIfAborted();
    if (this.#liveFacts(request) !== live)
      throw new Error('Fact snapshot expired during validation.');
    if (validatedVersion > live.validatedChangeVersion) {
      live.validatedChangeVersion = validatedVersion;
    }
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
