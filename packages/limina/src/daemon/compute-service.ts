import type { ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import {
  collectUserTsconfigGraph,
  validateUserTsconfigGraph,
} from '#core/tsconfig/actions';
import { isNamedWorkspacePackage } from '#core/workspace/actions';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { withCheckFileDigests } from '#utils/file-digest';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
} from '#utils/module-specifier';
import {
  isInsideNodeModules,
  isPathInsideDirectory,
  normalizeAbsolutePath,
} from '#utils/path';
import {
  missingCallerEnvironment,
  requireCallerEnvironment,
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
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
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
import { readImplicitReferences } from '../core/build-graph/generated/config-readers';
import { peekGovernedSourceConfig } from '../core/build-graph/governed-sources';
import {
  captureProducerBuildInputs,
  issueProducerBuildReceipt,
  type ProducerBuildInputs,
  type ProducerBuildReceipt,
} from '../core/build-graph/producer-receipt';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { findPackageImportMatch } from '../core/packages/authority';
import { expandPackageImportTargets } from '../core/packages/import-targets';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import { collectDependencyGraph } from '../dependency-graph/runner';
import { LiminaPreflightManager } from '../preflight';
import type { StagedDetachedPublication } from '../preflight/analysis-cache-store';
import { materializePreparedGraphArtifacts } from '../preflight/materialization';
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
  DerivedReferenceGraphPackage,
  DerivedReferenceGraphRouteDiagnostic,
  GovernanceDataKind,
  GovernanceTaskSummary,
  MaterializeArtifactsRequest,
  MaterializeArtifactsResponse,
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
  readonly desiredRevision?: string;
  readonly payload: unknown;
  readonly producerReceiptIdentity?: string;
  readonly stamps: ReadonlyMap<string, string>;
  readonly usedCallerEnvironment?: boolean;
}

interface CachedHardBoundary {
  readonly changeVersion: number;
  readonly configHash: string;
  readonly configPath: string;
  readonly issues?: readonly LiminaCheckIssue[];
  readonly stamps: ReadonlyMap<string, string>;
}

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

