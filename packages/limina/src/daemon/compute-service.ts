import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import type { PreparedTsconfigGraph } from '#core/build-graph/runner';
import {
  collectUserTsconfigGraph,
  validateUserTsconfigGraph,
} from '#core/tsconfig/actions';
import { isNamedWorkspacePackage } from '#core/workspace/actions';
import { analysisHash } from '#utils/analysis-hash';
import {
  compareCodeUnits,
  uniqueCodeUnitSortedStrings as uniqueSortedStrings,
} from '#utils/collections';
import { withCheckFileDigests } from '#utils/file-digest';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
} from '#utils/module-specifier';
import { isInsideNodeModules, normalizeAbsolutePath } from '#utils/path';
import {
  missingCallerEnvironment,
  requireCallerEnvironment,
  withCallerEnvironmentTracker,
  withRequestSignal,
} from '#utils/request-signal';
import { withRawSourceConfigCache } from '#utils/source-config-text';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
import { getBoundConfigModuleSnapshot } from '../config/input-observation';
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
  readMaterializationMarker,
  readMaterializationStateSnapshot,
} from '../core/build-graph/materialization-state';
import {
  captureProducerBuildInputs,
  issueProducerBuildReceipt,
  type ProducerBuildInputs,
  type ProducerBuildReceipt,
} from '../core/build-graph/producer-receipt';
import { createSvelteDeclarationBindings } from '../core/build-graph/svelte-consumer-view';
import type { GovernanceCapabilityId } from '../core/facts/subscription';
import { findPackageImportMatch } from '../core/packages/authority';
import { expandPackageImportTargets } from '../core/packages/import-targets';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionPathIndex } from '../core/workspace/validated-context';
import { collectDependencyGraph } from '../dependency-graph/runner';
import {
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../domain/artifacts/namespace';
import { LiminaPreflightManager } from '../preflight';
import type { StagedDetachedPublication } from '../preflight/analysis-cache-store';
import { materializePreparedGraphArtifacts } from '../preflight/materialization';
import { executionCompilationEvidence } from '../typecheck/admission/compilation';
import type { ExecutionReferenceClosure } from '../typecheck/admission/reference-closure';
import type { TypecheckTarget } from '../typecheck/target-types';
import {
  captureDaemonProfileTelemetry,
  captureExecutionInput,
  type DaemonProfileMetricEntry,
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
import type { IncompatibleTrigger } from './exit';
import type {
  FactBinding,
  FactManifest,
  FactMetrics,
  FactRequest,
} from './fact-manifest';
import {
  addObservedParentDirectories,
  areStampsCurrent,
  buildProofCoverageEntry,
  buildSourceKnipPlanEntry,
  buildSourceProjectsEntries,
  type CachedFileDigest,
  type CachedSourceProjectFacts,
  captureStamps,
  isTransientLiminaPath,
  type SourceProjectFactsRecord,
} from './governance-data';
import { IdlePrewarm, type PrewarmBinding } from './prewarm';
import type {
  BindWorkspaceRequest,
  BindWorkspaceResponse,
  DerivedReferenceGraphData,
  DerivedReferenceGraphEdge,
  DerivedReferenceGraphPackage,
  DerivedReferenceGraphRouteDiagnostic,
  GovernanceDataKind,
  GovernanceProjectTaskResponse,
  GovernanceTaskSummary,
  MaterializeArtifactsRequest,
  MaterializeArtifactsResponse,
  PrepareRequest,
  RegionFileOwnersData,
  ReportGovernanceTask,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
  SourceProjectsManifestData,
} from './protocol';
import {
  publicationChunk,
  publicationForTransfer,
  type PublicationRead,
} from './publication-blocks';
import type { DaemonRuntimeMonitor } from './runtime-monitor';
import {
  type ExecutionInputValidationGuard,
  SelectedExecutionInputs,
} from './selected-execution-inputs';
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

interface GraphValidationCheckpoint {
  readonly changeVersion: number;
  readonly stamps: Map<string, string>;
}

interface LiveSnapshotHandle {
  readonly closures: Map<string, RegisteredExecutionInput>;
  readonly scopes: Map<string, SelectedExecutionInputs>;
  readonly factSets: Map<string, LiveFactSet>;
  aborted: boolean;
  readonly generation: number;
  graphValidation?: GraphValidationCheckpoint;
  readonly snapshot: ComputedSnapshot;
  usedCallerEnvironment: boolean;
  readonly producer?: {
    readonly baseline: ProducerBuildInputs;
    readonly request: PrepareRequest;
  };
  stagedPublication?: StagedDetachedPublication;
}

type CachedPrepareResponseTemplate = Omit<
  PrepareResponse,
  'cachePublication' | 'snapshotId' | 'telemetry'
>;

interface CachedPreparedSnapshot {
  readonly changeVersion: number;
  readonly configHash: string;
  readonly producerBaseline?: ProducerBuildInputs;
  publishedStoreRevision: string | undefined;
  readonly responseTemplate: CachedPrepareResponseTemplate;
  readonly snapshot: ComputedSnapshot;
  readonly stamps: Map<string, string>;
  storeRevision: string | undefined;
}

interface CachedConsumerSnapshot extends CachedPreparedSnapshot {
  readonly producerDesiredRevision: string;
  readonly receiptIdentity: string;
  readonly usedCallerEnvironment: boolean;
}

function toPrepareResponseTemplate(
  response: PrepareResponse,
): CachedPrepareResponseTemplate {
  return {
    ...(response.dependencyGraph !== undefined && {
      dependencyGraph: response.dependencyGraph,
    }),
    ...(response.entryRoutes !== undefined && {
      entryRoutes: response.entryRoutes,
    }),
    ...(response.expectedSourceFiles !== undefined && {
      expectedSourceFiles: response.expectedSourceFiles,
    }),
    ...(response.frameworkInferenceAmbiguities !== undefined && {
      frameworkInferenceAmbiguities: response.frameworkInferenceAmbiguities,
    }),
    generation: response.generation,
    ...(response.graph !== undefined && { graph: response.graph }),
    ...(response.graphRoute !== undefined && {
      graphRoute: response.graphRoute,
    }),
    ...(response.graphRoutes !== undefined && {
      graphRoutes: response.graphRoutes,
    }),
    ...(response.hasSvelteCheckProjects !== undefined && {
      hasSvelteCheckProjects: response.hasSvelteCheckProjects,
    }),
    ...(response.packageOwners !== undefined && {
      packageOwners: response.packageOwners,
    }),
    ...(response.workspaceContext !== undefined && {
      workspaceContext: response.workspaceContext,
    }),
    ...(response.workspaceDependencyDeclarations !== undefined && {
      workspaceDependencyDeclarations: response.workspaceDependencyDeclarations,
    }),
    ...(response.workspacePackages !== undefined && {
      workspacePackages: response.workspacePackages,
    }),
  };
}

function resolveInitialPublishedStoreRevision(
  stagedPublication: StagedDetachedPublication | undefined,
  storeRevision: string | undefined,
): string | undefined {
  return storeRevision !== undefined &&
    stagedPublication?.payload.kind === 'unchanged' &&
    stagedPublication.payload.baseline.kind === 'present' &&
    stagedPublication.payload.baseline.revision === storeRevision
    ? storeRevision
    : undefined;
}

function collectOwnedArtifactPaths(snapshot: ComputedSnapshot): Set<string> {
  const owned = new Set<string>();
  const addNamespace = (
    namespace: LiminaArtifactNamespace,
    plan: ComputedSnapshot['graph']['artifactPlan'],
  ) => {
    owned.add(
      normalizeAbsolutePath(path.join(namespace.rootDir, 'manifest.json')),
    );
    for (const relative of plan.baseOwnedPaths) {
      owned.add(
        normalizeAbsolutePath(
          resolveArtifactNamespaceRelativePath(namespace, relative),
        ),
      );
    }
    for (const relative of plan.ownedPaths) {
      owned.add(
        normalizeAbsolutePath(
          resolveArtifactNamespaceRelativePath(namespace, relative),
        ),
      );
    }
    for (const change of plan.changes) {
      owned.add(
        normalizeAbsolutePath(
          change.status === 'delete' ? change.path : change.artifact.path,
        ),
      );
    }
  };
  addNamespace(
    snapshot.preflight.artifactNamespace,
    snapshot.graph.artifactPlan,
  );
  const auxiliaries = snapshot.graph.auxiliaryArtifacts ?? [];
  for (const auxiliary of auxiliaries) {
    addNamespace(auxiliary.namespace, auxiliary.plan);
  }
  return owned;
}

async function areMaterializationStatesCurrent(
  snapshot: ComputedSnapshot,
): Promise<boolean> {
  const checks: {
    readonly baseRevision: string;
    readonly namespace: LiminaArtifactNamespace;
  }[] = [
    {
      baseRevision: snapshot.graph.artifactPlan.baseRevision,
      namespace: snapshot.preflight.artifactNamespace,
    },
    ...(snapshot.graph.auxiliaryArtifacts ?? []).map((auxiliary) => ({
      baseRevision: auxiliary.plan.baseRevision,
      namespace: auxiliary.namespace,
    })),
  ];
  for (const check of checks) {
    try {
      const marker = await readMaterializationMarker(check.namespace);
      if (marker !== null) return false;
      const current = await readMaterializationStateSnapshot(check.namespace);
      if (current.revision !== check.baseRevision) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function collectSnapshotStamps(
  snapshot: ComputedSnapshot,
  root: string,
  extraPaths?: Iterable<string>,
): Map<string, string> {
  const { config, graph, workspaceContext, workspacePackages } = snapshot;
  const ownedArtifacts = collectOwnedArtifactPaths(snapshot);
  const normalizedStorePath =
    snapshot.storePath === undefined
      ? undefined
      : normalizeAbsolutePath(snapshot.storePath);
  const files = new Set<string>([
    normalizeAbsolutePath(root),
    normalizeAbsolutePath(config.rootDir),
  ]);
  const addFile = (rawPath: string) => {
    const normalized = normalizeAbsolutePath(rawPath);
    if (
      normalized === normalizedStorePath ||
      isTransientLiminaPath(normalized) ||
      ownedArtifacts.has(normalized)
    ) {
      return;
    }
    files.add(normalized);
  };
  if (config.configPath.length > 0) addFile(config.configPath);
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
  if (snapshot.proofInputs !== undefined) {
    for (const file of snapshot.proofInputs.paths) addFile(file);
  }
  if (snapshot.expectedSourceFiles !== undefined) {
    for (const file of snapshot.expectedSourceFiles) addFile(file);
  }
  if (extraPaths !== undefined) {
    for (const file of extraPaths) addFile(file);
  }
  return captureStamps(addObservedParentDirectories(files, root, true));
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
  readonly allowlistPaths?: readonly string[];
  readonly changeVersion: number;
  readonly dataVersion: string;
  readonly desiredRevision?: string;
  readonly factsMetrics?: FactMetrics;
  readonly payload: unknown;
  readonly producerReceiptIdentity?: string;
  readonly stamps: Map<string, string>;
  readonly usedCallerEnvironment?: boolean;
}

interface EnsureGovernanceDataResult {
  readonly entry: CachedGovernanceData;
  readonly telemetry?: DaemonProfileTelemetry;
}

function requiredCapabilityForDataKind(
  dataKind: GovernanceDataKind,
): GovernanceCapabilityId {
  switch (dataKind) {
    case 'proof-coverage': {
      return 'proof:check';
    }
    case 'source-knip-plan':
    case 'source-project-facts':
    case 'source-projects-manifest': {
      return 'source:check';
    }
    default: {
      return 'graph:check';
    }
  }
}

function sourceFactMetricsToTelemetry(
  metrics: FactMetrics,
): DaemonProfileMetricEntry[] {
  return Object.entries(metrics).map(([key, value]) => ({
    key: `governance.source.facts.${key}`,
    scope: ['invocation'],
    unit: key.endsWith('Us') ? 'us' : 'items',
    value,
  }));
}

function mergeProfileTelemetry(
  base: DaemonProfileTelemetry | undefined,
  extraMetrics: readonly DaemonProfileMetricEntry[],
): DaemonProfileTelemetry | undefined {
  if (base === undefined && extraMetrics.length === 0) return undefined;
  return {
    decisions: base?.decisions ?? [],
    metrics: [...(base?.metrics ?? []), ...extraMetrics],
  };
}

interface CachedHardBoundary {
  readonly changeVersion: number;
  readonly configHash: string;
  readonly configPath: string;
  readonly issues?: readonly LiminaCheckIssue[];
  readonly stamps: Map<string, string>;
}

function isQualifiedConfigHash(hash: string | undefined): hash is string {
  return hash !== undefined && !hash.startsWith('unqualified:');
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
  readonly #preflightRefs = new WeakMap<LiminaPreflightManager, number>();
  readonly #preflightControllers = new WeakMap<
    LiminaPreflightManager,
    AbortController
  >();
  readonly #preparedSnapshotCache = new Map<
    PreparedTsconfigGraph['purpose'],
    CachedPreparedSnapshot
  >();
  #consumerSnapshotCache: CachedConsumerSnapshot | undefined;
  readonly #monitor: DaemonRuntimeMonitor | undefined;
  readonly #prewarm: IdlePrewarm;
  readonly #taskMemo = new Map<string, GovernanceTaskMemoEntry>();
  readonly #latestData = new Map<GovernanceDataKind, CachedGovernanceData>();
  readonly #fileDigestCache = new Map<string, CachedFileDigest>();
  readonly #sourceProjectFactsCache = new Map<
    string,
    CachedSourceProjectFacts
  >();
  #hardBoundaryCache: CachedHardBoundary | undefined;
  #boundConfigHash: string | undefined;
  #boundConfig: ResolvedLiminaConfig | undefined;
  #boundConfigBuffer: Buffer | undefined;
  #configResets = 0;

  constructor(options: {
    root: string;
    session: WorkspaceSession;
    monitor?: DaemonRuntimeMonitor;
    onIncompatible?: (trigger: IncompatibleTrigger) => void;
  }) {
    this.#root = options.root;
    this.#session = options.session;
    this.#monitor = options.monitor;
    this.#facts = new SnapshotFacts(options.session);
    this.#prewarm = new IdlePrewarm({
      root: options.root,
      session: options.session,
      ...(options.monitor !== undefined && {
        checkRuntime: () => options.monitor!.checkIdle(),
      }),
      ...(options.onIncompatible !== undefined && {
        onIncompatible: options.onIncompatible,
      }),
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
                const existingController =
                  options.consumer === undefined
                    ? undefined
                    : this.#preflightControllers.get(
                        options.consumer.preflight,
                      );
                // Bind each LiminaPreflightManager to its own AbortController
                // forwarded only while the request is computing, so a finished
                // client closing its socket cannot abort a cached snapshot.
                const preflightController =
                  existingController ?? new AbortController();
                const onAbort = () => {
                  preflightController.abort(signal.reason);
                };
                if (signal.aborted) {
                  preflightController.abort(signal.reason);
                } else {
                  signal.addEventListener('abort', onAbort, { once: true });
                }
                const preflight =
                  options.consumer?.preflight ??
                  new LiminaPreflightManager({
                    analysisCache:
                      config.cache !== false &&
                      (options.detached ? 'detached' : 'read-only'),
                    config,
                    forceAnalysisCache: force,
                    signal: preflightController.signal,
                    subscriptionPlan,
                  });
                if (options.consumer === undefined) {
                  this.#preflightControllers.set(
                    preflight,
                    preflightController,
                  );
                }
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
                } finally {
                  signal.removeEventListener('abort', onAbort);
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
      this.#retainPreflight(computed.preflight);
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
      this.#releasePreflight(computed.preflight);
      throw error;
    }
  }

  #retainPreflight(preflight: LiminaPreflightManager): void {
    this.#preflightRefs.set(
      preflight,
      (this.#preflightRefs.get(preflight) ?? 0) + 1,
    );
  }

  #preflightRefCount(preflight: LiminaPreflightManager): number {
    return this.#preflightRefs.get(preflight) ?? 0;
  }

  #releasePreflight(preflight: LiminaPreflightManager): void {
    const next = this.#preflightRefCount(preflight) - 1;
    if (next <= 0) {
      this.#preflightRefs.delete(preflight);
      preflight.dispose();
    } else {
      this.#preflightRefs.set(preflight, next);
    }
  }

  #setPreparedSnapshotCache(entry: CachedPreparedSnapshot): void {
    const key = entry.snapshot.graph.purpose;
    const previous = this.#preparedSnapshotCache.get(key);
    this.#retainPreflight(entry.snapshot.preflight);
    this.#preparedSnapshotCache.set(key, entry);
    if (previous !== undefined) {
      this.#releasePreflight(previous.snapshot.preflight);
    }
  }

  #setConsumerSnapshotCache(entry: CachedConsumerSnapshot): void {
    const previous = this.#consumerSnapshotCache;
    this.#retainPreflight(entry.snapshot.preflight);
    this.#consumerSnapshotCache = entry;
    if (previous !== undefined) {
      this.#releasePreflight(previous.snapshot.preflight);
    }
  }

  #evictCachedSnapshotsForPreflight(preflight: LiminaPreflightManager): void {
    for (const [key, entry] of this.#preparedSnapshotCache) {
      if (entry.snapshot.preflight !== preflight) continue;
      this.#preparedSnapshotCache.delete(key);
      this.#releasePreflight(entry.snapshot.preflight);
    }
    if (this.#consumerSnapshotCache?.snapshot.preflight !== preflight) return;
    const previous = this.#consumerSnapshotCache;
    this.#consumerSnapshotCache = undefined;
    this.#releasePreflight(previous.snapshot.preflight);
  }

  #evictCachedPreparedForPreflight(preflight: LiminaPreflightManager): void {
    for (const [key, entry] of this.#preparedSnapshotCache) {
      if (entry.snapshot.preflight !== preflight) continue;
      this.#preparedSnapshotCache.delete(key);
      this.#releasePreflight(entry.snapshot.preflight);
    }
  }

  #clearSnapshotCaches(): void {
    for (const entry of this.#preparedSnapshotCache.values()) {
      this.#releasePreflight(entry.snapshot.preflight);
    }
    this.#preparedSnapshotCache.clear();
    if (this.#consumerSnapshotCache === undefined) return;
    const previous = this.#consumerSnapshotCache;
    this.#consumerSnapshotCache = undefined;
    this.#releasePreflight(previous.snapshot.preflight);
  }

  #canUseStampFastPath(): boolean {
    return (
      !this.#session.isDegraded && isQualifiedConfigHash(this.#boundConfigHash)
    );
  }

  #isCachedSnapshotConfigEligible(
    config: ResolvedLiminaConfig,
    isForce: boolean,
    configBuffer?: Buffer,
  ): boolean {
    return (
      !isForce &&
      config.cache !== false &&
      this.#canUseStampFastPath() &&
      this.#boundConfigBuffer !== undefined &&
      (configBuffer === undefined ||
        this.#boundConfigBuffer.equals(configBuffer))
    );
  }

  async #isCachedSnapshotReusable(
    cached: CachedPreparedSnapshot,
    options: {
      readonly canPublish: boolean;
      readonly capabilities: readonly GovernanceCapabilityId[];
      readonly configHash: string;
      readonly usedCallerEnvironment: boolean;
    },
  ): Promise<boolean> {
    if (
      cached.configHash !== options.configHash ||
      cached.snapshot.generation !== this.#session.cache.generation ||
      !isDeepStrictEqual(cached.snapshot.capabilities, options.capabilities)
    ) {
      return false;
    }
    if (
      options.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      return false;
    }
    const currentStoreRevision = readPhysicalRevision(
      cached.snapshot.storePath,
    );
    return (
      currentStoreRevision === cached.storeRevision &&
      (!options.canPublish ||
        cached.snapshot.graph.purpose !== 'complete' ||
        cached.snapshot.storePath === undefined ||
        (cached.publishedStoreRevision !== undefined &&
          cached.publishedStoreRevision === currentStoreRevision)) &&
      this.#areChangesCoveredByStamps(cached.changeVersion, cached.stamps) &&
      areStampsCurrent(cached.stamps) &&
      (await areMaterializationStatesCurrent(cached.snapshot))
    );
  }

  #selectPreparedCacheCandidate(
    purpose: PrepareRequest['purpose'],
  ): CachedPreparedSnapshot | undefined {
    if (purpose !== 'auto') return this.#preparedSnapshotCache.get(purpose);
    const producer = this.#preparedSnapshotCache.get('producer-build');
    if (producer?.snapshot.hasSvelteCheckProjects) return producer;
    const complete = this.#preparedSnapshotCache.get('complete');
    return complete !== undefined && !complete.snapshot.hasSvelteCheckProjects
      ? complete
      : undefined;
  }

  #registerReusedSnapshot(options: {
    readonly cached: CachedPreparedSnapshot;
    readonly producerRequest?: PrepareRequest;
    readonly usedCallerEnvironment: boolean;
  }): string {
    const { cached, producerRequest, usedCallerEnvironment } = options;
    const snapshotId = randomUUID();
    this.#retainPreflight(cached.snapshot.preflight);
    this.#liveHandles.set(snapshotId, {
      aborted: false,
      closures: new Map(),
      factSets: new Map(),
      generation: cached.snapshot.generation,
      producer:
        producerRequest !== undefined &&
        cached.producerBaseline !== undefined &&
        cached.snapshot.graph.purpose === 'producer-build'
          ? {
              baseline: cached.producerBaseline,
              request: producerRequest,
            }
          : undefined,
      scopes: new Map(),
      snapshot: cached.snapshot,
      usedCallerEnvironment,
    });
    return snapshotId;
  }

  #makeValidationGuard(
    profile: AnalysisObserver | undefined,
  ): ExecutionInputValidationGuard | undefined {
    if (!this.#canUseStampFastPath()) return undefined;
    return {
      changeVersion: () => this.#session.changes.version,
      isCurrent: (checkpoint) =>
        this.#canUseStampFastPath() &&
        this.#areChangesCoveredByStamps(
          checkpoint.changeVersion,
          checkpoint.stamps,
        ) &&
        areStampsCurrent(checkpoint.stamps),
      onReuse: () => {
        profile?.metric(
          'daemon.execution.validate.reused',
          ['invocation'],
          'calls',
          1,
        );
      },
      root: this.#root,
    };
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
        const checkpoint = handle.graphValidation;
        if (
          checkpoint !== undefined &&
          handle.factSets.size === 0 &&
          this.#canUseStampFastPath() &&
          this.#areChangesCoveredByStamps(
            checkpoint.changeVersion,
            checkpoint.stamps,
          ) &&
          areStampsCurrent(checkpoint.stamps)
        ) {
          return { ok: true };
        }
        const beforeVersion = this.#session.changes.version;
        const graphPaths =
          handle.factSets.size === 0 && this.#canUseStampFastPath()
            ? getObservedGraphInputPaths(graph)
            : undefined;
        const candidateStamps =
          graphPaths === undefined
            ? undefined
            : captureStamps(
                addObservedParentDirectories(graphPaths, this.#root),
              );
        await assertObservedGraphInputsStable(graph, replay);
        if (candidateStamps !== undefined) {
          handle.graphValidation = {
            changeVersion: beforeVersion,
            stamps: candidateStamps,
          };
        }
        return { ok: true };
      }
      const scopeId =
        request.mode === 'selected' ? request.scopeId : randomUUID();
      const scope =
        request.mode === 'selected'
          ? handle.scopes.get(scopeId)
          : new SelectedExecutionInputs(graph, request);
      if (!scope) throw new Error('Unknown execution input scope.');
      const paths = await scope.validate(
        request.except,
        replay,
        this.#makeValidationGuard(currentProfile()),
      );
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

  #isCachedGovernanceDataReusable(
    dataKind: GovernanceDataKind,
    existing: CachedGovernanceData | undefined,
    snapshotId: string | undefined,
    sortedAllowlistPaths: readonly string[] | undefined,
  ): existing is CachedGovernanceData {
    return (
      existing !== undefined &&
      !this.#session.isDegraded &&
      isQualifiedConfigHash(this.#boundConfigHash) &&
      (dataKind !== 'proof-coverage' ||
        isDeepStrictEqual(
          existing.allowlistPaths ?? [],
          sortedAllowlistPaths ?? [],
        )) &&
      this.#areChangesCoveredByStamps(
        existing.changeVersion,
        existing.stamps,
      ) &&
      (!existing.usedCallerEnvironment ||
        missingCallerEnvironment.getStore() === undefined) &&
      !this.#hasDerivedHandleMismatch(existing, snapshotId) &&
      areStampsCurrent(existing.stamps)
    );
  }

  async #ensureGovernanceData(
    dataKind: GovernanceDataKind,
    signal: AbortSignal,
    options?: {
      readonly allowlistPaths?: readonly string[];
      readonly profile?: boolean;
      readonly snapshotId?: string;
    },
  ): Promise<EnsureGovernanceDataResult> {
    const config = this.#boundConfig;
    const configBuffer = this.#boundConfigBuffer;
    if (config === undefined || configBuffer === undefined) {
      throw new Error('Daemon workspace is not bound.');
    }
    const snapshotId = options?.snapshotId;
    const isProfile = options?.profile === true;
    const sortedAllowlistPaths =
      dataKind === 'proof-coverage'
        ? uniqueSortedStrings(options?.allowlistPaths ?? [])
        : undefined;
    const existing = this.#latestData.get(dataKind);
    if (
      existing?.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      requireCallerEnvironment();
    }
    if (
      this.#isCachedGovernanceDataReusable(
        dataKind,
        existing,
        snapshotId,
        sortedAllowlistPaths,
      )
    ) {
      let telemetry: DaemonProfileTelemetry | undefined;
      if (isProfile && dataKind === 'source-projects-manifest') {
        const manifest = existing.payload as SourceProjectsManifestData;
        const count = manifest.projects.length;
        telemetry = mergeProfileTelemetry(
          undefined,
          sourceFactMetricsToTelemetry({
            adopted: 0,
            collected: 0,
            collectionUs: 0,
            reused: count,
            validationUs: 0,
            visited: count,
          }),
        );
      }
      return {
        entry: existing,
        ...(telemetry !== undefined && { telemetry }),
      };
    }

    const requiredCapability = requiredCapabilityForDataKind(dataKind);
    let snapshot: ComputedSnapshot | undefined;
    let hasUsedCallerEnvironment = false;
    if (snapshotId !== undefined) {
      const handle = this.#liveHandles.get(snapshotId);
      if (
        handle !== undefined &&
        !handle.aborted &&
        handle.snapshot.graph.purpose === 'complete' &&
        handle.snapshot.capabilities.includes(requiredCapability)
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
          handle.generation === this.#session.cache.generation &&
          handle.snapshot.capabilities.includes(requiredCapability)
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
    let ownedTelemetry: DaemonProfileTelemetry | undefined;
    if (snapshot === undefined) {
      try {
        // Materialize a fresh config object per request so WeakMap-keyed caches
        // (such as framework config loads) never alias across CLI invocations.
        snapshot = await this.#computePreparedSnapshot({
          capabilities: [requiredCapability],
          config: receiveConfig(configBuffer),
          force: false,
          profile: isProfile,
          purpose: 'complete',
          signal,
        });
        ownedPreflight = snapshot.preflight;
        ownedTelemetry = isProfile ? snapshot.telemetry : undefined;
        hasUsedCallerEnvironment = snapshot.usedCallerEnvironment;
      } catch (error) {
        this.#latestData.clear();
        throw error;
      }
    }
    const activeSnapshot = snapshot;
    const desiredRevision = activeSnapshot.graph.artifactPlan.desiredRevision;
    const producerReceiptIdentity =
      activeSnapshot.graph.producerBuildReceipt?.identity;
    const runScoped = <T>(operation: () => Promise<T>): Promise<T> =>
      withRequestSignal(signal, () =>
        withCheckFileDigests(() =>
          withRawSourceConfigCache(() => this.#session.cache.run(operation)),
        ),
      );
    const makeEntry = (
      entryData: Omit<
        CachedGovernanceData,
        'desiredRevision' | 'producerReceiptIdentity' | 'usedCallerEnvironment'
      >,
    ): CachedGovernanceData => ({
      ...entryData,
      desiredRevision,
      ...(producerReceiptIdentity !== undefined && {
        producerReceiptIdentity,
      }),
      usedCallerEnvironment: hasUsedCallerEnvironment,
    });

    try {
      const workspaceLookup =
        await activeSnapshot.preflight.ensureWorkspaceLookupIndex();
      const baseObservedPaths = collectDerivedObservedPaths(
        activeSnapshot,
        this.#root,
      );
      const ensureDerivedGraph = async (
        graphRoute: PrepareResponse['graphRoute'],
      ): Promise<CachedGovernanceData> => {
        const cachedDerived = this.#latestData.get('derived-reference-graph');
        if (
          this.#isCachedGovernanceDataReusable(
            'derived-reference-graph',
            cachedDerived,
            snapshotId,
            undefined,
          ) &&
          cachedDerived.desiredRevision === desiredRevision &&
          cachedDerived.producerReceiptIdentity === producerReceiptIdentity
        ) {
          return cachedDerived;
        }
        const stamps = captureStamps(baseObservedPaths);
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
        const derivedEntry = makeEntry({
          changeVersion,
          dataVersion: derived.dataVersion,
          payload: derived,
          stamps,
        });
        this.#latestData.set('derived-reference-graph', derivedEntry);
        return derivedEntry;
      };

      if (
        dataKind === 'derived-reference-graph' ||
        dataKind === 'region-file-owners'
      ) {
        const graphRoute =
          activeSnapshot.graphRoute ??
          (await runScoped(() =>
            activeSnapshot.preflight.ensureSourceGraphProjectExtensions(),
          ));
        const derivedEntry = await ensureDerivedGraph(graphRoute);
        const owners = buildRegionFileOwnersData(
          config.rootDir,
          activeSnapshot.graph,
        );
        const ownersEntry = makeEntry({
          changeVersion: derivedEntry.changeVersion,
          dataVersion: owners.dataVersion,
          payload: owners,
          stamps: derivedEntry.stamps,
        });
        this.#latestData.set('region-file-owners', ownersEntry);
        return {
          entry:
            dataKind === 'derived-reference-graph' ? derivedEntry : ownersEntry,
          ...(ownedTelemetry !== undefined && { telemetry: ownedTelemetry }),
        };
      }

      if (dataKind === 'proof-coverage') {
        const changeVersion = this.#session.changes.version;
        const built = await runScoped(() =>
          buildProofCoverageEntry({
            activeSnapshot,
            allowlistPaths: sortedAllowlistPaths ?? [],
            baseObservedPaths,
            root: this.#root,
            workspaceLookup,
          }),
        );
        const proofEntry = makeEntry({
          allowlistPaths: built.allowlistPaths,
          changeVersion,
          dataVersion: built.payload.dataVersion,
          payload: built.payload,
          stamps: built.stamps,
        });
        this.#latestData.set('proof-coverage', proofEntry);
        return {
          entry: proofEntry,
          ...(ownedTelemetry !== undefined && { telemetry: ownedTelemetry }),
        };
      }

      const graphRoute =
        activeSnapshot.graphRoute ??
        (await runScoped(() =>
          activeSnapshot.preflight.ensureSourceGraphProjectExtensions(),
        ));
      const workspacePathIndex =
        await activeSnapshot.preflight.ensureWorkspacePathIndex();

      if (dataKind === 'source-knip-plan') {
        const changeVersion = this.#session.changes.version;
        const built = await runScoped(() =>
          buildSourceKnipPlanEntry({
            activeSnapshot,
            baseObservedPaths,
            fileDigestCache: this.#fileDigestCache,
            graphRoute,
            root: this.#root,
            workspaceLookup,
            workspacePathIndex,
          }),
        );
        const knipEntry = makeEntry({
          changeVersion,
          dataVersion: built.payload.dataVersion,
          payload: built.payload,
          stamps: built.stamps,
        });
        this.#latestData.set('source-knip-plan', knipEntry);
        return {
          entry: knipEntry,
          ...(ownedTelemetry !== undefined && { telemetry: ownedTelemetry }),
        };
      }

      const derivedEntry = await ensureDerivedGraph(graphRoute);
      const changeVersion = this.#session.changes.version;
      const built = await runScoped(() =>
        buildSourceProjectsEntries({
          activeSnapshot,
          baseObservedPaths,
          derivedGraphVersion: derivedEntry.dataVersion,
          graphRoute,
          root: this.#root,
          signal,
          snapshotFacts: this.#facts,
          snapshotId: snapshotId ?? randomUUID(),
          sourceProjectFactsCache: this.#sourceProjectFactsCache,
          workspaceLookup,
          workspacePathIndex,
        }),
      );
      const manifestEntry = makeEntry({
        changeVersion,
        dataVersion: built.manifest.dataVersion,
        factsMetrics: built.factsMetrics,
        payload: built.manifest,
        stamps: built.stamps,
      });
      const factsEntry = makeEntry({
        changeVersion,
        dataVersion: built.manifest.dataVersion,
        payload: built.factsMap,
        stamps: built.stamps,
      });
      this.#latestData.set('source-projects-manifest', manifestEntry);
      this.#latestData.set('source-project-facts', factsEntry);

      // Avoid preparing a second snapshot when standalone `limina source check`
      // immediately requests `source-knip-plan` with Knip enabled.
      if (
        ownedPreflight !== undefined &&
        isSourceKnipEnabled(activeSnapshot.config) &&
        !this.#isCachedGovernanceDataReusable(
          'source-knip-plan',
          this.#latestData.get('source-knip-plan'),
          snapshotId,
          undefined,
        )
      ) {
        const knipBuilt = await runScoped(() =>
          buildSourceKnipPlanEntry({
            activeSnapshot,
            baseObservedPaths,
            fileDigestCache: this.#fileDigestCache,
            graphRoute,
            root: this.#root,
            workspaceLookup,
            workspacePathIndex,
          }),
        );
        this.#latestData.set(
          'source-knip-plan',
          makeEntry({
            changeVersion,
            dataVersion: knipBuilt.payload.dataVersion,
            payload: knipBuilt.payload,
            stamps: knipBuilt.stamps,
          }),
        );
      }

      const telemetry =
        isProfile && dataKind === 'source-projects-manifest'
          ? mergeProfileTelemetry(
              ownedTelemetry,
              sourceFactMetricsToTelemetry(built.factsMetrics),
            )
          : ownedTelemetry;
      return {
        entry:
          dataKind === 'source-projects-manifest' ? manifestEntry : factsEntry,
        ...(telemetry !== undefined && { telemetry }),
      };
    } catch (error) {
      this.#latestData.delete(dataKind);
      if (
        dataKind === 'source-projects-manifest' ||
        dataKind === 'source-project-facts'
      ) {
        this.#latestData.delete('source-projects-manifest');
        this.#latestData.delete('source-project-facts');
      }
      throw error;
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
    this.#fileDigestCache.clear();
    this.#sourceProjectFactsCache.clear();
    this.#hardBoundaryCache = undefined;
    this.#boundConfigBuffer = undefined;
    this.#clearSnapshotCaches();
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
      this.#evictCachedSnapshotsForPreflight(preflight);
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
      this.#monitor?.refreshConfigClosure();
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
    this.#fileDigestCache.clear();
    this.#sourceProjectFactsCache.clear();
    this.#hardBoundaryCache = undefined;
    this.#clearSnapshotCaches();
    if (isReset) {
      this.#session.resetForConfigChange();
      this.#configResets++;
    }
    const configBuffer = Buffer.from(request.config);
    const config = receiveConfig(configBuffer);
    this.#boundConfigHash = request.configHash;
    this.#boundConfig = config;
    this.#boundConfigBuffer = configBuffer;
    this.#monitor?.syncConfigClosure(
      config,
      getBoundConfigModuleSnapshot(config),
    );
    return { configHash: request.configHash, reset: isReset };
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
    signal: AbortSignal,
  ): Promise<RequestGovernanceTaskResponse> {
    await this.#prewarm.preempt();
    await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    const { entry: snapshot, telemetry } = await this.#ensureGovernanceData(
      request.dataKind,
      signal,
      {
        ...(request.allowlistPaths !== undefined && {
          allowlistPaths: request.allowlistPaths,
        }),
        profile: request.profile === true,
        ...(request.snapshotId !== undefined && {
          snapshotId: request.snapshotId,
        }),
      },
    );
    const canSkip =
      request.cache &&
      !this.#session.isDegraded &&
      isQualifiedConfigHash(this.#boundConfigHash) &&
      (!snapshot.usedCallerEnvironment ||
        missingCallerEnvironment.getStore() === undefined);
    if (
      request.dataKind === 'source-project-facts' &&
      request.projectTasks !== undefined
    ) {
      const factsMap = snapshot.payload as ReadonlyMap<
        string,
        SourceProjectFactsRecord
      >;
      const responses: GovernanceProjectTaskResponse[] = [];
      for (const subtask of request.projectTasks) {
        const row = factsMap.get(subtask.configPath);
        if (row === undefined) {
          throw new Error(
            `Unknown daemon source project ${subtask.configPath}.`,
          );
        }
        const subMemo = this.#taskMemo.get(subtask.taskId);
        if (
          canSkip &&
          subMemo !== undefined &&
          subtask.cache &&
          subMemo.dataKind === 'source-project-facts' &&
          subMemo.passedVersion === row.digest
        ) {
          responses.push({
            configPath: subtask.configPath,
            dataVersion: row.digest,
            kind: 'skip',
            ...(subMemo.summary !== undefined && { summary: subMemo.summary }),
          });
          continue;
        }
        if (
          subtask.clientHasVersion !== undefined &&
          subtask.clientHasVersion === row.digest
        ) {
          responses.push({
            configPath: subtask.configPath,
            dataVersion: row.digest,
            kind: 'execute',
            reuseClientData: true,
          });
          continue;
        }
        responses.push({
          configPath: subtask.configPath,
          dataVersion: row.digest,
          imports: row.imports,
          kind: 'execute',
        });
      }
      return {
        dataVersion: snapshot.dataVersion,
        kind: 'execute',
        payload: responses,
        ...(telemetry !== undefined && { telemetry }),
      };
    }
    const memo = this.#taskMemo.get(request.taskId);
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
        ...(telemetry !== undefined && { telemetry }),
      };
    }
    const isReuse =
      request.clientHasVersion !== undefined &&
      request.clientHasVersion === snapshot.dataVersion;
    return {
      dataVersion: snapshot.dataVersion,
      kind: 'execute',
      ...(isReuse ? { reuseClientData: true } : { payload: snapshot.payload }),
      ...(telemetry !== undefined && { telemetry }),
    };
  }

  reportGovernanceTask(request: ReportGovernanceTask): boolean {
    if (
      request.dataKind === 'source-project-facts' &&
      request.projectReports !== undefined
    ) {
      let hasOkReport = false;
      for (const report of request.projectReports) {
        if (report.status === 'error') {
          if (
            this.#taskMemo.get(report.taskId)?.passedVersion ===
            report.dataVersion
          ) {
            this.#taskMemo.delete(report.taskId);
          }
        } else {
          hasOkReport = true;
        }
      }
      if (!hasOkReport) return true;
      if (
        this.#session.isDegraded ||
        !isQualifiedConfigHash(this.#boundConfigHash)
      ) {
        return false;
      }
      const latest = this.#latestData.get('source-project-facts');
      if (
        latest === undefined ||
        latest.dataVersion !== request.dataVersion ||
        this.#hasDerivedHandleMismatch(latest, request.snapshotId) ||
        !this.#areChangesCoveredByStamps(latest.changeVersion, latest.stamps) ||
        !areStampsCurrent(latest.stamps)
      ) {
        if (latest !== undefined && !areStampsCurrent(latest.stamps)) {
          this.#latestData.delete('source-project-facts');
          this.#latestData.delete('source-projects-manifest');
        }
        return false;
      }
      const factsMap = latest.payload as ReadonlyMap<
        string,
        SourceProjectFactsRecord
      >;
      for (const report of request.projectReports) {
        if (
          report.status !== 'ok' ||
          factsMap.get(report.configPath)?.digest !== report.dataVersion
        ) {
          continue;
        }
        this.#taskMemo.set(report.taskId, {
          dataKind: 'source-project-facts',
          passedVersion: report.dataVersion,
          summary: report.summary,
        });
      }
      return true;
    }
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
      this.#hasDerivedHandleMismatch(latest, request.snapshotId) ||
      !this.#areChangesCoveredByStamps(latest.changeVersion, latest.stamps) ||
      !areStampsCurrent(latest.stamps)
    ) {
      if (latest !== undefined && !areStampsCurrent(latest.stamps)) {
        this.#latestData.delete(request.dataKind);
        if (
          request.dataKind === 'source-projects-manifest' ||
          request.dataKind === 'source-project-facts'
        ) {
          this.#latestData.delete('source-projects-manifest');
          this.#latestData.delete('source-project-facts');
        }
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

    const subscriptionPlan = planCapabilitySubscriptions(capabilities);
    const isCacheEligible = this.#isCachedSnapshotConfigEligible(
      config,
      request.force,
      configBuffer,
    );
    const configHash = this.#boundConfigHash;
    if (isCacheEligible && configHash !== undefined) {
      const candidate = this.#selectPreparedCacheCandidate(request.purpose);
      // Do not share a producer-build snapshot across concurrent live handles,
      // because a prepareConsumer miss mutates its preflight in place.
      const isProducerExclusive =
        candidate?.snapshot.graph.purpose !== 'producer-build' ||
        this.#preflightRefCount(candidate.snapshot.preflight) <= 1;
      if (
        candidate !== undefined &&
        isProducerExclusive &&
        (await this.#isCachedSnapshotReusable(candidate, {
          canPublish: request.canPublish,
          capabilities: subscriptionPlan.capabilities,
          configHash,
          usedCallerEnvironment: candidate.snapshot.usedCallerEnvironment,
        }))
      ) {
        signal.throwIfAborted();
        const snapshotId = this.#registerReusedSnapshot({
          cached: candidate,
          producerRequest: request,
          usedCallerEnvironment: candidate.snapshot.usedCallerEnvironment,
        });
        this.#prewarm.bind(
          request,
          config,
          configBuffer,
          capabilities,
          version,
        );
        return {
          ...candidate.responseTemplate,
          snapshotId,
          ...(request.profile && {
            telemetry: {
              decisions: [],
              metrics: [
                {
                  key: 'daemon.prepare.reused',
                  scope: ['invocation'],
                  unit: 'calls',
                  value: 1,
                },
              ],
            },
          }),
        };
      }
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
    const response = this.#registerSnapshot(computed, request);
    if (
      isCacheEligible &&
      configHash !== undefined &&
      this.#session.changes.version === computed.changeVersion
    ) {
      const liveHandle = this.#liveHandles.get(response.snapshotId);
      const storeRevision = readPhysicalRevision(computed.storePath);
      const producerBaseline = liveHandle?.producer?.baseline;
      const stamps = collectSnapshotStamps(
        computed,
        this.#root,
        producerBaseline?.inputs.keys(),
      );
      if (this.#session.changes.version === computed.changeVersion) {
        this.#setPreparedSnapshotCache({
          changeVersion: computed.changeVersion,
          configHash,
          ...(producerBaseline !== undefined && { producerBaseline }),
          publishedStoreRevision: resolveInitialPublishedStoreRevision(
            liveHandle?.stagedPublication,
            storeRevision,
          ),
          responseTemplate: toPrepareResponseTemplate(response),
          snapshot: computed,
          stamps,
          storeRevision,
        });
      }
    }
    return response;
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

    // Consume the producer exactly once. On a cache hit, release the producer
    // handle's reference without mutating the cached preflight.
    this.#liveHandles.delete(request.snapshotId);
    const { baseline, request: original } = handle.producer;
    const profile = original.profile ? currentProfile() : undefined;
    const finishPhase =
      profile === undefined ? undefined : consumerPhaseTimer(profile);
    let isProducerReferenceReleased = false;
    const releaseProducerReference = () => {
      if (isProducerReferenceReleased) return;
      isProducerReferenceReleased = true;
      this.#releasePreflight(preflight);
    };
    try {
      preflight.assertExecutionConfigurationStable();
      finishPhase?.('verify-config');
      const subscriptionPlan = planCapabilitySubscriptions(
        original.subscriptionCapabilities,
      );
      const isCacheEligible = this.#isCachedSnapshotConfigEligible(
        config,
        original.force,
      );
      const configHash = this.#boundConfigHash;
      const cachedConsumer = this.#consumerSnapshotCache;
      if (
        isCacheEligible &&
        configHash !== undefined &&
        cachedConsumer !== undefined &&
        cachedConsumer.receiptIdentity === request.receiptIdentity &&
        cachedConsumer.producerDesiredRevision ===
          graph.artifactPlan.desiredRevision &&
        (await this.#isCachedSnapshotReusable(cachedConsumer, {
          canPublish: original.canPublish,
          capabilities: subscriptionPlan.capabilities,
          configHash,
          usedCallerEnvironment:
            handle.usedCallerEnvironment ||
            cachedConsumer.usedCallerEnvironment,
        }))
      ) {
        signal.throwIfAborted();
        const hasUsedCallerEnvironment =
          handle.usedCallerEnvironment || cachedConsumer.usedCallerEnvironment;
        const snapshotId = this.#registerReusedSnapshot({
          cached: cachedConsumer,
          usedCallerEnvironment: hasUsedCallerEnvironment,
        });
        releaseProducerReference();
        profile?.metric('daemon.consumer.reused', ['invocation'], 'calls', 1);
        return {
          ...cachedConsumer.responseTemplate,
          snapshotId,
        };
      }

      const beforeVersion = this.#session.changes.version;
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
      // Detach from the prepared snapshot cache before prepareConsumerFromMirrors
      // mutates preflight in place.
      this.#evictCachedPreparedForPreflight(preflight);
      if (this.#preflightRefCount(preflight) > 1) {
        releaseProducerReference();
        return { unavailable: true };
      }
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
      releaseProducerReference();
      const nextHandle = this.#liveHandles.get(response.snapshotId);
      const hasUsedCallerEnvironment =
        handle.usedCallerEnvironment || computed.usedCallerEnvironment;
      if (nextHandle !== undefined && handle.usedCallerEnvironment) {
        nextHandle.usedCallerEnvironment = true;
      }
      if (
        isCacheEligible &&
        configHash !== undefined &&
        this.#session.changes.version === beforeVersion
      ) {
        const storeRevision = readPhysicalRevision(computed.storePath);
        const mirrorPaths = createSvelteDeclarationBindings(
          receipt,
          config.rootDir,
        ).keys();
        const extraPaths = [
          ...baseline.inputs.keys(),
          ...receipt.declarations.map((entry) => entry.outputFile),
          ...mirrorPaths,
        ];
        const stamps = collectSnapshotStamps(computed, this.#root, extraPaths);
        if (this.#session.changes.version === beforeVersion) {
          this.#setConsumerSnapshotCache({
            changeVersion: beforeVersion,
            configHash,
            producerDesiredRevision: graph.artifactPlan.desiredRevision,
            publishedStoreRevision: resolveInitialPublishedStoreRevision(
              nextHandle?.stagedPublication,
              storeRevision,
            ),
            receiptIdentity: request.receiptIdentity,
            responseTemplate: toPrepareResponseTemplate(response),
            snapshot: computed,
            stamps,
            storeRevision,
            usedCallerEnvironment: hasUsedCallerEnvironment,
          });
        }
      }
      return response;
    } catch (error) {
      releaseProducerReference();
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
      for (const entry of this.#preparedSnapshotCache.values()) {
        if (entry.snapshot !== handle.snapshot) continue;
        entry.publishedStoreRevision = publishedRevision;
        entry.storeRevision = publishedRevision;
      }
      if (this.#consumerSnapshotCache?.snapshot === handle.snapshot) {
        this.#consumerSnapshotCache.publishedStoreRevision = publishedRevision;
        this.#consumerSnapshotCache.storeRevision = publishedRevision;
      }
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
    this.#releasePreflight(handle.snapshot.preflight);
  }
}