function addObservedParentDirectories(
  files: ReadonlySet<string>,
  root: string,
): Set<string> {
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

function collectDerivedObservedPaths(
  snapshot: ComputedSnapshot,
  root: string,
): Set<string> {
  const { config, graph, workspaceContext, workspacePackages } = snapshot;
  const files = new Set<string>();
  const addFile = (rawPath: string) => {
    const normalized = normalizeAbsolutePath(rawPath);
    if (!isTransientLiminaPath(normalized) && !isInsideNodeModules(normalized))
      files.add(normalized);
  };
  if (config.configPath.length > 0) {
    addFile(config.configPath);
  }
  for (const entry of workspaceContext.descriptorCandidates) {
    addFile(entry.path);
  }
  for (const entry of workspaceContext.sourceConfigPaths) {
    addFile(entry);
  }
  for (const workspacePackage of workspacePackages) {
    addFile(path.join(workspacePackage.directory, 'package.json'));
  }
  for (const solutionPath of graph.ownershipPlan.solutions.keys()) {
    addFile(solutionPath);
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
  return addObservedParentDirectories(files, root);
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

function requiresPackageName(
  workspaceLookup: WorkspaceLookupIndex,
  file: string,
  specifier: string,
): boolean {
  if (isBarePackageSpecifier(specifier)) return true;
  if (!isPackageImportSpecifier(specifier)) return false;
  const manifest = workspaceLookup.findGovernedPackageScopeInfo(file)?.manifest;
  const match = findPackageImportMatch(manifest?.imports, specifier);
  return match
    ? expandPackageImportTargets(match.value, match.key, specifier).some(
        (target) =>
          typeof target === 'string' && isBarePackageSpecifier(target),
      )
    : false;
}

function buildDerivedReferenceGraphData(options: {
  readonly config: ResolvedLiminaConfig;
  readonly graph: PreparedTsconfigGraph;
  readonly graphRoute: PrepareResponse['graphRoute'];
  readonly workspaceLookup: WorkspaceLookupIndex;
}): DerivedReferenceGraphData {
  const { config, graph, graphRoute, workspaceLookup } = options;
  const rootDirectory = config.rootDir;
  const dtsToSource = new Map<string, string>();
  const dtsSourceNodes = new Set<string>();
  const nodeCheckers = new Map<string, string>();
  for (const [checkerName, units] of graph.governedSources) {
    for (const unit of units.values()) {
      const sourcePath = normalizeAbsolutePath(unit.configPath);
      nodeCheckers.set(sourcePath, checkerName);
      if (!('dtsConfigPath' in unit.buildProjection)) continue;
      dtsSourceNodes.add(sourcePath);
      dtsToSource.set(
        normalizeAbsolutePath(unit.buildProjection.dtsConfigPath),
        sourcePath,
      );
    }
  }
  const packageTargets = new Set<string>();
  const packageRequests = graph.dependencyAnalysis?.packageRequests ?? [];
  for (const request of packageRequests) {
    if (!requiresPackageName(workspaceLookup, request.file, request.specifier))
      continue;
    const rawFrom = normalizeAbsolutePath(request.consumerProject);
    const rawTo = normalizeAbsolutePath(request.providerProject);
    const from = dtsToSource.get(rawFrom) ?? rawFrom;
    const to = dtsToSource.get(rawTo) ?? rawTo;
    packageTargets.add(`${from}\0${to}`);
  }
  for (const sourcePath of dtsSourceNodes) {
    for (const reference of readImplicitReferences(config, sourcePath)
      .implicitRefs) {
      packageTargets.add(
        `${sourcePath}\0${normalizeAbsolutePath(reference.targetConfigPath)}`,
      );
    }
  }
  const edgeKinds = new Map<string, DerivedReferenceGraphEdge>();
  for (const edge of graph.dependencyEdges) {
    if (edge.kind === 'framework-schedule') continue;
    const from = normalizeAbsolutePath(edge.fromConfigPath);
    const to = normalizeAbsolutePath(edge.toConfigPath);
    const key = `${from}\0${to}`;
    if (
      dtsSourceNodes.has(from) &&
      requiresPackageName(workspaceLookup, edge.file, edge.importedSpecifier)
    ) {
      packageTargets.add(key);
    }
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
  const solutionNodes = graph.ownershipPlan.solutions
    .keys()
    .map(normalizeAbsolutePath)
    .toArray()
    .sort(compareCodeUnits);
  const edges = edgeKinds
    .values()
    .map((edge) => {
      const key = `${edge.from}\0${edge.to}`;
      return dtsSourceNodes.has(edge.from) && packageTargets.has(key)
        ? { ...edge, requiresPackageDeclaration: true }
        : edge;
    })
    .toArray()
    .sort(
      (left, right) =>
        compareCodeUnits(left.from, right.from) ||
        compareCodeUnits(left.to, right.to) ||
        compareCodeUnits(left.kind, right.kind),
    );
  const nodePackageMap = new Map<string, string>();
  const packageMap = new Map<string, DerivedReferenceGraphPackage>();
  for (const edge of edges) {
    if (
      edge.requiresPackageDeclaration !== true ||
      !nodeCheckers.has(edge.from) ||
      !nodeCheckers.has(edge.to)
    ) {
      continue;
    }
    const sourcePackage = workspaceLookup.findGovernedPackageScopeInfo(
      edge.from,
    );
    const targetPackage = workspaceLookup.findGovernedPackageScopeInfo(edge.to);
    if (
      sourcePackage === null ||
      targetPackage === null ||
      sourcePackage.directory === targetPackage.directory
    ) {
      continue;
    }
    const sourceDirectory = normalizeAbsolutePath(sourcePackage.directory);
    const targetDirectory = normalizeAbsolutePath(targetPackage.directory);
    nodePackageMap.set(edge.from, sourceDirectory);
    nodePackageMap.set(edge.to, targetDirectory);
    if (!packageMap.has(sourceDirectory)) {
      const importer = workspaceLookup.findImporterForFile(edge.from);
      packageMap.set(sourceDirectory, {
        declaredDependencies: [
          ...(importer?.declaredWorkspaceDependencies ?? []),
        ].sort(compareCodeUnits),
        manifestPath: normalizeAbsolutePath(
          path.join(sourceDirectory, 'package.json'),
        ),
        ...(isNamedWorkspacePackage(sourcePackage) && {
          name: sourcePackage.name,
        }),
      });
    }
    if (packageMap.has(targetDirectory)) continue;
    const importer = workspaceLookup.findImporterForFile(edge.to);
    packageMap.set(targetDirectory, {
      declaredDependencies: [
        ...(importer?.declaredWorkspaceDependencies ?? []),
      ].sort(compareCodeUnits),
      manifestPath: normalizeAbsolutePath(
        path.join(targetDirectory, 'package.json'),
      ),
      ...(isNamedWorkspacePackage(targetPackage) && {
        name: targetPackage.name,
      }),
    });
  }
  const nodePackages: Record<string, string> = {};
  for (const node of nodePackageMap.keys().toArray().sort(compareCodeUnits)) {
    nodePackages[node] = nodePackageMap.get(node)!;
  }
  const packages: Record<string, DerivedReferenceGraphPackage> = {};
  for (const directory of packageMap.keys().toArray().sort(compareCodeUnits)) {
    packages[directory] = packageMap.get(directory)!;
  }
  const routeDiagnostics: DerivedReferenceGraphRouteDiagnostic[] = (
    graphRoute?.diagnostics ?? []
  )
    .map((diagnostic) => ({
      checkerName: diagnostic.checkerName,
      detailLines: [...diagnostic.detailLines],
      ...(diagnostic.filePath !== undefined && {
        filePath: diagnostic.filePath,
      }),
      reason: diagnostic.reason,
      title: diagnostic.title,
    }))
    .sort(
      (left, right) =>
        compareCodeUnits(left.checkerName, right.checkerName) ||
        compareCodeUnits(left.filePath ?? '', right.filePath ?? '') ||
        compareCodeUnits(left.title, right.title),
    );
  const dataVersion = analysisHash([
    'derived-reference-graph-v2',
    rootDirectory,
    nodes,
    checkersRecord,
    solutionNodes,
    edges,
    nodePackages,
    packages,
    routeDiagnostics,
  ]);
  return {
    dataVersion,
    edges,
    nodeCheckers: checkersRecord,
    ...(nodePackageMap.size > 0 && { nodePackages }),
    nodes,
    ...(packageMap.size > 0 && { packages }),
    rootDir: rootDirectory,
    ...(routeDiagnostics.length > 0 && { routeDiagnostics }),
    ...(solutionNodes.length > 0 && { solutionNodes }),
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
  #hardBoundaryCache: CachedHardBoundary | undefined;
  #boundConfigHash: string | undefined;
  #boundConfig: ResolvedLiminaConfig | undefined;
  #boundConfigBuffer: Buffer | undefined;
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
                  await this.#ensureHardBoundaryAdmitted(config, signal, {
                    pathIndex: await preflight.ensureWorkspacePathIndex(),
                    workspaceContext,
                  });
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
        graph: serializePreparedGraph(computed.graph, {
          omitArtifactContent: true,
          omitKnip: !computed.capabilities.includes('source:check'),
        }),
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

  #hasDerivedHandleMismatch(
    cached: CachedGovernanceData,
    snapshotId: string | undefined,
  ): boolean {
    const isMismatch = (handle: LiveSnapshotHandle): boolean =>
      handle.snapshot.graph.purpose !== 'complete' ||
      handle.snapshot.graph.artifactPlan.desiredRevision !==
        cached.desiredRevision ||
      handle.snapshot.graph.producerBuildReceipt?.identity !==
        cached.producerReceiptIdentity;
    if (snapshotId !== undefined) {
      const handle = this.#liveHandles.get(snapshotId);
      return handle === undefined || handle.aborted || isMismatch(handle);
    }
    for (const handle of this.#liveHandles.values()) {
      if (!handle.aborted && isMismatch(handle)) return true;
    }
    return false;
  }

  async #ensureHardBoundaryAdmitted(
    config: ResolvedLiminaConfig,
    signal: AbortSignal,
    existing?: {
      readonly pathIndex: WorkspaceRegionPathIndex;
      readonly workspaceContext: NonNullable<
        PrepareResponse['workspaceContext']
      >;
    },
  ): Promise<void> {
    signal.throwIfAborted();
    const configHash = this.#boundConfigHash;
    const canCache =
      !this.#session.isDegraded &&
      isQualifiedConfigHash(configHash) &&
      this.#boundConfig?.configPath === config.configPath;
    const cached = this.#hardBoundaryCache;
    if (
      canCache &&
      cached !== undefined &&
      cached.configHash === configHash &&
      cached.configPath === config.configPath &&
      this.#areChangesCoveredByStamps(cached.changeVersion, cached.stamps) &&
      areStampsCurrent(cached.stamps)
    ) {
      if (cached.issues !== undefined) {
        throw new LiminaStructuredError(
          'User tsconfig reference graph validation failed.',
          [...cached.issues],
        );
      }
      return;
    }

    let ownedPreflight: LiminaPreflightManager | undefined;
    try {
      let workspaceContext = existing?.workspaceContext;
      let pathIndex = existing?.pathIndex;
      if (workspaceContext === undefined || pathIndex === undefined) {
        ownedPreflight = new LiminaPreflightManager({
          analysisCache: false,
          config,
          signal,
        });
        workspaceContext = await ownedPreflight.ensureWorkspaceValidated();
        pathIndex = await ownedPreflight.ensureWorkspacePathIndex();
      }
      const rawObserved: string[] = [
        ...workspaceContext.descriptorCandidates.map((entry) => entry.path),
        ...workspaceContext.sourceConfigPaths,
      ];
      if (config.configPath.length > 0) rawObserved.push(config.configPath);
      this.#session.observePaths([
        ...workspaceContext.descriptorCandidates.map((entry) => entry.path),
        ...workspaceContext.sourceConfigPaths,
      ]);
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
          // Defer invalid checker.include target selection errors to their owning task.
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
        rawObserved.push(node.configPath);
        for (const file of node.extendedSourceFiles) rawObserved.push(file);
        for (const file of node.unresolvedExtends) rawObserved.push(file);
        for (const edge of node.references) rawObserved.push(edge.resolvedPath);
      }
      const filtered = new Set<string>();
      for (const rawPath of rawObserved) {
        const normalized = normalizeAbsolutePath(rawPath);
        if (
          !isTransientLiminaPath(normalized) &&
          !isInsideNodeModules(normalized)
        ) {
          filtered.add(normalized);
        }
      }
      const stamps = captureStamps(
        addObservedParentDirectories(filtered, this.#root),
      );
      const validation = validateUserTsconfigGraph(config, userGraph);
      if (canCache) {
        this.#hardBoundaryCache = {
          changeVersion: this.#session.changes.version,
          configHash,
          configPath: config.configPath,
          ...(!validation.passed && { issues: validation.issues }),
          stamps,
        };
      }
      if (!validation.passed) {
        throw new LiminaStructuredError(
          'User tsconfig reference graph validation failed.',
          validation.issues,
        );
      }
    } finally {
      ownedPreflight?.dispose();
    }
  }

  async #ensureGovernanceData(
    dataKind: GovernanceDataKind,
    signal: AbortSignal,
    snapshotId?: string,
  ): Promise<CachedGovernanceData> {
    const config = this.#boundConfig;
    const configBuffer = this.#boundConfigBuffer;
    if (config === undefined || configBuffer === undefined) {
      throw new Error('Daemon workspace is not bound.');
    }
    const existing = this.#latestData.get(dataKind);
    if (
      existing?.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      requireCallerEnvironment();
    }
    const canReuseCache =
      !this.#session.isDegraded && isQualifiedConfigHash(this.#boundConfigHash);
    if (
      canReuseCache &&
      existing !== undefined &&
      this.#areChangesCoveredByStamps(
        existing.changeVersion,
        existing.stamps,
      ) &&
      (!existing.usedCallerEnvironment ||
        missingCallerEnvironment.getStore() === undefined) &&
      (dataKind !== 'derived-reference-graph' ||
        !this.#hasDerivedHandleMismatch(existing, snapshotId)) &&
      areStampsCurrent(existing.stamps)
    ) {
      return existing;
    }

    let snapshot: ComputedSnapshot | undefined;
    let hasUsedCallerEnvironment = false;
    if (snapshotId !== undefined) {
      const handle = this.#liveHandles.get(snapshotId);
      if (
        handle !== undefined &&
        !handle.aborted &&
        handle.snapshot.graph.purpose === 'complete'
      ) {
        snapshot = handle.snapshot;
        hasUsedCallerEnvironment =
          handle.usedCallerEnvironment || handle.snapshot.usedCallerEnvironment;
      }
    }
    if (snapshot === undefined) {
      for (const handle of this.#liveHandles.values()) {
        if (
          !handle.aborted &&
          handle.snapshot.graph.purpose === 'complete' &&
          handle.generation === this.#session.cache.generation
        ) {
          snapshot = handle.snapshot;
          hasUsedCallerEnvironment =
            handle.usedCallerEnvironment ||
            handle.snapshot.usedCallerEnvironment;
          break;
        }
      }
    }
    let ownedPreflight: LiminaPreflightManager | undefined;
    if (snapshot === undefined) {
      try {
        // Materialize a fresh config object per request so WeakMap-keyed caches
        // (such as framework config loads) never alias across CLI invocations.
        snapshot = await this.#computePreparedSnapshot({
          capabilities: ['graph:check'],
          config: receiveConfig(configBuffer),
          force: false,
          profile: false,
          purpose: 'complete',
          signal,
        });
        ownedPreflight = snapshot.preflight;
        hasUsedCallerEnvironment = snapshot.usedCallerEnvironment;
      } catch (error) {
        this.#latestData.delete('derived-reference-graph');
        this.#latestData.delete('region-file-owners');
        throw error;
      }
    }
    const activeSnapshot = snapshot;
    try {
      const graphRoute =
        activeSnapshot.graphRoute ??
        (await withRequestSignal(signal, () =>
          withCheckFileDigests(() =>
            withRawSourceConfigCache(() =>
              this.#session.cache.run(() =>
                activeSnapshot.preflight.ensureSourceGraphProjectExtensions(),
              ),
            ),
          ),
        ));
      const workspaceLookup =
        await activeSnapshot.preflight.ensureWorkspaceLookupIndex();
      const stamps = captureStamps(
        collectDerivedObservedPaths(activeSnapshot, this.#root),
      );
      const changeVersion = this.#session.changes.version;
      const derived = await withRawSourceConfigCache(() =>
        Promise.resolve(
          buildDerivedReferenceGraphData({
            config,
            graph: activeSnapshot.graph,
            graphRoute,
            workspaceLookup,
          }),
        ),
      );
      const desiredRevision = activeSnapshot.graph.artifactPlan.desiredRevision;
      const producerReceiptIdentity =
        activeSnapshot.graph.producerBuildReceipt?.identity;
      const derivedEntry: CachedGovernanceData = {
        changeVersion,
        dataVersion: derived.dataVersion,
        desiredRevision,
        payload: derived,
        ...(producerReceiptIdentity !== undefined && {
          producerReceiptIdentity,
        }),
        stamps,
        usedCallerEnvironment: hasUsedCallerEnvironment,
      };
      this.#latestData.set('derived-reference-graph', derivedEntry);
      const owners = buildRegionFileOwnersData(
        config.rootDir,
        activeSnapshot.graph,
      );
      const ownersEntry: CachedGovernanceData = {
        changeVersion,
        dataVersion: owners.dataVersion,
        desiredRevision,
        payload: owners,
        ...(producerReceiptIdentity !== undefined && {
          producerReceiptIdentity,
        }),
        stamps,
        usedCallerEnvironment: hasUsedCallerEnvironment,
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
    this.#hardBoundaryCache = undefined;
    this.#boundConfigBuffer = undefined;
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId);
    }
  }

  async validateWorkspace(signal: AbortSignal): Promise<void> {
    await this.#prewarm.preempt();
    await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    const config = this.#boundConfig;
    if (config === undefined) {
      throw new Error('Daemon workspace is not bound.');
    }
    await withRequestSignal(signal, () =>
      withCheckFileDigests(() =>
        withRawSourceConfigCache(() =>
          this.#ensureHardBoundaryAdmitted(config, signal),
        ),
      ),
    );
  }

  async materializeArtifacts(
    request: MaterializeArtifactsRequest,
    signal: AbortSignal,
  ): Promise<MaterializeArtifactsResponse> {
    signal.throwIfAborted();
    const handle = this.#liveHandles.get(request.snapshotId);
    if (handle === undefined || handle.aborted) {
      throw new Error('Daemon snapshot is no longer active.');
    }
    const { graph, preflight } = handle.snapshot;
    const outcome = await withRequestSignal(signal, () =>
      materializePreparedGraphArtifacts(
        preflight.artifactNamespace,
        graph,
        preflight.run.metrics,
      ),
    );
    if (outcome === 'needs-replan') {
      return { kind: 'needs-replan' };
    }
    return {
      changed: graph.changed,
      desiredRevision: graph.artifactPlan.desiredRevision,
      kind: 'materialized',
    };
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
    this.#hardBoundaryCache = undefined;
    if (isReset) {
      this.#session.resetForConfigChange();
      this.#configResets++;
    }
    const configBuffer = Buffer.from(request.config);
    const config = receiveConfig(configBuffer);
    this.#boundConfigHash = request.configHash;
    this.#boundConfig = config;
    this.#boundConfigBuffer = configBuffer;
    return { configHash: request.configHash, reset: isReset };
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
    signal: AbortSignal,
  ): Promise<RequestGovernanceTaskResponse> {
    await this.#prewarm.preempt();
    await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    const snapshot = await this.#ensureGovernanceData(
      request.dataKind,
      signal,
      request.snapshotId,
    );
    const memo = this.#taskMemo.get(request.taskId);
    const canSkip =
      request.cache &&
      !this.#session.isDegraded &&
      isQualifiedConfigHash(this.#boundConfigHash) &&
      (!snapshot.usedCallerEnvironment ||
        missingCallerEnvironment.getStore() === undefined);
    if (
      canSkip &&
      memo !== undefined &&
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
      if (
        this.#taskMemo.get(request.taskId)?.passedVersion ===
        request.dataVersion
      ) {
        this.#taskMemo.delete(request.taskId);
      }
      return true;
    }
    if (
      this.#session.isDegraded ||
      !isQualifiedConfigHash(this.#boundConfigHash)
    ) {
      return false;
    }
    const latest = this.#latestData.get(request.dataKind);
    if (
      latest === undefined ||
      latest.dataVersion !== request.dataVersion ||
      !this.#areChangesCoveredByStamps(latest.changeVersion, latest.stamps) ||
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
