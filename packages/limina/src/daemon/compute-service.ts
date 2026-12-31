import { isSourceKnipEnabled, type ResolvedLiminaConfig } from '#config/runner';
import { receiveConfig } from '#config/transfer';
import { planCapabilitySubscriptions } from '#core';
import type {
  AnalyzedTsconfigGraph,
  PreparedTsconfigGraph,
} from '#core/build-graph/runner';
import {
  collectUserTsconfigGraph,
  validateUserTsconfigGraph,
} from '#core/tsconfig/actions';
import {
  isNamedWorkspacePackage,
  workspacePackageDirectories,
  type WorkspaceSelection,
} from '#core/workspace/actions';
import { analysisHash } from '#utils/analysis-hash';
import { compareCodeUnits } from '#utils/collections';
import { withCheckFileDigests } from '#utils/file-digest';
import {
  isBarePackageSpecifier,
  isPackageImportSpecifier,
} from '#utils/module-specifier';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import {
  CallerEnvironmentRequired,
  missingCallerEnvironment,
  requireCallerEnvironment,
  withCallerEnvironmentTracker,
  withRequestSignal,
} from '#utils/request-signal';
import {
  captureRawSourceConfigs,
  withRawSourceConfigCache,
} from '#utils/source-config-text';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'pathe';
import {
  classifySliceStatus,
  computeSliceKeyDiff,
  currentDaemonGovernanceCollector,
  type GovernanceDataStructureSubSlice,
} from '../application/analysis/daemon-governance-profile';
import {
  currentIncrementalTrace,
  type IncrementalTrace,
} from '../application/analysis/incremental-trace';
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
import { EpochInputReplay } from '../core/analysis-cache/epoch-inputs';
import {
  assertObservedGraphInputsStable,
  assertRemainingGraphInputsStable,
  getObservedGraphInputPaths,
  getStagedOnlyGraphInputPaths,
} from '../core/analysis-cache/execution-inputs';
import {
  ProjectBatch,
  type ProjectVersion,
  traceProjectEdges,
} from '../core/analysis-cache/project-batch';
import type { SourceQueryHistory } from '../core/analysis-cache/source-query-history';
import { hasMaterializationCompleteness } from '../core/build-graph/candidate-completeness-seal';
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
import { nativeCompilerPathPolicy } from '../core/typescript-semantic/compiler-path-key';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  bindWorkspaceSelection,
  type DirectoryReplay,
  type WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { areDescriptorStampsCurrent } from '../core/workspace/validated/source-inventory';
import { collectDependencyGraph } from '../dependency-graph/runner';
import {
  LIMINA_ARTIFACT_DIR_NAME,
  type LiminaArtifactNamespace,
  resolveArtifactNamespaceRelativePath,
} from '../domain/artifacts/namespace';
import type { ProofMembership } from '../governance/proof-membership';
import { sourceFactsVersion } from '../governance/source-package-reads';
import {
  type GovernanceInput,
  governanceKey,
  hasRuleSummary,
  haveSameVersions,
  isTargetedDependency,
  type PublishedInput,
  ruleDependencies,
  sourcePageSize,
  validateSubscription,
} from '../governance/subscriptions';
import {
  type GraphRuntimeChecks,
  requiresGraphProjectCheck,
} from '../graph-check/runtime-dependency-governance';
import { LiminaPreflightManager } from '../preflight';
import type { StagedDetachedPublication } from '../preflight/analysis-cache-store';
import { AnalysisToolDriftError } from '../preflight/analysis-cache-tools';
import { compareConfigModules } from '../preflight/config-module-comparison';
import { materializePreparedGraphArtifacts } from '../preflight/materialization';
import { projectSourceQueries } from '../preflight/source-query-history';
import type { MemoTraceEvent } from '../profiling/incremental-memo';
import { executionCompilationEvidence } from '../typecheck/admission/compilation';
import type { ExecutionReferenceClosure } from '../typecheck/admission/reference-closure';
import type { TypecheckTarget } from '../typecheck/target-types';
import {
  captureDaemonProfileTelemetry,
  captureExecutionInput,
  captureScopedExecution,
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
import {
  type DerivedGraphCachedEntry,
  DerivedGraphFastPath,
  type DerivedGraphFastPathAdvanceResult,
} from './derived-graph-fast-path';
import {
  areFileMetadataStampsEqual,
  callerIdentity,
  endpoint,
  type FileMetadataStamp,
  readFileMetadataStamp,
} from './endpoint';
import type { IncompatibleTrigger } from './exit';
import type {
  FactBinding,
  FactManifest,
  FactMetrics,
  FactRequest,
} from './fact-manifest';
import {
  addObservedParentDirectories,
  areExecutionStampsCurrent,
  areStampsCurrent,
  buildProofCoverageEntry,
  buildSourceDirectory,
  buildSourceKnipPlanEntry,
  type CachedSourceProjectFacts,
  captureStamps,
  collectSourceRows,
  isIgnoredGovernanceInput,
  isTransientLiminaPath,
  relocateSourceFacts,
  type SourceDirectory,
  type SourceKnipRegistry,
  type SourcePreparation,
  statStamp,
  validateWithStamps,
} from './governance-data';
import {
  hasOnlyImplementationEdits,
  prepareGraphRuntimeChecks,
  type RuntimeCheckProofs,
} from './graph-runtime-checks';
import {
  changedKnipDependency,
  type KnipGovernanceReport,
  KnipGovernanceTracker,
} from './knip-governance-state';
import {
  type BatchActivateOutcome,
  type BatchAttempt,
  BatchScheduler,
  type PrewarmBinding,
} from './prewarm';

import type { SourceFinding } from '../source-check/findings';
import { selectRequiredKnipTargets } from '../source-check/knip/analysis-plan';
import { loadRootKnipConfig } from '../source-check/knip/root-config';
import { collectSourceKnipWorkspaceConfigs } from '../source-check/knip/workspace-config';
import type {
  BindWorkspaceRequest,
  BindWorkspaceResponse,
  DaemonBindAnalysisSummary,
  DerivedReferenceGraphData,
  DerivedReferenceGraphEdge,
  DerivedReferenceGraphPackage,
  DerivedReferenceGraphRouteDiagnostic,
  GovernanceRead,
  GovernanceTaskSummary,
  GovernanceVersion,
  MaterializeArtifactsRequest,
  MaterializeArtifactsResponse,
  PrepareRequest,
  ReadGovernanceDataRequest,
  ReadGovernanceDataResponse,
  RegionFileOwnersData,
  ReportGovernanceTask,
  ReportKnipPackagesRequest,
  RequestGovernanceTask,
  RequestGovernanceTaskResponse,
  SourceImportPolicyData,
  SourceKnipPackageFilesBatchData,
  SourceKnipPackageFilesData,
  SourceKnipPackagesData,
} from './protocol';
import {
  publicationChunk,
  publicationForTransfer,
  type PublicationRead,
} from './publication-blocks';
import type { DaemonRuntimeMonitor } from './runtime-monitor';
import {
  type ExecutionInputValidationGuard,
  generatedExecutionObservations,
  SelectedExecutionInputs,
} from './selected-execution-inputs';
import type { WorkspaceSession } from './session';
import { type LiveFactSet, SnapshotFacts } from './snapshot-facts';
import { SourceCheckpoint } from './source-checkpoint';

export interface ComputedSnapshot {
  // Set only after this snapshot's single complete plan was installed.
  materialized?: true;
  readonly capabilities: readonly GovernanceCapabilityId[];
  readonly changeVersion: number;
  readonly config: ResolvedLiminaConfig;
  readonly entryRoutes?: PrepareResponse['entryRoutes'];
  readonly expectedSourceFiles?: readonly string[];
  readonly generation: number;
  readonly graph: AnalyzedTsconfigGraph;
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

type BuildSnapshot = ComputedSnapshot & {
  readonly graph: PreparedTsconfigGraph;
};

function hasOnlyTypeScriptSources(graph: PreparedTsconfigGraph): boolean {
  return graph.governedSources
    .values()
    .every((units) =>
      units
        .values()
        .every(
          (unit) =>
            unit.semanticAuthority.family === 'typescript' &&
            unit.frameworkCapabilities.length === 0,
        ),
    );
}

function assertBuildSnapshot(
  snapshot: ComputedSnapshot,
): asserts snapshot is BuildSnapshot {
  if (snapshot.graph.purpose === 'source')
    throw new Error(
      'A source-only view cannot authorize a build or a Graph check.',
    );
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
  readonly snapshot: BuildSnapshot;
  usedCallerEnvironment: boolean;
  readonly producer?: {
    readonly baseline: ProducerBuildInputs;
    readonly request: PrepareRequest;
  };
  stagedPublication?: StagedDetachedPublication;
}

type CachedPrepareResponseTemplate = Omit<
  PrepareResponse,
  'cachePublication' | 'computeSummary' | 'snapshotId' | 'telemetry'
>;

interface CachedAnalysisSnapshot {
  runtimeChecks?: RuntimeCheckProofs;
  sourceCheckpoint?: SourceCheckpoint;
  readonly batch?: true;
  readonly changeVersion: number;
  readonly configHash: string;
  readonly producerBaseline?: ProducerBuildInputs;
  publishedStoreRevision: string | undefined;
  readonly snapshot: ComputedSnapshot;
  readonly stamps: Map<string, string>;
  storeRevision: string | undefined;
}

interface CachedPreparedSnapshot extends CachedAnalysisSnapshot {
  stagedWrites?: ReadonlySet<string>;
  readonly responseTemplate: CachedPrepareResponseTemplate;
  readonly snapshot: BuildSnapshot;
}

function isPreparedSnapshot(
  entry: CachedAnalysisSnapshot | undefined,
): entry is CachedPreparedSnapshot {
  return (
    entry !== undefined &&
    'responseTemplate' in entry &&
    entry.snapshot.graph.purpose !== 'source'
  );
}

class IneligibleProducerHandoff extends Error {}

interface CachedConsumerSnapshot extends CachedPreparedSnapshot {
  readonly producerDesiredRevision: string;
  readonly receiptIdentity: string;
  readonly usedCallerEnvironment: boolean;
}

type ResidentOwner = Parameters<WorkspaceSession['cache']['run']>[1];

function governancePrepareOwner(
  capability: GovernanceCapabilityId,
): ResidentOwner {
  switch (capability) {
    case 'proof:check': {
      return 'proof:prepare';
    }
    case 'source:check': {
      return 'source:prepare';
    }
    default: {
      return 'graph:prepare';
    }
  }
}

function buildPrepareResponseTemplate(
  computed: BuildSnapshot,
): CachedPrepareResponseTemplate {
  return {
    ...(computed.entryRoutes !== undefined && {
      entryRoutes: computed.entryRoutes,
    }),
    ...(computed.expectedSourceFiles !== undefined && {
      expectedSourceFiles: computed.expectedSourceFiles,
    }),
    frameworkInferenceAmbiguities:
      computed.preflight.getFrameworkInferenceAmbiguities(),
    generation: computed.generation,
    graph: serializePreparedGraph(computed.graph, {
      omitArtifactContent: true,
      omitKnip: !computed.capabilities.includes('source:check'),
    }),
    ...(computed.graphRoute !== undefined && {
      graphRoute: sanitizeGraphRoute(computed.graphRoute),
    }),
    ...(computed.graphRoutes !== undefined && {
      graphRoutes: computed.graphRoutes,
    }),
    hasSvelteCheckProjects: computed.hasSvelteCheckProjects,
    packageOwners: computed.packageOwners,
    workspaceContext: computed.workspaceContext,
    workspaceDependencyDeclarations: computed.workspaceDependencyDeclarations,
    workspacePackages: computed.workspacePackages,
  };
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
    if (plan.scope === undefined)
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
    readonly scope?: ComputedSnapshot['graph']['artifactPlan']['scope'];
    readonly baseRevision: string;
    readonly namespace: LiminaArtifactNamespace;
  }[] = [
    {
      scope: snapshot.graph.artifactPlan.scope,
      baseRevision: snapshot.materialized
        ? snapshot.graph.artifactPlan.desiredRevision
        : snapshot.graph.artifactPlan.baseRevision,
      namespace: snapshot.preflight.artifactNamespace,
    },
    ...(snapshot.graph.auxiliaryArtifacts ?? []).map((auxiliary) => ({
      baseRevision: auxiliary.plan.baseRevision,
      namespace: auxiliary.namespace,
    })),
  ];
  for (const check of checks) {
    try {
      const marker = await readMaterializationMarker(
        check.namespace,
        check.scope,
      );
      if (marker !== null) return false;
      const current = await readMaterializationStateSnapshot(
        check.namespace,
        check.scope,
      );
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
  previous?: ReadonlyMap<string, string>,
  directoryStamps?: Map<string, string>,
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
  // Restored output contexts can carry physical reads that the graph-level
  // collector never saw. A build must not reuse those receipts after a write.
  if (
    graph.purpose !== 'source' &&
    snapshot.capabilities.includes('checker:build')
  ) {
    for (const inputs of generatedExecutionObservations(
      graph,
      graph.generatedFiles.keys(),
    )) {
      for (const file of inputs.paths) addFile(file);
    }
  }
  if (snapshot.expectedSourceFiles !== undefined) {
    for (const file of snapshot.expectedSourceFiles) addFile(file);
  }
  if (extraPaths !== undefined) {
    for (const file of extraPaths) addFile(file);
  }
  return captureStamps(
    addObservedParentDirectories(files, root, true),
    previous,
    undefined,
    directoryStamps,
  );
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

type GovernanceProjection =
  | 'derived-reference-graph'
  | 'proof-coverage'
  | 'region-file-owners'
  | 'source-projects-manifest'
  | 'source-knip-plan';

interface RuleRead extends GovernanceRead {
  readonly signal: AbortSignal;
  readonly projection: GovernanceProjection;
  readonly entry: CachedGovernanceData;
  readonly preparation?: SourcePreparation;
  validatedAt?: number;
}

interface IssuedRule {
  readonly read: RuleRead;
  readonly request: RequestGovernanceTask;
  readonly versions: readonly GovernanceVersion[];
}

type MemoReport = Extract<MemoTraceEvent, { kind: 'memo-report' }>;
type MemoPublication = Extract<MemoTraceEvent, { kind: 'memo-publication' }>;
type PendingMemoTrace = Pick<
  MemoPublication,
  'request' | 'rule' | 'target' | 'versions'
>;

interface ValidatedDiscovery {
  readonly binding: Buffer;
  readonly version: number;
  readonly replay: DirectoryReplay;
  readonly configs: ReturnType<typeof captureRawSourceConfigs>;
}

interface ActiveCommand {
  firstGraphBatch?: symbol;
  discovery?: ValidatedDiscovery;
  profile?: boolean;
  batchTelemetry?: DaemonProfileTelemetry;
  failure?: { workspace: boolean; error: unknown };
  startVersion: number;
  readonly notify: (files: readonly string[]) => void;
  readonly pending: Map<string, GovernanceTaskMemoEntry | null>;
  pendingTrace?: Map<string, PendingMemoTrace>;
  readonly issued: Map<string, IssuedRule | null>;
  knipRead?: {
    readonly cacheableTargetDirectories: ReadonlySet<string>;
    readonly checkId: string;
    readonly dependencyStamps: ReadonlyMap<string, string>;
    readonly retiredProbes: readonly string[];
    readonly graphVersion: number;
    readonly read: RuleRead;
    readonly targetDirectories: ReadonlySet<string>;
  };
  pendingKnipReport?: KnipGovernanceReport;
  phase: 'waiting' | 'running' | 'aborted' | 'finishing';
}

function memoIdentity(
  trace: IncrementalTrace,
  request: RequestGovernanceTask | ReportGovernanceTask,
): Omit<PendingMemoTrace, 'versions'> | undefined {
  // The wire may contain a malformed request. Only expose rule IDs and the
  // correlation UUID generated by requestGovernanceRule, never an IPC ID.
  const { requestId, subtaskId, target } = request;
  if (
    typeof requestId !== 'string' ||
    typeof subtaskId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      requestId,
    ) ||
    !Object.hasOwn(ruleDependencies, subtaskId)
  )
    return undefined;
  return {
    request: requestId,
    rule: subtaskId,
    ...(typeof target === 'string' && { target: trace.path(target) }),
  };
}

function memoVersions(
  trace: IncrementalTrace,
  versions: readonly GovernanceVersion[],
): GovernanceVersion[] {
  return versions.map(({ kind, target, commitId }) => ({
    kind,
    ...(target !== undefined && { target: trace.path(target) }),
    commitId,
  }));
}

function traceMemoRejection(
  report: ReportGovernanceTask,
  reason: Exclude<MemoReport['reason'], 'accepted'>,
  request?: RequestGovernanceTask,
): void {
  const trace = currentIncrementalTrace();
  const identity = trace && report && memoIdentity(trace, request ?? report);
  if (trace && identity)
    trace.emit({
      kind: 'memo-report',
      ...identity,
      status:
        report.status === 'ok' || report.status === 'error'
          ? report.status
          : 'invalid',
      accepted: false,
      reason,
      pending: 'unchanged',
    });
}

function traceAcceptedReport(
  command: ActiveCommand,
  report: ReportGovernanceTask,
  key: string,
  versions: readonly GovernanceVersion[],
  pending: MemoReport['pending'],
): void {
  const trace = currentIncrementalTrace();
  if (!trace) return;
  const identity = memoIdentity(trace, report);
  if (!identity) return;
  trace.emit({
    kind: 'memo-report',
    ...identity,
    status: report.status,
    accepted: true,
    reason: 'accepted',
    pending,
  });
  if (pending === 'unchanged') return;
  command.pendingTrace ??= new Map();
  const receipts = command.pendingTrace;
  const previous = receipts.get(key);
  if (previous)
    trace.emit({
      kind: 'memo-publication',
      ...previous,
      action: 'discard',
      reason: report.status === 'error' ? 'error' : 'superseded',
    });
  if (pending === 'remove') receipts.delete(key);
  else
    receipts.set(key, { ...identity, versions: memoVersions(trace, versions) });
}

function discardMemoTrace(
  command: ActiveCommand,
  reason: Exclude<MemoPublication['reason'], 'published'>,
): void {
  if (!command.pendingTrace) return;
  const trace = currentIncrementalTrace();
  for (const receipt of command.pendingTrace.values())
    trace?.emit({
      kind: 'memo-publication',
      ...receipt,
      action: 'discard',
      reason,
    });
  command.pendingTrace = undefined;
}

function takeFirstGraphBatch(
  command: ActiveCommand | undefined,
): symbol | undefined {
  if (!command?.firstGraphBatch) return undefined;
  const token = command.firstGraphBatch;
  delete command.firstGraphBatch;
  return token;
}

interface GovernanceTaskMemoEntry {
  readonly policyDigest?: string;
  readonly versions: readonly GovernanceVersion[];
  readonly summary: GovernanceTaskSummary;
}

type ProofBaseline = Pick<
  CachedGovernanceData,
  'changeVersion' | 'proofMembership' | 'proofDirectories'
>;

interface CachedGovernanceData {
  readonly stagedWrites?: ReadonlySet<string>;
  readonly watchGeneration?: symbol;
  readonly sourceCheckpoint?: SourceCheckpoint;
  readonly proofMembership?: ProofMembership;
  readonly proofDirectories?: DirectoryReplay['previous'];
  readonly commitId?: number;
  readonly inputs?: Map<string, PublishedInput>;
  readonly changeVersion: number;
  readonly dataVersion?: string;
  readonly desiredRevision?: string;
  readonly payload: unknown;
  readonly producerReceiptIdentity?: string;
  readonly stamps: Map<string, string>;
  readonly usedCallerEnvironment?: boolean;
}

interface EnsureGovernanceDataResult {
  readonly preparation?: SourcePreparation;
  readonly entry: CachedGovernanceData;
  readonly telemetry?: DaemonProfileTelemetry;
}

function requiredCapabilityForDataKind(
  dataKind: GovernanceProjection,
): GovernanceCapabilityId {
  switch (dataKind) {
    case 'proof-coverage': {
      return 'proof:check';
    }
    case 'source-knip-plan':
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

function reuseTelemetry(): DaemonProfileTelemetry {
  return {
    decisions: [],
    metrics: [
      {
        key: 'daemon.prepare.reused',
        scope: ['invocation'],
        unit: 'calls',
        value: 1,
      },
    ],
  };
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
  readonly watchGeneration: symbol;
  readonly changeVersion: number;
  readonly configHash: string;
  readonly configPath: string;
  readonly issues?: readonly LiminaCheckIssue[];
  readonly stamps: Map<string, string>;
}

function isQualifiedConfigHash(hash: string | undefined): hash is string {
  return hash !== undefined && !hash.startsWith('unqualified:');
}

function hasSameConfigInputs(
  previous: ResolvedLiminaConfig,
  current: ResolvedLiminaConfig,
): boolean {
  const before = getBoundConfigModuleSnapshot(previous);
  const after = getBoundConfigModuleSnapshot(current);
  return (
    before !== undefined &&
    after !== undefined &&
    isDeepStrictEqual(previous, current) &&
    effectiveConfigVersion(previous) === effectiveConfigVersion(current) &&
    compareConfigModules(before, after, current.configPath).kind === 'match' &&
    after.files.every(
      (file, index) => file.sourceKind === before.files[index].sourceKind,
    )
  );
}

function collectDerivedObservedPaths(
  snapshot: ComputedSnapshot,
  index: WorkspaceRegionPathIndex,
  root: string,
  graphOnly?: Set<string>,
  stagedWrites?: Set<string>,
): Set<string> {
  const { config, graph, workspaceContext, workspacePackages } = snapshot;
  const files = new Set<string>();
  const addFile = (rawPath: string, probes?: Set<string>) => {
    const normalized = normalizeAbsolutePath(rawPath);
    if (isIgnoredGovernanceInput(normalized, index)) return;
    if (probes && !files.has(normalized)) probes.add(normalized);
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
  // Only the exact overlay used by this plan may follow our own write.
  // Explicit inputs (including source config closures) keep their old stamps.
  if (stagedWrites && graph.purpose === 'complete') {
    const staged = getStagedOnlyGraphInputPaths(graph);
    if (staged?.size) {
      for (const change of graph.artifactPlan.changes) {
        if (change.status !== 'create' && change.status !== 'update') continue;
        const file = normalizeAbsolutePath(change.artifact.path);
        if (
          change.artifact.kind === 'generated-config' &&
          staged.has(file) &&
          !files.has(file)
        )
          stagedWrites.add(file);
      }
    }
  }
  const graphInputPaths = getObservedGraphInputPaths(graph);
  if (graphInputPaths !== undefined) {
    for (const file of graphInputPaths) addFile(file, graphOnly);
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

function projectRouteDiagnostics(
  graphRoute: PrepareResponse['graphRoute'],
): DerivedReferenceGraphRouteDiagnostic[] {
  return (graphRoute?.diagnostics ?? [])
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
}

function buildDerivedReferenceGraphData(options: {
  readonly config: ResolvedLiminaConfig;
  readonly facts: LiminaPreflightManager['providers']['facts'];
  readonly graph: PreparedTsconfigGraph;
  readonly graphRoute: PrepareResponse['graphRoute'];
  readonly runtimeChecks?: GraphRuntimeChecks;
  readonly workspaceLookup: WorkspaceLookupIndex;
}): DerivedReferenceGraphData {
  const { config, graph, graphRoute, workspaceLookup } = options;
  const rootDirectory = config.rootDir;
  const dtsToSource = new Map<string, string>();
  const dtsSourceNodes = new Map<string, string>();
  const nodeCheckers = new Map<string, string>();
  let requiresProjectCheck = false;
  for (const [checkerName, units] of graph.governedSources) {
    for (const unit of units.values()) {
      requiresProjectCheck ||= requiresGraphProjectCheck(
        unit,
        graph.dependencyAnalysis,
        options.facts,
        workspaceLookup,
        options.runtimeChecks,
      );
      const sourcePath = normalizeAbsolutePath(unit.configPath);
      nodeCheckers.set(sourcePath, checkerName);
      if (!('dtsConfigPath' in unit.buildProjection)) continue;
      const dtsPath = normalizeAbsolutePath(unit.buildProjection.dtsConfigPath);
      dtsSourceNodes.set(sourcePath, dtsPath);
      dtsToSource.set(dtsPath, sourcePath);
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
  for (const sourcePath of dtsSourceNodes.keys()) {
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
  const declarationProjects: Record<string, string> = {};
  const nodePackageMap = new Map<string, string>();
  const packageMap = new Map<string, DerivedReferenceGraphPackage>();
  for (const edge of edges) {
    const from = dtsSourceNodes.get(edge.from);
    const to = dtsSourceNodes.get(edge.to);
    if (from) declarationProjects[edge.from] = from;
    if (to) declarationProjects[edge.to] = to;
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
        isPrivate: sourcePackage.manifest.private === true,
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
      isPrivate: targetPackage.manifest.private === true,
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
  const routeDiagnostics = projectRouteDiagnostics(graphRoute);
  const dataVersion = analysisHash([
    'derived-reference-graph-v4',
    requiresProjectCheck,
    declarationProjects,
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
    ...(edges.length > 0 && { declarationProjects }),
    edges,
    nodeCheckers: checkersRecord,
    ...(nodePackageMap.size > 0 && { nodePackages }),
    nodes,
    ...(packageMap.size > 0 && { packages }),
    requiresProjectCheck,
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

function canonicalWorkspaceRoot(workspace: string): string {
  try {
    return normalizeAbsolutePath(realpathSync(workspace));
  } catch {
    return normalizeAbsolutePath(workspace);
  }
}

export class DaemonComputeService {
  readonly #facts: SnapshotFacts;
  readonly #root: string;
  readonly #canonicalRoot: string;
  readonly #session: WorkspaceSession;
  readonly #liveHandles = new Map<string, LiveSnapshotHandle>();
  readonly #preflightRefs = new WeakMap<LiminaPreflightManager, number>();
  readonly #preflightControllers = new WeakMap<
    LiminaPreflightManager,
    AbortController
  >();
  // One bounded slot for target-specific graph evidence. Never serve a
  // target projection as a complete workspace graph or a prewarm batch.
  readonly #preparedSnapshotCache = new Map<
    AnalyzedTsconfigGraph['purpose'] | 'output-build',
    CachedAnalysisSnapshot
  >();
  #consumerSnapshotCache: CachedConsumerSnapshot | undefined;
  readonly #derivedGraphFastPath = new DerivedGraphFastPath();
  readonly #monitor: DaemonRuntimeMonitor | undefined;
  readonly #prewarm: BatchScheduler;
  #projects?: ProjectVersion;
  #missedChange?: string;
  #workspaceAdmitted = false;
  #draftBoundary?: {
    selection?: WorkspaceSelection;
    regions?: WorkspaceRegionPathIndex;
    validation?: CachedHardBoundary;
  };
  #activeClients = 0;
  readonly #taskMemo = new Map<string, GovernanceTaskMemoEntry>();
  readonly #knipGovernance = new KnipGovernanceTracker();
  #command: ActiveCommand | undefined;
  #regions: WorkspaceRegionPathIndex | undefined;
  // The candidate set is invalidation evidence only. A failed batch can
  // advance that evidence, but cannot authorize reuse of a new selection.
  #members?: {
    directories: ReadonlySet<string>;
    version: number;
    admitted?: WorkspaceSelection;
  };
  #directoryListings?: DirectoryReplay['previous'];
  readonly #lastExport = new Map<string, FileMetadataStamp>();
  #lastCommitId = 0;
  readonly #reads = new Map<GovernanceProjection, RuleRead>();
  readonly #latestData = new Map<GovernanceProjection, CachedGovernanceData>();
  #sourceQueries?: SourceQueryHistory;
  #runtimeQueries?: SourceQueryHistory;
  #proofBaseline?: ProofBaseline;
  readonly #sourceProjectFactsCache = new Map<
    string,
    CachedSourceProjectFacts & {
      readonly commitId: number;
      readonly workspaceVersion: string;
      readonly packageVersion: string;
    }
  >();
  #hardBoundaryCache: CachedHardBoundary | undefined;
  readonly #directoryStamps = new Map<string, string>();
  #directoryStampsVersion: number | undefined;
  #boundConfigHash: string | undefined;
  #boundConfig: ResolvedLiminaConfig | undefined;
  #boundConfigBuffer: Buffer | undefined;
  #configResets = 0;
  #lastCommandBatchVersion = 0;

  constructor(options: {
    root: string;
    session: WorkspaceSession;
    monitor?: DaemonRuntimeMonitor;
    onIncompatible?: (trigger: IncompatibleTrigger) => void;
  }) {
    this.#root = options.root;
    this.#canonicalRoot = canonicalWorkspaceRoot(options.root);
    this.#session = options.session;
    this.#monitor = options.monitor;
    this.#facts = new SnapshotFacts(options.session);
    this.#prewarm = new BatchScheduler({
      root: options.root,
      session: options.session,
      ...(options.monitor !== undefined && {
        checkRuntime: () => options.monitor!.checkIdle(),
      }),
      ...(options.onIncompatible !== undefined && {
        onIncompatible: options.onIncompatible,
      }),
      run: (binding, signal, attempt) =>
        this.#runBatch(binding, signal, attempt),
    });
  }

  #sharedDirectoryStamps(): Map<string, string> {
    if (this.#session.isDegraded) {
      this.#directoryStamps.clear();
      this.#directoryStampsVersion = undefined;
      return new Map<string, string>();
    }
    const version = this.#session.changes.version;
    if (
      this.#directoryStampsVersion !== version ||
      this.#directoryStamps.size > 32_768
    ) {
      this.#directoryStamps.clear();
      this.#directoryStampsVersion = version;
    }
    return this.#directoryStamps;
  }

  #scheduleDerivedGraphTextWarm(): void {
    if (
      this.#activeClients === 0 &&
      this.#prewarm.status().enabled &&
      !this.#session.isDegraded
    ) {
      this.#derivedGraphFastPath.startIdleWarm();
    }
  }

  #recordPublishedProjection(
    projection: GovernanceProjection,
    previous: ReadonlyMap<string, PublishedInput> | undefined,
    inputs: ReadonlyMap<string, PublishedInput>,
    profileInfo?: {
      readonly durationUs: number;
      readonly directoryVersionAdvanced?: boolean;
      readonly retiredMemos?: number;
    },
  ): void {
    const collector = currentDaemonGovernanceCollector();
    if (collector === undefined) return;
    const durationUs = Math.max(0, Math.round(profileInfo?.durationUs ?? 0));
    if (inputs.size === 0 && (previous?.size ?? 0) === 0) {
      collector.recordDataStructure({
        kind: projection,
        status: 'rebuilt',
        execution: 'computed',
        durationUs,
      });
      return;
    }
    const shouldExcludeLazyFacts =
      projection === 'source-projects-manifest' &&
      !inputs.values().some((value) => value.kind === 'source-project-facts');
    const previousEntries = previous ?? [];
    const previousCommits = new Map<string, number>();
    for (const [key, value] of previousEntries) {
      if (shouldExcludeLazyFacts && value.kind === 'source-project-facts')
        continue;
      previousCommits.set(key, value.commitId);
    }
    const nextCommits = new Map<string, number>();
    const kinds = new Set<string>();
    for (const [key, value] of inputs) {
      nextCommits.set(key, value.commitId);
      kinds.add(value.kind);
    }
    const previousValues = previous?.values() ?? [];
    for (const value of previousValues) {
      if (shouldExcludeLazyFacts && value.kind === 'source-project-facts')
        continue;
      kinds.add(value.kind);
    }
    const sliceDiff = computeSliceKeyDiff(previousCommits, nextCommits);
    const subSlices: GovernanceDataStructureSubSlice[] = [];
    if (kinds.size > 1) {
      const sortedKinds = kinds.values().toArray().sort(compareCodeUnits);
      for (const kind of sortedKinds) {
        const previousKind = new Map<string, number>();
        for (const [key, value] of previousEntries) {
          if (value.kind === kind) previousKind.set(key, value.commitId);
        }
        const nextKind = new Map<string, number>();
        for (const [key, value] of inputs) {
          if (value.kind === kind) nextKind.set(key, value.commitId);
        }
        subSlices.push({
          kind,
          diff: computeSliceKeyDiff(previousKind, nextKind),
        });
      }
    }
    collector.recordDataStructure({
      kind: projection,
      status: classifySliceStatus(sliceDiff, previous !== undefined),
      execution: 'computed',
      durationUs,
      sliceDiff,
      ...(subSlices.length > 0 && { subSlices }),
      ...(profileInfo?.directoryVersionAdvanced && {
        directoryVersionAdvanced: true,
      }),
      ...(profileInfo?.retiredMemos !== undefined &&
        profileInfo.retiredMemos > 0 && {
          retiredMemos: profileInfo.retiredMemos,
        }),
    });
  }

  #publishInputs(
    projection: GovernanceProjection,
    entry: CachedGovernanceData,
    slices: readonly GovernanceInput[],
    profileInfo?: {
      readonly durationUs: number;
      readonly directoryVersionAdvanced?: boolean;
      readonly retiredMemos?: number;
      readonly deferProfileRecord?: boolean;
    },
  ): CachedGovernanceData {
    const previous = this.#latestData.get(projection)?.inputs;
    const inputs = new Map<string, PublishedInput>();
    for (const slice of slices) {
      const key = governanceKey(slice.kind, slice.target);
      const earlier = previous?.get(key);
      const commitId =
        slice.dataVersion !== undefined &&
        earlier?.dataVersion === slice.dataVersion
          ? earlier.commitId
          : ++this.#lastCommitId;
      // A plan without durable content evidence gets a new identity on
      // rebuild. Re-reading the existing plan keeps its original identity.
      inputs.set(key, {
        ...slice,
        commitId,
        dataVersion: slice.dataVersion ?? String(commitId),
      });
    }
    const published = {
      ...entry,
      watchGeneration: this.#session.watchGeneration,
      inputs,
      commitId: inputs.get('derived-reference-graph')?.commitId,
    };
    this.#latestData.set(projection, published);
    if (!profileInfo?.deferProfileRecord) {
      this.#recordPublishedProjection(
        projection,
        previous,
        inputs,
        profileInfo,
      );
    }
    const trace = currentIncrementalTrace();
    if (trace) {
      for (const [key, { kind, target, commitId }] of inputs) {
        const previousCommitId = previous?.get(key)?.commitId;
        trace.emit({
          kind: 'governance-input',
          input: kind,
          ...(target !== undefined && { target: trace.path(target) }),
          source: 'projection',
          commitId,
          previousCommitId,
          retained: commitId === previousCommitId,
          changeVersion: entry.changeVersion,
          generation: this.#session.cache.generation,
        });
      }
    }
    return published;
  }

  #publishDerivedGraph(
    entry: CachedGovernanceData,
    durationUs = 0,
  ): CachedGovernanceData {
    return this.#publishInputs(
      'derived-reference-graph',
      entry,
      [
        {
          kind: 'derived-reference-graph',
          dataVersion: entry.dataVersion,
          payload: entry.payload,
        },
      ],
      { durationUs },
    );
  }

  #publishOwners(
    entry: CachedGovernanceData,
    durationUs = 0,
  ): CachedGovernanceData {
    const previousVersion =
      this.#latestData.get('region-file-owners')?.dataVersion;
    const published = {
      ...entry,
      watchGeneration: this.#session.watchGeneration,
    };
    this.#latestData.set('region-file-owners', published);
    const collector = currentDaemonGovernanceCollector();
    if (collector !== undefined) {
      const hasBaseline = previousVersion !== undefined;
      const modified =
        hasBaseline && previousVersion !== entry.dataVersion ? 1 : 0;
      const added = hasBaseline ? 0 : 1;
      const retained = hasBaseline && modified === 0 ? 1 : 0;
      const sliceDiff = { added, removed: 0, modified, retained, total: 1 };
      collector.recordDataStructure({
        kind: 'region-file-owners',
        status: classifySliceStatus(sliceDiff, hasBaseline),
        execution: 'computed',
        durationUs: Math.max(0, Math.round(durationUs)),
        sliceDiff,
      });
    }
    return published;
  }

  #captureDerivedGraphFastPath(
    snapshot: ComputedSnapshot,
    configHash: string | undefined,
    derivedEntry: CachedGovernanceData,
    ownersEntry: CachedGovernanceData,
    seedFiles?: readonly string[],
  ): void {
    if (
      snapshot.config.cache === false ||
      !isQualifiedConfigHash(configHash) ||
      this.#session.isDegraded
    ) {
      return;
    }
    assertBuildSnapshot(snapshot);
    this.#derivedGraphFastPath.capture({
      configHash,
      configPath: snapshot.config.configPath,
      derivedEntry:
        derivedEntry as DerivedGraphCachedEntry<DerivedReferenceGraphData>,
      descriptorCandidates: snapshot.workspaceContext.descriptorCandidates,
      graph: snapshot.graph,
      ownersEntry: ownersEntry as DerivedGraphCachedEntry<RegionFileOwnersData>,
      ...(seedFiles !== undefined && { seedFiles }),
      sourceConfigPaths: snapshot.workspaceContext.sourceConfigPaths,
      workspacePackageDirectories: snapshot.workspacePackages.map(
        (workspacePackage) => workspacePackage.directory,
      ),
    });
    this.#scheduleDerivedGraphTextWarm();
  }

  #tryFastPathDerivedGraph(
    signal: AbortSignal,
    expectedConfigBuffer?: Buffer,
  ): DerivedGraphFastPathAdvanceResult {
    const config = this.#boundConfig;
    const configHash = this.#boundConfigHash;
    if (
      config === undefined ||
      signal.aborted ||
      config.cache === false ||
      this.#session.isDegraded ||
      this.#liveHandles.size > 0 ||
      !isQualifiedConfigHash(configHash) ||
      (expectedConfigBuffer !== undefined &&
        !this.#boundConfigBuffer?.equals(expectedConfigBuffer))
    ) {
      return { kind: 'miss', seedFiles: [] };
    }
    if (
      this.#derivedGraphFastPath.hasUsedCallerEnvironment() &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      requireCallerEnvironment();
    }
    const fastPathCollector = currentDaemonGovernanceCollector();
    const fastPathStartUs = fastPathCollector?.now();
    const result = this.#derivedGraphFastPath.tryAdvance({
      changes: this.#session.changes,
      configHash,
      isCallerEnvironmentMissing:
        missingCallerEnvironment.getStore() !== undefined,
      isDegraded: this.#session.isDegraded,
      signal,
    });
    if (result.kind === 'hit') {
      const fastPathUs =
        fastPathStartUs === undefined
          ? 0
          : Math.max(0, fastPathCollector!.now() - fastPathStartUs);
      this.#publishDerivedGraph(result.derivedEntry, fastPathUs);
      this.#publishOwners(result.ownersEntry, 0);
    }
    return result;
  }

  #priorRuntimeChecks(
    entry: CachedAnalysisSnapshot,
    changes: BatchAttempt['changes'],
  ): RuntimeCheckProofs | undefined {
    if (
      this.#session.isDegraded ||
      entry.snapshot.graph.purpose === 'producer-build'
    )
      return undefined;
    const through = this.#prewarm.status().consumedThrough;
    for (const prior of this.#preparedSnapshotCache.values()) {
      if (
        !prior.batch ||
        !prior.runtimeChecks ||
        prior.changeVersion !== through ||
        prior.configHash !== entry.configHash ||
        prior.storeRevision !== entry.storeRevision
      )
        continue;
      // An expansion with no further edits can follow a Source batch.
      // Only the last committed batch can hold a proof. Each intervening
      // implementation edit has already retired the affected projects.
      if (
        (prior.snapshot.graph.purpose === 'source' &&
          entry.snapshot.graph.purpose === 'complete' &&
          entry.changeVersion === through &&
          !changes.overflow &&
          changes.contentOnly &&
          !changes.directories?.length &&
          changes.files.length === 0) ||
        hasOnlyImplementationEdits(changes)
      )
        return prior.runtimeChecks;
    }
    return undefined;
  }

  async #prepareBatchPublication(
    snapshot: ComputedSnapshot,
    configBuffer: Buffer,
    signal: AbortSignal,
    batch: ProjectBatch,
    changes: BatchAttempt['changes'],
  ): Promise<{ stamps?: Map<string, string>; publish?(): void }> {
    const configHash = this.#boundConfigHash;
    if (
      !isQualifiedConfigHash(configHash) ||
      snapshot.config.cache === false ||
      !this.#boundConfigBuffer?.equals(configBuffer)
    )
      return {};
    const producerBaseline =
      snapshot.graph.purpose === 'producer-build'
        ? captureProducerBuildInputs(
            snapshot.graph,
            snapshot.preflight.providers.projectDependencies.analysisCache
              ?.inputs,
          )
        : undefined;
    const previous = this.#preparedSnapshotCache.get(snapshot.graph.purpose);
    const sharedDirectoryStamps = this.#sharedDirectoryStamps();
    const baseline: CachedAnalysisSnapshot = {
      batch: true,
      changeVersion: snapshot.changeVersion,
      configHash,
      producerBaseline,
      publishedStoreRevision: undefined,
      snapshot,
      stamps: collectSnapshotStamps(
        snapshot,
        this.#root,
        producerBaseline?.inputs.keys(),
        changes.contentOnly ? previous?.stamps : undefined,
        sharedDirectoryStamps,
      ),
      storeRevision: readPhysicalRevision(snapshot.storePath),
    };
    if (snapshot.graph.purpose === 'source') {
      // Keep only the prior Graph decision, never its snapshot or inputs.
      // Graph must validate the current scope and the exact locked row again.
      const prior = this.#priorRuntimeChecks(baseline, changes);
      if (prior) {
        const remaining = new Map(prior);
        for (const config of remaining.keys())
          if (batch.requiresWork(config)) remaining.delete(config);
        if (remaining.size > 0) baseline.runtimeChecks = remaining;
      }
      return {
        stamps: baseline.stamps,
        publish: () => this.#setPreparedSnapshotCache(baseline),
      };
    }
    assertBuildSnapshot(snapshot);
    const entry: CachedPreparedSnapshot = {
      ...baseline,
      snapshot,
      responseTemplate: buildPrepareResponseTemplate(snapshot),
    };
    if (
      snapshot.graph.purpose !== 'complete' ||
      !snapshot.capabilities.includes('graph:check') ||
      snapshot.graphRoute === undefined
    )
      return {
        stamps: entry.stamps,
        publish: () => this.#setPreparedSnapshotCache(entry),
      };
    const workspaceLookup =
      await snapshot.preflight.ensureWorkspaceLookupIndex();
    signal.throwIfAborted();
    const stagedWrites = new Set<string>();
    const derivedStamps = captureStamps(
      collectDerivedObservedPaths(
        snapshot,
        await snapshot.preflight.ensureWorkspacePathIndex(),
        this.#root,
        undefined,
        stagedWrites,
      ),
      this.#latestData.get('derived-reference-graph')?.stamps,
      undefined,
      sharedDirectoryStamps,
    );
    const runtimeChecks = this.#session.isDegraded
      ? undefined
      : prepareGraphRuntimeChecks(
          snapshot,
          batch,
          this.#priorRuntimeChecks(entry, changes),
        );
    const pubCollector = currentDaemonGovernanceCollector();
    const derivedStartUs = pubCollector?.now();
    const derived = await withRawSourceConfigCache(() =>
      Promise.resolve(
        buildDerivedReferenceGraphData({
          config: snapshot.config,
          facts: snapshot.preflight.providers.facts,
          graph: snapshot.graph,
          graphRoute: snapshot.graphRoute,
          runtimeChecks,
          workspaceLookup,
        }),
      ),
    );
    const derivedUs =
      derivedStartUs === undefined
        ? 0
        : Math.max(0, pubCollector!.now() - derivedStartUs);
    entry.runtimeChecks = runtimeChecks?.approved;
    const ownersStartUs = pubCollector?.now();
    const owners = buildRegionFileOwnersData(
      snapshot.config.rootDir,
      snapshot.graph,
    );
    const ownersUs =
      ownersStartUs === undefined
        ? 0
        : Math.max(0, pubCollector!.now() - ownersStartUs);
    signal.throwIfAborted();
    const desiredRevision = snapshot.graph.artifactPlan.desiredRevision;
    const producerReceiptIdentity =
      snapshot.graph.producerBuildReceipt?.identity;
    const shared = {
      changeVersion: snapshot.changeVersion,
      desiredRevision,
      ...(producerReceiptIdentity !== undefined && { producerReceiptIdentity }),
      stamps: derivedStamps,
      usedCallerEnvironment: snapshot.usedCallerEnvironment,
    };
    if (stagedWrites.size > 0) entry.stagedWrites = stagedWrites;
    const derivedEntry: CachedGovernanceData = {
      ...shared,
      stagedWrites: entry.stagedWrites,
      dataVersion: derived.dataVersion,
      payload: derived,
    };
    const ownersEntry: CachedGovernanceData = {
      ...shared,
      dataVersion: owners.dataVersion,
      payload: owners,
    };
    return {
      stamps: entry.stamps,
      publish: () => {
        this.#setPreparedSnapshotCache(entry);
        this.#publishDerivedGraph(derivedEntry, derivedUs);
        this.#publishOwners(ownersEntry, ownersUs);
        // This optional accelerator has no authority over the committed graph.
        try {
          this.#captureDerivedGraphFastPath(
            snapshot,
            configHash,
            derivedEntry,
            ownersEntry,
          );
        } catch {
          this.#derivedGraphFastPath.clear();
        }
      },
    };
  }

  #currentStamps(stamps: Map<string, string>): boolean {
    return areStampsCurrent(stamps, undefined, (file) =>
      this.#session.matchesOrdinarySource(file),
    );
  }

  // At most the last complete batch may lend Source-only data. A build
  // batch can lend its Source inputs without lending a build receipt.
  #sourceBatch(): CachedAnalysisSnapshot | undefined {
    return this.#preparedSnapshotCache
      .values()
      .find((entry) => entry.sourceCheckpoint !== undefined);
  }

  async #advanceSource(
    binding: PrewarmBinding,
    signal: AbortSignal,
    attempt: BatchAttempt,
    onExpansion: (metrics: readonly DaemonProfileMetricEntry[]) => void,
  ): Promise<boolean> {
    if (
      binding.capabilities.length !== 1 ||
      binding.capabilities[0] !== 'source:check' ||
      !this.#projects ||
      this.#liveHandles.size > 0 ||
      !attempt.changes.contentOnly ||
      attempt.changes.files.length === 0 ||
      this.#session.isDegraded
    )
      return false;
    const cached = this.#sourceBatch();
    const previous = this.#latestData.get('source-projects-manifest');
    const checkpoint = previous?.sourceCheckpoint;
    if (
      !cached ||
      !previous ||
      !checkpoint ||
      cached.sourceCheckpoint !== checkpoint ||
      checkpoint.version !== previous.changeVersion ||
      checkpoint.version !== this.#prewarm.status().consumedThrough ||
      cached.configHash !== this.#boundConfigHash ||
      !this.#isCachedSnapshotConfigEligible(
        cached.snapshot.config,
        false,
        binding.configBuffer,
      ) ||
      (previous.usedCallerEnvironment &&
        missingCallerEnvironment.getStore() !== undefined) ||
      readPhysicalRevision(cached.snapshot.storePath) !== cached.storeRevision
    )
      return false;
    const directory = previous.payload as SourceDirectory;
    if (directory.loaded !== directory.byTarget.size) return false;
    const trace = currentIncrementalTrace();
    const govCollector = currentDaemonGovernanceCollector();
    const started = trace?.now();
    const deltaStartUs = govCollector?.now();
    const batch = new ProjectBatch(this.#projects, attempt.changes);
    const generation = this.#session.cache.generation;
    const isProfiled =
      this.#command?.phase === 'waiting' && this.#command.profile;
    const observer =
      isProfiled || trace
        ? new AnalysisObserver('daemon.prepare', performance.now())
        : undefined;
    observer?.setRoot(this.#root);
    const run = () =>
      this.#session.cache.runBatch(
        async (): Promise<(() => void) | undefined> => {
          const update = await batch.run(() =>
            checkpoint.advance(
              cached.snapshot,
              attempt.changes,
              previous.stamps,
              signal,
            ),
          );
          if (!update) return undefined;
          // Publish relocated diagnostics and their new rule versions with
          // the same journal commit. Leave every existing read untouched.
          const inputs =
            update.moves.size > 0 ? new Map(previous.inputs) : previous.inputs!;
          const publish: (() => void)[] = [];
          for (const [target, moves] of update.moves) {
            const project = directory.byTarget.get(target);
            if (!project) return undefined;
            const key = governanceKey('source-project-facts', target);
            const input = inputs.get(key);
            const cachedFacts = this.#sourceProjectFactsCache.get(
              project.configPath,
            );
            if (
              !input ||
              !cachedFacts ||
              cachedFacts.commitId !== input.commitId
            )
              return undefined;
            const facts = relocateSourceFacts(cachedFacts, moves);
            if (!facts) return undefined;
            // Package reads depend on the owner, specifier, mode and target.
            // The reassociated occurrence changed only its source position.
            const dataVersion = sourceFactsVersion(
              facts.digest,
              cachedFacts.packageVersion,
            );
            publish.push(() => {
              const commitId = ++this.#lastCommitId;
              this.#sourceProjectFactsCache.set(project.configPath, {
                ...cachedFacts,
                ...facts,
                commitId,
              });
              inputs.set(key, {
                ...input,
                commitId,
                dataVersion,
                payload: facts.imports,
              });
              trace?.emit({
                kind: 'governance-input',
                input: 'source-project-facts',
                target: trace.path(target),
                source: 'checkpoint',
                commitId,
                previousCommitId: input.commitId,
                retained: false,
                changeVersion: update.checkpoint.version,
                generation,
              });
            });
          }
          return () => {
            signal.throwIfAborted();
            if (
              this.#session.cache.generation !== generation ||
              !this.#session.hasCurrentSourceChanges(attempt.changes.files) ||
              !this.#session.covers(attempt.changes.version) ||
              this.#latestData.get('source-projects-manifest') !== previous ||
              this.#sourceBatch() !== cached ||
              !this.#canUseStampFastPath() ||
              readPhysicalRevision(cached.snapshot.storePath) !==
                cached.storeRevision
            )
              throw new AnalysisInputDriftError(this.#root);
            const summary = batch.sourceSummary(update.affected);
            observer?.metric(
              'snapshot.source-projects-reused',
              ['invocation'],
              'calls',
              summary.reused,
            );
            const telemetry =
              isProfiled && observer
                ? captureDaemonProfileTelemetry(observer)
                : undefined;
            // No await or observer callback between journal admission and publication.
            // Do not roll the original graph, providers or build receipts forward.
            attempt.commit(summary);
            update.commit();
            this.#session.commitSourceChanges(attempt.changes.files);
            cached.sourceCheckpoint = update.checkpoint;
            for (const apply of publish) apply();
            this.#latestData.set('source-projects-manifest', {
              ...previous,
              inputs,
              sourceCheckpoint: update.checkpoint,
              changeVersion: update.checkpoint.version,
              stamps: update.directory,
              payload: {
                ...directory,
                manifest: {
                  ...directory.manifest,
                  graphVersion: ++this.#lastCommitId,
                },
              },
            });
            this.#missedChange = undefined;
            if (this.#command?.phase === 'waiting')
              this.#command.batchTelemetry = telemetry;
            if (govCollector !== undefined && deltaStartUs !== undefined) {
              const deltaUs = Math.max(0, govCollector.now() - deltaStartUs);
              govCollector.recordForegroundBatch({
                isBaseline: false,
                overflow: attempt.changes.overflow,
                contentOnly: attempt.changes.contentOnly,
                durationUs: deltaUs,
                files: attempt.changes.files,
                directories: attempt.changes.directories,
              });
              const { projects, owners } = this.#projects!;
              const { key } = nativeCompilerPathPolicy();
              govCollector.recordRegionInventory(
                projects.size,
                owners.size,
                projects.size,
                owners.size,
              );
              govCollector.recordSharedSourceCheckpoint({
                changedFiles: attempt.changes.files,
                ownersForFile: (file) => owners.get(key(file)),
                allConfigs: projects.keys(),
                affectedConfigs: update.affected,
                durationUs: deltaUs,
                reusedCount: summary.reused,
                totalCount: this.#projects!.projects.size,
              });
              const manifestSliceCount = inputs
                .values()
                .filter((item) => item.kind !== 'source-project-facts')
                .toArray().length;
              govCollector.recordDataStructure({
                kind: 'source-projects-manifest',
                status: 'unchanged',
                execution: 'computed',
                durationUs: 0,
                sharedCheckpointUs: deltaUs,
                sliceDiff: {
                  added: 0,
                  removed: 0,
                  modified: 0,
                  retained: manifestSliceCount,
                  total: manifestSliceCount,
                },
                directoryVersionAdvanced: true,
              });
              govCollector.recordSourceFactCheckpoint(
                directory.byTarget.keys(),
                update.affected,
                update.moves,
                deltaUs,
              );
            }
            trace?.emit({
              kind: 'source-checkpoint',
              version: update.checkpoint.version,
              affected: trace.paths(update.affected),
              moved: trace.paths(update.moves.keys()),
              durationUs: trace.elapsed(started),
            });
          };
        },
        'source:delta',
      );
    if (!observer) return run();
    // A declined checkpoint and the complete pass each own a ProjectBatch.
    // The final counters cover only the latter. Retain the discarded work.
    const recordExpansion = (
      outcome: 'declined' | 'drift' | 'failed' | 'cancelled',
    ) => {
      if (!trace) return;
      const { programs, fallbacks } = batch.summary();
      trace.emit({
        kind: 'source-expansion',
        outcome,
        programs,
        fallbacks,
        durationUs: trace.elapsed(started),
      });
    };
    let isCommitted: boolean;
    try {
      isCommitted = await runWithProfile(observer, run);
    } catch (error) {
      recordExpansion(
        signal.aborted
          ? 'cancelled'
          : error instanceof AnalysisInputDriftError
            ? 'drift'
            : 'failed',
      );
      throw error;
    }
    if (!isCommitted) {
      recordExpansion('declined');
      // Only the expanded pass contributes admission decisions.
      if (isProfiled) {
        observer.metric('snapshot.source-expanded', ['invocation'], 'calls', 1);
        onExpansion(captureDaemonProfileTelemetry(observer).metrics);
      }
    }
    return isCommitted;
  }

  async #runBatch(
    binding: PrewarmBinding,
    signal: AbortSignal,
    attempt: BatchAttempt,
  ): Promise<void> {
    const command = this.#command;
    // A direct prepare can establish a prewarm binding without a CLI bind.
    // Probe and compute against the same batch configuration.
    const config = receiveConfig(binding.configBuffer);
    if (!command) {
      // A new member may arrive with an unrelated edit inside the watch
      // scope. Discover it before a background Source fast path or batch
      // can publish the previous selection. Journal drift restarts the batch.
      await this.#refreshWorkspaceMembers(config, signal);
      signal.throwIfAborted();
    }
    const firstGraphBatch =
      command?.phase === 'waiting' &&
      attempt.changes.version === 0 &&
      this.#prewarm.status().attempts === 1 &&
      isDeepStrictEqual(binding.capabilities, ['graph:prepare'])
        ? Symbol()
        : undefined;
    let probe: readonly DaemonProfileMetricEntry[] | undefined;
    try {
      if (
        await this.#advanceSource(binding, signal, attempt, (metrics) => {
          probe = metrics;
        })
      )
        return;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AnalysisInputDriftError)) throw error;
      // No staged read survived drift. Retry through complete admission.
    }
    this.#workspaceAdmitted = false;
    const batchCollector = currentDaemonGovernanceCollector();
    const batchStartUs = batchCollector?.now();
    const hasPreviousProjects = this.#projects !== undefined;
    const batch = new ProjectBatch(this.#projects, attempt.changes);
    // A failed computation must not retire the committed inotify stream.
    // Install candidate coverage only before the independent input replay.
    const watches = this.#session.beginBatch(attempt.changes.overflow, true);
    const directoryReplay: DirectoryReplay = {
      previous: attempt.changes.overflow ? undefined : this.#directoryListings,
      coveredDirectory: this.#session.listingReuse(attempt.changes),
      current: new Map(),
    };
    const boundary: {
      selection?: WorkspaceSelection;
      regions?: WorkspaceRegionPathIndex;
      validation?: CachedHardBoundary;
    } = {};
    this.#draftBoundary = boundary;
    let held: LiminaPreflightManager | undefined;
    try {
      const isCommitted = await this.#session.cache.runBatch(() =>
        batch.run(async () => {
          const snapshot = await this.#computePreparedSnapshot({
            capabilities: binding.capabilities,
            config,
            firstGraphBatch,
            force: false,
            prewarm: true,
            replay: directoryReplay,
            profile:
              this.#command?.phase === 'waiting' &&
              this.#command.profile === true,
            purpose:
              binding.capabilities.length === 1 &&
              binding.capabilities[0] === 'source:check'
                ? 'source'
                : 'auto',
            signal,
          });
          held = snapshot.preflight;
          this.#retainPreflight(held);
          signal.throwIfAborted();
          await watches.prepare();
          signal.throwIfAborted();
          const previous =
            currentIncrementalTrace() &&
            this.#preparedSnapshotCache.get(snapshot.graph.purpose);
          const { stamps, publish } = await this.#prepareBatchPublication(
            snapshot,
            binding.configBuffer,
            signal,
            batch,
            attempt.changes,
          );
          const controller = snapshot.preflight.getAnalysisCache();
          // A build, or a hit on detached Source facts, has no reason to
          // reissue runtime requests. Preserve one independent read set for
          // the next matching Source request without widening build inputs.
          const runtimeQueries = snapshot.capabilities.includes('source:check')
            ? projectSourceQueries(
                snapshot.config,
                controller?.cache,
                'runtime',
              )
            : undefined;
          const next = batch.finish(controller?.cache, snapshot.graph);
          const checkpoint =
            stamps &&
            snapshot.graph.purpose !== 'producer-build' &&
            snapshot.capabilities.includes('source:check')
              ? SourceCheckpoint.capture(
                  snapshot,
                  next,
                  stamps,
                  this.#session.membershipDirectories(),
                  snapshot.graph.purpose === 'complete'
                    ? collectOwnedArtifactPaths(snapshot)
                    : undefined,
                  attempt.changes.overflow
                    ? undefined
                    : this.#sourceBatch()?.sourceCheckpoint,
                )
              : undefined;
          await this.#session.observeLookups(
            next.projects.values().map((project) => project.paths),
            nativeCompilerPathPolicy().key,
          );
          const knipPathIndex = isSourceKnipEnabled(snapshot.config)
            ? await snapshot.preflight.ensureWorkspacePathIndex()
            : undefined;
          await setImmediate(undefined, { signal });
          const replay = new EpochInputReplay();
          await assertObservedGraphInputsStable(snapshot.graph, replay);
          await controller?.validateRemainingInputs(new Set(), replay);
          await setImmediate(undefined, { signal });
          snapshot.preflight.assertExecutionConfigurationStable();
          signal.throwIfAborted();
          return () => {
            // No await between the last journal check and the whole-version swap.
            if (stamps && !this.#currentStamps(stamps))
              throw new AnalysisInputDriftError(this.#root);
            watches.commit(() => attempt.commit(batch.summary()));
            if (batchCollector !== undefined && batchStartUs !== undefined) {
              batchCollector.recordForegroundBatch({
                isBaseline: !hasPreviousProjects || attempt.changes.overflow,
                overflow: attempt.changes.overflow,
                contentOnly: attempt.changes.contentOnly,
                durationUs: Math.max(0, batchCollector.now() - batchStartUs),
                files: attempt.changes.files,
                directories: attempt.changes.directories,
              });
            }
            this.#projects = next;
            if (knipPathIndex) {
              this.#knipGovernance.applyProjectBatchImpact({
                changedFiles: attempt.changes.files,
                classified: batch.classifiedConfigs(),
                config: snapshot.config,
                directories: attempt.changes.directories,
                journalVersion: attempt.changes.version,
                overflow: attempt.changes.overflow,
                pathIndex: knipPathIndex,
                sourceConfigPaths: next.projects.keys(),
              });
            }
            if (runtimeQueries) this.#runtimeQueries = runtimeQueries;
            this.#missedChange = undefined;
            this.#hardBoundaryCache = boundary.validation;
            if (boundary.selection) this.#admitSelection(boundary.selection);
            if (boundary.regions) this.#setRegions(boundary.regions);
            this.#directoryListings = directoryReplay.current;
            publish?.();
            if (command?.phase === 'waiting' && command === this.#command)
              command.firstGraphBatch = firstGraphBatch;
            for (const entry of this.#preparedSnapshotCache.values()) {
              entry.sourceCheckpoint =
                entry.snapshot === snapshot ? checkpoint : undefined;
              if (entry.snapshot !== snapshot) entry.runtimeChecks = undefined;
            }
            if (this.#command?.phase === 'waiting')
              this.#command.batchTelemetry = probe
                ? mergeProfileTelemetry(snapshot.telemetry, probe)
                : snapshot.telemetry;
            if (currentIncrementalTrace())
              traceProjectEdges(
                previous?.configHash === this.#boundConfigHash
                  ? previous?.snapshot.graph
                  : undefined,
                snapshot.graph,
              );
          };
        }),
      );
      signal.throwIfAborted();
      if (!isCommitted) throw new AnalysisInputDriftError(this.#root);
    } catch (error) {
      // A missed notification can be detected by the final input replay.
      // Retry a new gap once. A stable failure must reach the waiting caller.
      if (
        !signal.aborted &&
        error instanceof AnalysisInputDriftError &&
        this.#missedChange !== error.inputPath
      ) {
        this.#missedChange = error.inputPath;
        this.#session.recordChange(undefined, 'unknown');
      }
      throw error;
    } finally {
      this.#draftBoundary = undefined;
      try {
        watches.discard();
      } finally {
        if (held) this.#releasePreflight(held);
      }
    }
  }

  #takeValidatedDiscovery(config: Buffer): ValidatedDiscovery | undefined {
    const command = this.#command;
    if (!command?.discovery) return undefined;
    const discovery = command.discovery;
    delete command.discovery;
    return command.phase === 'running' &&
      !this.#session.isDegraded &&
      discovery.version === this.#session.changes.version &&
      discovery.binding === this.#boundConfigBuffer &&
      discovery.binding.equals(config)
      ? discovery
      : undefined;
  }

  async #computePreparedSnapshot(options: {
    outputBuildTarget?: string;
    discovery?: ValidatedDiscovery | undefined;
    firstGraphBatch?: symbol;
    prewarm?: boolean;
    replay?: DirectoryReplay;
    detached?: boolean;
    owner?: ResidentOwner;
    capabilities: readonly GovernanceCapabilityId[];
    config: ResolvedLiminaConfig;
    force: boolean;
    consumer?: {
      readonly producer: LiminaPreflightManager;
      readonly retainedRevision?: string;
      readonly receipt: ProducerBuildReceipt;
      readonly finishPhase?: (phase: string) => void;
    };
    profile: boolean;
    purpose: 'auto' | AnalyzedTsconfigGraph['purpose'];
    signal: AbortSignal;
  }): Promise<ComputedSnapshot> {
    const { config, discovery, force, signal } = options;
    const replay = discovery?.replay ?? options.replay;
    const trace = currentIncrementalTrace();
    let started = trace?.now();
    const finishPhase = trace
      ? (phase: string) => {
          options.consumer?.finishPhase?.(phase);
          trace.emit({
            kind: 'analysis-phase',
            phase,
            durationUs: trace.elapsed(started),
          });
          started = trace.now();
        }
      : options.consumer?.finishPhase;
    const subscriptionPlan = planCapabilitySubscriptions(options.capabilities);
    const observer =
      trace || options.profile
        ? new AnalysisObserver('daemon.prepare', performance.now())
        : undefined;
    observer?.setRoot(config.rootDir);

    const owner: ResidentOwner =
      config.cache === false
        ? undefined
        : options.consumer
          ? 'consumer'
          : options.prewarm
            ? 'prewarm'
            : (options.owner ?? 'prepare');
    const callerTracker = { accessed: false };
    const withConfigReads = (operation: () => Promise<ComputedSnapshot>) =>
      withRawSourceConfigCache(operation, discovery?.configs);
    const runCore = () =>
      withCallerEnvironmentTracker(callerTracker, () =>
        withRequestSignal(signal, () =>
          withCheckFileDigests(() =>
            withConfigReads(() =>
              this.#session.cache.run(async () => {
                signal.throwIfAborted();
                const generation = this.#session.cache.generation;
                const changeVersion = this.#session.changes.version;
                const existingPreflight =
                  options.consumer?.retainedRevision === undefined
                    ? options.consumer?.producer
                    : undefined;
                const existingController = existingPreflight
                  ? this.#preflightControllers.get(existingPreflight)
                  : undefined;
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
                  existingPreflight ??
                  new LiminaPreflightManager({
                    outputBuildTarget: options.outputBuildTarget,
                    analysisCache:
                      config.cache !== false &&
                      (options.detached
                        ? 'detached'
                        : options.prewarm
                          ? 'batch'
                          : 'read-only'),
                    config,
                    forceAnalysisCache: force,
                    workspaceSelection: force
                      ? undefined
                      : this.#members?.admitted,
                    sourceOnly: options.purpose === 'source',
                    sourceQueries: options.capabilities.includes('source:check')
                      ? (this.#sourceQueries ?? this.#runtimeQueries)
                      : undefined,
                    signal: preflightController.signal,
                    subscriptionPlan,
                  });
                if (existingPreflight === undefined) {
                  this.#preflightControllers.set(
                    preflight,
                    preflightController,
                  );
                }
                try {
                  if (options.consumer !== undefined) {
                    const wasAdopted =
                      await preflight.prepareConsumerFromMirrors(
                        options.consumer.receipt,
                        finishPhase,
                        options.consumer.producer,
                        options.consumer.retainedRevision,
                      );
                    if (!wasAdopted) throw new IneligibleProducerHandoff();
                  }
                  if (options.prewarm)
                    preflight.assertExecutionConfigurationStable();
                  const workspaceContext =
                    await preflight.ensureWorkspaceValidated(replay);
                  if (options.prewarm)
                    await setImmediate(undefined, { signal });
                  signal.throwIfAborted();
                  const pathIndex = await preflight.ensureWorkspacePathIndex();
                  await this.#ensureHardBoundaryAdmitted(config, signal, {
                    pathIndex,
                    workspaceContext,
                  });
                  if (options.prewarm) this.#workspaceAdmitted = true;
                  finishPhase?.('workspace');
                  const hasSvelteCheckProjects =
                    await preflight.hasSvelteCheckProjects();
                  finishPhase?.('ownership');
                  const resolvedPurpose: AnalyzedTsconfigGraph['purpose'] =
                    options.purpose === 'auto'
                      ? hasSvelteCheckProjects
                        ? 'producer-build'
                        : 'complete'
                      : options.purpose;
                  // Both ensureGeneratedGraph and ensureProducerBuildPlan compute
                  // ownership inside one AnalysisCacheController attempt, avoiding
                  // a redundant assertStable + read-only delta encode pass.
                  if (options.prewarm)
                    await setImmediate(undefined, { signal });
                  signal.throwIfAborted();
                  const graph: AnalyzedTsconfigGraph =
                    resolvedPurpose === 'producer-build'
                      ? await preflight.ensureProducerBuildPlan()
                      : resolvedPurpose === 'source'
                        ? await preflight.ensureSourceGraph()
                        : await preflight.ensureGeneratedGraph();
                  finishPhase?.('graph');
                  signal.throwIfAborted();

                  // Observe owned source files and local tsconfig extends closures so edits invalidate immediately.
                  const observedSourceFiles: string[] = [];
                  const sourceConfigs: string[] = [];
                  for (const units of graph.governedSources.values()) {
                    for (const unit of units.values()) {
                      sourceConfigs.push(unit.configPath);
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
                  this.#session.observePaths(sourceConfigs);
                  await this.#session.flushWatches();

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
                  if (
                    graph.purpose !== 'producer-build' &&
                    subscriptionPlan.capabilities.some(
                      (capability) => capability !== 'checker:build',
                    )
                  ) {
                    graphRoute =
                      await preflight.ensureSourceGraphProjectExtensions();
                    finishPhase?.('routes');
                  }

                  signal.throwIfAborted();
                  this.#session.observeSources(
                    observedSourceFiles,
                    pathIndex,
                    changeVersion,
                  );
                  const storePath = preflight.getAnalysisCache()?.storePath;
                  const snapshot = {
                    capabilities: subscriptionPlan.capabilities,
                    changeVersion,
                    config,
                    generation,
                    graph,
                    graphRoute,
                    hasSvelteCheckProjects,
                    packageOwners,
                    preflight,
                    storePath,
                    usedCallerEnvironment: callerTracker.accessed,
                    workspaceContext,
                    workspaceDependencyDeclarations,
                    workspacePackages,
                  } satisfies ComputedSnapshot;
                  if (options.prewarm) {
                    if (
                      graph.purpose !== 'producer-build' &&
                      options.capabilities.includes('source:check')
                    )
                      await this.#facts.prewarm(
                        snapshot,
                        options.capabilities,
                        signal,
                      );
                    await preflight
                      .getAnalysisCache()
                      ?.rememberBatch(
                        options.firstGraphBatch &&
                          graph.purpose === 'complete' &&
                          hasOnlyTypeScriptSources(graph)
                          ? options.firstGraphBatch
                          : undefined,
                      );
                  }
                  const telemetry =
                    observer && options.profile
                      ? captureDaemonProfileTelemetry(observer)
                      : undefined;
                  finishPhase?.('telemetry');
                  return Object.assign(snapshot, {
                    telemetry,
                    usedCallerEnvironment: callerTracker.accessed,
                  });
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
    input: {
      readonly snapshot: ComputedSnapshot;
      readonly responseTemplate?: CachedPrepareResponseTemplate;
      readonly firstGraphBatch?: symbol;
    },
    request: PrepareRequest,
    finishPhase?: (phase: string) => void,
  ): PrepareResponse {
    const { snapshot: computed, responseTemplate } = input;
    assertBuildSnapshot(computed);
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
          computed.preflight.stageDetachedAnalysisCache(input.firstGraphBatch),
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
        ...(responseTemplate ?? buildPrepareResponseTemplate(computed)),
        cachePublication: publicationForTransfer(stagedPublication?.payload),
        snapshotId,
        telemetry: computed.telemetry,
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
      if (!this.#preflightRefCount(computed.preflight))
        computed.preflight.dispose();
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

  #setPreparedSnapshotCache(
    entry: CachedPreparedSnapshot | CachedAnalysisSnapshot,
  ): void {
    const { graph } = entry.snapshot;
    const key =
      graph.purpose === 'complete' && graph.artifactPlan.scope !== undefined
        ? 'output-build'
        : graph.purpose;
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
    cached: CachedAnalysisSnapshot,
    options: {
      readonly canPublish: boolean;
      readonly readOnly?: boolean;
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
    if (
      options.readOnly &&
      !options.canPublish &&
      !options.capabilities.includes('checker:build') &&
      this.#session.covers(cached.changeVersion)
    )
      return true;
    const currentStoreRevision = readPhysicalRevision(
      cached.snapshot.storePath,
    );
    return (
      currentStoreRevision === cached.storeRevision &&
      (!options.canPublish ||
        cached.batch ||
        cached.snapshot.graph.purpose !== 'complete' ||
        cached.snapshot.storePath === undefined ||
        (cached.publishedStoreRevision !== undefined &&
          cached.publishedStoreRevision === currentStoreRevision)) &&
      this.#areChangesCoveredByStamps(cached.changeVersion, cached.stamps) &&
      this.#currentStamps(cached.stamps) &&
      (await areMaterializationStatesCurrent(cached.snapshot))
    );
  }

  #selectPreparedCacheCandidate(
    purpose: PrepareRequest['purpose'],
    outputBuildTarget?: string,
  ): CachedPreparedSnapshot | undefined {
    const get = (key: PreparedTsconfigGraph['purpose'] | 'output-build') => {
      const candidate = this.#preparedSnapshotCache.get(key);
      return isPreparedSnapshot(candidate) ? candidate : undefined;
    };
    if (outputBuildTarget !== undefined) {
      const candidate = get('output-build');
      return candidate?.snapshot.graph.artifactPlan.scope?.sourceConfigPath ===
        outputBuildTarget
        ? candidate
        : undefined;
    }
    if (purpose !== 'auto') return get(purpose);
    const producer = get('producer-build');
    if (producer?.snapshot.hasSvelteCheckProjects) return producer;
    const complete = get('complete');
    return complete !== undefined && !complete.snapshot.hasSvelteCheckProjects
      ? complete
      : undefined;
  }

  async #projectCheckerSnapshot(
    cached: CachedPreparedSnapshot,
    capabilities: readonly GovernanceCapabilityId[],
    configHash: string,
    signal: AbortSignal,
  ): Promise<CachedPreparedSnapshot | undefined> {
    const { snapshot, responseTemplate } = cached;
    const { graph, preflight } = snapshot;
    const hasTypecheck = isDeepStrictEqual(capabilities, [
      'checker:build',
      'checker:typecheck',
    ]);
    if (
      !cached.batch ||
      !(hasTypecheck || isDeepStrictEqual(capabilities, ['checker:build'])) ||
      capabilities.some(
        (capability) => !snapshot.capabilities.includes(capability),
      ) ||
      graph.purpose !== 'complete' ||
      snapshot.hasSvelteCheckProjects ||
      snapshot.usedCallerEnvironment ||
      graph.producerBuildReceipt ||
      graph.auxiliaryArtifacts?.length ||
      (!snapshot.materialized &&
        graph.artifactPlan.baseRevision !==
          graph.artifactPlan.desiredRevision) ||
      !responseTemplate.graph ||
      !responseTemplate.graphRoute ||
      !snapshot.graphRoute
    )
      return undefined;

    const command = this.#command;
    const binding = this.#boundConfigBuffer;
    const isCurrent = () => {
      signal.throwIfAborted();
      if (
        command !== this.#command ||
        command?.phase === 'aborted' ||
        this.#boundConfigBuffer !== binding
      )
        throw new AnalysisInputDriftError(snapshot.config.configPath);
      return (
        this.#liveHandles.size === 0 &&
        this.#preflightRefCount(preflight) === 1 &&
        this.#preparedSnapshotCache.get('complete') === cached &&
        snapshot.generation === this.#session.cache.generation &&
        this.#session.covers(cached.changeVersion)
      );
    };
    const controller = preflight.getAnalysisCache();
    if (
      !isCurrent() ||
      !controller?.cache.allowResidentReuse ||
      controller.cache.hasIncompleteNativeCollection ||
      controller.cache.inputs.toolchainChanged ||
      !getObservedGraphInputPaths(graph)?.size ||
      !graph.dependencyAnalysis?.complete ||
      graph.dependencyAnalysis.declarationValidation?.state !== 'admitted' ||
      !hasOnlyTypeScriptSources(graph) ||
      !hasMaterializationCompleteness(graph.artifactPlan, graph.artifactPlan)
    )
      return undefined;

    const isReusable = await this.#isCachedSnapshotReusable(cached, {
      canPublish: false,
      capabilities: snapshot.capabilities,
      configHash,
      usedCallerEnvironment: snapshot.usedCallerEnvironment,
    });
    const isStillCurrent = isCurrent();
    if (!isStillCurrent || !isReusable) return undefined;
    const descriptors = snapshot.workspaceContext.descriptorStamps;
    if (!descriptors || !areDescriptorStampsCurrent(descriptors))
      return undefined;
    const replay = new EpochInputReplay();
    try {
      await assertObservedGraphInputsStable(graph, replay);
      await controller.validateRemainingInputs(new Set(), replay);
    } catch (error) {
      if (
        !(error instanceof AnalysisInputDriftError) &&
        !(error instanceof AnalysisToolDriftError)
      )
        throw error;
      isCurrent();
      return undefined;
    }
    if (!isCurrent()) return undefined;

    const { graphRoute, ...template } = responseTemplate;
    return {
      ...cached,
      snapshot: {
        ...snapshot,
        capabilities,
        graphRoute: hasTypecheck ? snapshot.graphRoute : undefined,
      },
      responseTemplate: {
        ...template,
        ...(hasTypecheck && { graphRoute }),
        graph: {
          ...responseTemplate.graph,
          generatedKnipConfigs: [],
          generatedKnipDiagnostics: [],
        },
      },
    };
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
      directoryStamps: () => this.#sharedDirectoryStamps(),
      isCurrent: (checkpoint) =>
        this.#canUseStampFastPath() &&
        this.#areChangesCoveredByStamps(
          checkpoint.changeVersion,
          checkpoint.stamps,
        ) &&
        areExecutionStampsCurrent(checkpoint.stamps),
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
        await controller.validateRemainingInputs(outputs, replay);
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
        const candidateStamps = await validateWithStamps(
          graphPaths,
          this.#root,
          replay,
          () => assertObservedGraphInputsStable(graph, replay),
          this.#sharedDirectoryStamps(),
        );
        if (
          candidateStamps !== undefined &&
          this.#session.changes.version === beforeVersion &&
          this.#canUseStampFastPath()
        ) {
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
    isMembershipOnly = false,
  ): boolean {
    if (sinceVersion === this.#session.changes.version) return true;
    const changes = this.#session.changes.since(sinceVersion);
    return (
      !changes.overflow &&
      changes.files.every((file) => {
        const absolute = normalizeAbsolutePath(file);
        return (
          stamps.has(absolute) ||
          (isMembershipOnly &&
            stamps.get(path.dirname(absolute))?.startsWith('d:'))
        );
      })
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

  async #observeRegions(
    context: ComputedSnapshot['workspaceContext'],
    index: WorkspaceRegionPathIndex,
  ): Promise<void> {
    if (!this.#session.hasCurrentRegions)
      await this.#session.observeRegions(context, index);
    const selection = bindWorkspaceSelection(context);
    const trace = currentIncrementalTrace();
    trace?.emit({
      kind: 'workspace-members',
      selection: this.#members?.admitted ? 'bound' : 'discovered',
      selected: trace.paths(
        selection.packages.map((member) => member.directory),
      ),
      present: trace.paths(
        context.rawPackages.map((member) => member.directory),
      ),
      active: trace.paths(context.packages.map((member) => member.directory)),
      configs: trace.paths(context.sourceConfigPaths),
    });
    if (this.#draftBoundary) this.#draftBoundary.selection = selection;
    else this.#admitSelection(selection);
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
    const draft = this.#draftBoundary;
    const canCache =
      (draft !== undefined || !this.#session.isDegraded) &&
      isQualifiedConfigHash(configHash) &&
      this.#boundConfig?.configPath === config.configPath;
    const cached = this.#hardBoundaryCache;
    if (
      canCache &&
      !draft &&
      cached !== undefined &&
      cached.configHash === configHash &&
      cached.configPath === config.configPath &&
      cached.watchGeneration === this.#session.watchGeneration &&
      (this.#session.covers(cached.changeVersion) ||
        (this.#areChangesCoveredByStamps(cached.changeVersion, cached.stamps) &&
          areStampsCurrent(cached.stamps)))
    ) {
      if (cached.issues !== undefined) {
        throw new LiminaStructuredError(
          'User tsconfig reference graph validation failed.',
          [...cached.issues],
        );
      }
      return;
    }

    const command = this.#command;
    const version = this.#session.changes.version;
    let replay: DirectoryReplay | undefined;
    let ownedPreflight: LiminaPreflightManager | undefined;
    try {
      let workspaceContext = existing?.workspaceContext;
      let pathIndex = existing?.pathIndex;
      if (workspaceContext === undefined || pathIndex === undefined) {
        ownedPreflight = new LiminaPreflightManager({
          analysisCache: false,
          workspaceSelection: this.#members?.admitted,
          config,
          signal,
        });
        if (!draft && command?.phase === 'running' && !this.#session.isDegraded)
          replay = { current: new Map(), nestedManifests: new Map() };
        workspaceContext =
          await ownedPreflight.ensureWorkspaceValidated(replay);
        pathIndex = await ownedPreflight.ensureWorkspacePathIndex();
      }
      const rawObserved: string[] = [
        ...workspaceContext.descriptorCandidates.map((entry) => entry.path),
        ...workspaceContext.sourceConfigPaths,
      ];
      if (config.configPath.length > 0) rawObserved.push(config.configPath);
      await this.#observeRegions(workspaceContext, pathIndex);
      if (draft) draft.regions = pathIndex;
      else this.#setRegions(pathIndex);
      let entryConfigPaths: readonly string[] = [];
      if (workspaceContext.sourceConfigPaths.length > 0) {
        try {
          const entries = await resolveOwnershipEntries({
            config,
            activatedRegions: pathIndex,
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
      await this.#session.flushWatches();
      const filtered = new Set<string>();
      for (const rawPath of rawObserved) {
        const normalized = normalizeAbsolutePath(rawPath);
        if (!isIgnoredGovernanceInput(normalized, pathIndex)) {
          filtered.add(normalized);
        }
      }
      const stamps = captureStamps(
        addObservedParentDirectories(filtered, this.#root),
        this.#hardBoundaryCache?.stamps,
        undefined,
        this.#sharedDirectoryStamps(),
      );
      const validation = validateUserTsconfigGraph(config, userGraph);
      if (canCache) {
        const accepted = {
          watchGeneration: this.#session.watchGeneration,
          changeVersion: this.#session.changes.version,
          configHash,
          configPath: config.configPath,
          ...(!validation.passed && { issues: validation.issues }),
          stamps,
        };
        if (draft) draft.validation = accepted;
        else this.#hardBoundaryCache = accepted;
      }
      if (!validation.passed) {
        throw new LiminaStructuredError(
          'User tsconfig reference graph validation failed.',
          validation.issues,
        );
      }
      if (
        replay &&
        command &&
        config === this.#boundConfig &&
        this.#boundConfigBuffer
      ) {
        command.discovery = {
          binding: this.#boundConfigBuffer,
          version,
          replay: {
            previous: replay.current,
            current: new Map(),
            nestedManifests: replay.nestedManifests,
          },
          configs: captureRawSourceConfigs(),
        };
      }
    } finally {
      ownedPreflight?.dispose();
    }
  }

  #directoryHistory(
    baseline: ProofBaseline | undefined,
  ): DirectoryReplay['previous'] {
    if (!baseline?.proofDirectories) return undefined;
    return this.#session.changes.batchSince(baseline.changeVersion).overflow
      ? undefined
      : baseline.proofDirectories;
  }

  #isCachedGovernanceDataReusable(
    projection: GovernanceProjection,
    existing: CachedGovernanceData | undefined,
    snapshotId: string | undefined,
    purpose: 'read' | 'receipt' = 'read',
    request?: RequestGovernanceTask,
  ): existing is CachedGovernanceData {
    const trace = currentIncrementalTrace();
    let stale: string | undefined;
    const result = (
      isCurrent: boolean,
      outcome: Extract<
        MemoTraceEvent,
        { kind: 'governance-validation' }
      >['outcome'],
    ) => {
      trace?.emit({
        kind: 'governance-validation',
        projection,
        purpose,
        outcome,
        request: request && memoIdentity(trace, request)?.request,
        file: stale && trace.path(stale),
      });
      return isCurrent;
    };
    if (!existing) return result(false, 'absent');
    // Changing commands can retire exact probes without advancing the
    // journal. Rebuild their projection once to restore its subscriptions.
    if (existing.watchGeneration !== this.#session.watchGeneration)
      return result(false, 'watch-generation');
    if (!this.#canUseStampFastPath()) return result(false, 'stamp-unavailable');
    if (
      !this.#areChangesCoveredByStamps(
        existing.changeVersion,
        existing.stamps,
        existing.proofMembership !== undefined,
      )
    )
      return result(false, 'uncovered-change');
    if (
      existing.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    )
      return result(false, 'caller-environment');
    if (this.#hasDerivedHandleMismatch(existing, snapshotId))
      return result(false, 'snapshot-mismatch');
    if (purpose === 'read') {
      if (this.#session.covers(existing.changeVersion))
        return result(true, 'covered');
      if (
        existing.proofMembership !== undefined &&
        this.#session.coversMembership(
          existing.changeVersion,
          existing.stamps,
          statStamp,
        )
      )
        return result(true, 'membership-covered');
    }
    // Observe only the first failed check. A second stat could see a later edit.
    if (
      !areStampsCurrent(
        existing.stamps,
        undefined,
        undefined,
        trace
          ? (file) => {
              stale = file;
            }
          : undefined,
      )
    )
      return result(false, 'stamps-changed');
    return existing.sourceCheckpoint && !existing.sourceCheckpoint.current()
      ? result(false, 'checkpoint-changed')
      : result(true, 'stamps-current');
  }

  async #ensureGovernanceData(
    dataKind: GovernanceProjection,
    signal: AbortSignal,
    options?: {
      readonly canBindPrewarm?: boolean;
      readonly isCacheEnabled?: boolean;
      readonly profile?: boolean;
      readonly snapshotId?: string;
    },
  ): Promise<EnsureGovernanceDataResult> {
    const config = this.#boundConfig;
    const configBuffer = this.#boundConfigBuffer;
    if (config === undefined || configBuffer === undefined) {
      throw new Error('Daemon workspace is not bound.');
    }
    const command = this.#command;
    // An awaited cache check or analysis can outlive this command. Do not
    // advance a checkpoint with bytes that may include the next edit.
    const assertCanCommit = () => {
      signal.throwIfAborted();
      if (
        command?.phase === 'aborted' ||
        command !== this.#command ||
        this.#boundConfigBuffer !== configBuffer
      )
        throw new AnalysisInputDriftError(config.configPath);
    };
    const snapshotId = options?.snapshotId;
    const isProfile = options?.profile === true;
    const existing = this.#latestData.get(dataKind);
    if (
      existing?.usedCallerEnvironment &&
      missingCallerEnvironment.getStore() !== undefined
    ) {
      requireCallerEnvironment();
    }
    if (snapshotId !== undefined) {
      const handle = this.#liveHandles.get(snapshotId);
      if (!handle || handle.aborted)
        throw new Error('Unknown governance snapshot.');
    }
    const govCollector = currentDaemonGovernanceCollector();
    const ensureStartUs = govCollector?.now();
    if (
      options?.isCacheEnabled !== false &&
      this.#isCachedGovernanceDataReusable(dataKind, existing, snapshotId)
    ) {
      if (dataKind !== 'source-projects-manifest') {
        govCollector?.recordDataStructure({
          kind: dataKind,
          status: 'reused',
          execution: 'reused',
          durationUs: 0,
        });
        // A prior version passed its complete stamp check above. Carry the
        // read through that journal position once, not on every later query.
        const version = this.#session.changes.version;
        if (existing.changeVersion === version) return { entry: existing };
        const entry = { ...existing, changeVersion: version };
        this.#latestData.set(dataKind, entry);
        return { entry };
      }
      // Only a fully populated directory can serve future commands without
      // a live provider. A partial read never certifies the missing projects.
      const directory = existing.payload as SourceDirectory;
      if (directory.loaded === directory.byTarget.size) {
        govCollector?.recordDataStructure({
          kind: dataKind,
          status: 'reused',
          execution: 'reused',
          durationUs: 0,
        });
        // A complete batch can qualify an existing detached directory. Bind
        // that exact directory to its new reader only after admission above.
        const batch = this.#sourceBatch();
        const checkpoint = batch?.sourceCheckpoint;
        if (
          checkpoint &&
          checkpoint !== existing.sourceCheckpoint &&
          checkpoint.version === existing.changeVersion &&
          checkpoint.version === this.#session.changes.version &&
          (!snapshotId ||
            this.#liveHandles.get(snapshotId)?.snapshot === batch.snapshot)
        ) {
          const entry = { ...existing, sourceCheckpoint: checkpoint };
          this.#latestData.set(dataKind, entry);
          return { entry };
        }
        return { entry: existing };
      }
    }

    if (dataKind === 'proof-coverage') {
      const proofStartUs = govCollector?.now();
      const selected =
        snapshotId === undefined
          ? this.#liveHandles
              .values()
              .find(
                (handle) =>
                  !handle.aborted &&
                  handle.generation === this.#session.cache.generation &&
                  handle.snapshot.graph.purpose === 'complete',
              )
          : this.#liveHandles.get(snapshotId);
      const snapshot = selected?.snapshot;
      const preflight =
        snapshot?.preflight ??
        new LiminaPreflightManager({
          analysisCache: false,
          workspaceSelection: this.#members?.admitted,
          config,
          signal,
          subscriptionPlan: planCapabilitySubscriptions(['proof:check']),
        });
      const changeVersion = this.#session.changes.version;
      const tracker = { accessed: false };
      try {
        const observer = isProfile
          ? new AnalysisObserver('daemon.proof', performance.now())
          : undefined;
        observer?.setRoot(config.rootDir);
        const canRetainListings =
          options?.isCacheEnabled !== false &&
          isQualifiedConfigHash(this.#boundConfigHash);
        const canReuseConfigReads =
          canRetainListings && !this.#session.isDegraded;
        const baseline = existing ?? this.#proofBaseline;
        // A local fault revokes the affected subscription, not the other
        // listings. An unknown gap drops all previous names, but even that
        // recovery must leave a fresh inventory for the next edit.
        const replay: DirectoryReplay | undefined =
          !snapshot && canRetainListings
            ? {
                previous: this.#directoryHistory(baseline),
                coveredDirectory:
                  existing &&
                  this.#session.listingReuse(
                    this.#session.batchChanges(existing.changeVersion),
                  ),
                current: new Map(),
              }
            : undefined;
        const runProof = () =>
          withRequestSignal(signal, () =>
            withCheckFileDigests(() =>
              withRawSourceConfigCache(() =>
                withCallerEnvironmentTracker(tracker, async () => {
                  const workspaceContext =
                    await preflight.ensureWorkspaceValidated(replay);
                  const pathIndex = await preflight.ensureWorkspacePathIndex();
                  await this.#ensureHardBoundaryAdmitted(config, signal, {
                    pathIndex,
                    workspaceContext,
                  });
                  return buildProofCoverageEntry({
                    preflight,
                    root: this.#root,
                    snapshot,
                    previous: existing?.stamps,
                    directoryStamps: this.#sharedDirectoryStamps(),
                    canReuseConfigReads,
                    baseline:
                      options?.isCacheEnabled === false
                        ? undefined
                        : baseline?.proofMembership,
                  });
                }),
              ),
            ),
          );
        const built = observer
          ? await runWithProfile(observer, runProof)
          : await runProof();
        assertCanCommit();
        // Directory stamps certify membership. Watching them as files would
        // promote their parents (even the workspace's parent) to mandatory
        // watches, and invalidate this run on unrelated sibling changes.
        // The workspace and tsconfig boundary already own file subscriptions.
        const boundary = this.#hardBoundaryCache;
        if (boundary && boundary.configHash === this.#boundConfigHash) {
          for (const [file, stamp] of boundary.stamps)
            if (!built.stamps.has(file)) built.stamps.set(file, stamp);
        }
        const entry = this.#publishInputs(
          dataKind,
          {
            changeVersion,
            payload: undefined,
            stamps: built.stamps,
            proofMembership: built.membership,
            proofDirectories: replay?.current,
            usedCallerEnvironment:
              tracker.accessed || snapshot?.usedCallerEnvironment,
            desiredRevision: snapshot?.graph.artifactPlan.desiredRevision,
            producerReceiptIdentity:
              snapshot?.graph.producerBuildReceipt?.identity,
          },
          built.slices,
          {
            durationUs:
              proofStartUs === undefined
                ? 0
                : Math.max(0, govCollector!.now() - proofStartUs),
          },
        );
        this.#proofBaseline = undefined;
        const telemetry = observer
          ? mergeProfileTelemetry(
              captureDaemonProfileTelemetry(observer),
              Object.entries(built.changes).map(([key, value]) => ({
                key: `governance.proof.membership.${key}`,
                scope: ['invocation'],
                unit: 'items',
                value,
              })),
            )
          : undefined;
        return { entry, telemetry };
      } catch (error) {
        govCollector?.recordDataStructure({
          kind: dataKind,
          status: 'failed',
          execution: 'failed',
          durationUs:
            proofStartUs === undefined
              ? 0
              : Math.max(0, govCollector.now() - proofStartUs),
          failureReason: 'proof-coverage-failed',
        });
        throw error;
      } finally {
        if (!snapshot) preflight.dispose();
      }
    }

    const requiredCapability = requiredCapabilityForDataKind(dataKind);
    const source =
      dataKind === 'source-knip-plan'
        ? this.#reads.get('source-projects-manifest')
        : undefined;
    const preparation =
      source?.snapshotId === snapshotId ? source?.preparation : undefined;
    let snapshot: ComputedSnapshot | undefined = preparation?.snapshot;
    let hasUsedCallerEnvironment = snapshot?.usedCallerEnvironment ?? false;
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
    const isLiveSnapshot = snapshot !== undefined;
    let retainedPreflight: LiminaPreflightManager | undefined;
    let ownedTelemetry: DaemonProfileTelemetry | undefined;
    let fastPathSeedFiles: readonly string[] | undefined;
    if (
      snapshot === undefined &&
      snapshotId === undefined &&
      this.#liveHandles.size === 0
    ) {
      const configHash = this.#boundConfigHash;
      const cached =
        (requiredCapability === 'source:check'
          ? this.#preparedSnapshotCache.get('source')
          : undefined) ?? this.#preparedSnapshotCache.get('complete');
      if (
        cached !== undefined &&
        configHash !== undefined &&
        cached.snapshot.capabilities.includes(requiredCapability) &&
        this.#isCachedSnapshotConfigEligible(config, false, configBuffer) &&
        (await this.#isCachedSnapshotReusable(cached, {
          canPublish: false,
          capabilities: cached.snapshot.capabilities,
          configHash,
          usedCallerEnvironment: cached.snapshot.usedCallerEnvironment,
        }))
      ) {
        signal.throwIfAborted();
        snapshot = cached.snapshot;
        hasUsedCallerEnvironment = cached.snapshot.usedCallerEnvironment;
        this.#retainPreflight(snapshot.preflight);
        retainedPreflight = snapshot.preflight;
        if (isProfile) ownedTelemetry = reuseTelemetry();
      } else if (
        options?.isCacheEnabled !== false &&
        (dataKind === 'derived-reference-graph' ||
          dataKind === 'region-file-owners')
      ) {
        assertCanCommit();
        const fastPath = this.#tryFastPathDerivedGraph(signal);
        if (fastPath.kind === 'hit') {
          if (
            options?.canBindPrewarm === true &&
            isQualifiedConfigHash(this.#boundConfigHash) &&
            !this.#prewarm.status().bound &&
            this.#boundConfigBuffer?.equals(configBuffer)
          ) {
            this.#prewarm.bind(
              { force: false },
              receiveConfig(configBuffer),
              configBuffer,
              [requiredCapability],
              fastPath.derivedEntry.changeVersion,
            );
          }
          return {
            entry: this.#latestData.get(dataKind)!,
            ...(isProfile && {
              telemetry: {
                decisions: [],
                metrics: [
                  {
                    key: 'daemon.derived-graph.fast-path',
                    scope: ['invocation'],
                    unit: 'calls',
                    value: 1,
                  },
                ],
              },
            }),
          };
        }
        if (fastPath.seedFiles.length > 0) {
          fastPathSeedFiles = fastPath.seedFiles;
        }
      }
    }
    if (snapshot === undefined) {
      try {
        // Materialize a fresh config object per request so WeakMap-keyed caches
        // (such as framework config loads) never alias across CLI invocations.
        snapshot = await this.#computePreparedSnapshot({
          discovery: this.#takeValidatedDiscovery(configBuffer),
          capabilities: [requiredCapability],
          config: receiveConfig(configBuffer),
          force: false,
          owner: governancePrepareOwner(requiredCapability),
          profile: isProfile,
          purpose:
            requiredCapability === 'source:check' ? 'source' : 'complete',
          signal,
        });
        this.#retainPreflight(snapshot.preflight);
        retainedPreflight = snapshot.preflight;
        ownedTelemetry = isProfile ? snapshot.telemetry : undefined;
        hasUsedCallerEnvironment = snapshot.usedCallerEnvironment;
        if (
          options?.canBindPrewarm === true &&
          isQualifiedConfigHash(this.#boundConfigHash) &&
          !this.#prewarm.status().bound &&
          this.#boundConfigBuffer?.equals(configBuffer)
        ) {
          this.#prewarm.bind(
            { force: false },
            snapshot.config,
            configBuffer,
            snapshot.capabilities,
            snapshot.changeVersion,
          );
        }
      } catch (error) {
        if (command?.phase === 'aborted' || command !== this.#command)
          throw error;
        this.#latestData.clear();
        this.#derivedGraphFastPath.clear();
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
    ): CachedGovernanceData => {
      assertCanCommit();
      return {
        ...entryData,
        desiredRevision,
        ...(producerReceiptIdentity !== undefined && {
          producerReceiptIdentity,
        }),
        usedCallerEnvironment: hasUsedCallerEnvironment,
      };
    };

    try {
      const workspaceLookup =
        await activeSnapshot.preflight.ensureWorkspaceLookupIndex();
      const graphOnly =
        dataKind === 'source-knip-plan' ? new Set<string>() : undefined;
      const workspacePathIndex =
        await activeSnapshot.preflight.ensureWorkspacePathIndex();
      const baseObservedPaths = collectDerivedObservedPaths(
        activeSnapshot,
        workspacePathIndex,
        this.#root,
        graphOnly,
      );
      const ensureDerivedGraph = async (
        graphRoute: PrepareResponse['graphRoute'],
      ): Promise<CachedGovernanceData> => {
        assertBuildSnapshot(activeSnapshot);
        const cachedDerived = this.#latestData.get('derived-reference-graph');
        if (
          this.#isCachedGovernanceDataReusable(
            'derived-reference-graph',
            cachedDerived,
            snapshotId,
          ) &&
          cachedDerived.desiredRevision === desiredRevision &&
          cachedDerived.producerReceiptIdentity === producerReceiptIdentity
        ) {
          return cachedDerived;
        }
        // A live handle may predate this request. Check its original stamps
        // instead of certifying an old graph with newly observed file state.
        const prepared = this.#preparedSnapshotCache.get('complete');
        const earlier =
          prepared?.snapshot === activeSnapshot
            ? prepared.stamps
            : this.#consumerSnapshotCache?.snapshot === activeSnapshot
              ? this.#consumerSnapshotCache.stamps
              : undefined;
        let stamps: Map<string, string>;
        if (isLiveSnapshot && earlier !== undefined) {
          stamps = new Map();
          for (const file of baseObservedPaths)
            stamps.set(file, earlier.get(file) ?? statStamp(file));
          if (!areStampsCurrent(stamps))
            throw new AnalysisInputDriftError(this.#root);
        } else {
          if (
            isLiveSnapshot ||
            activeSnapshot.generation !== this.#session.cache.generation
          )
            await assertObservedGraphInputsStable(activeSnapshot.graph);
          stamps = captureStamps(
            baseObservedPaths,
            cachedDerived?.stamps,
            undefined,
            this.#sharedDirectoryStamps(),
          );
        }
        const changeVersion = this.#session.changes.version;
        const derivedStartUs = govCollector?.now();
        const derived = await withRawSourceConfigCache(() =>
          Promise.resolve(
            buildDerivedReferenceGraphData({
              config,
              facts: activeSnapshot.preflight.providers.facts,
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
        return this.#publishDerivedGraph(
          derivedEntry,
          derivedStartUs === undefined
            ? 0
            : Math.max(0, govCollector!.now() - derivedStartUs),
        );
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
        assertBuildSnapshot(activeSnapshot);
        const derivedEntry = await ensureDerivedGraph(graphRoute);
        const ownersStartUs = govCollector?.now();
        const owners = buildRegionFileOwnersData(
          config.rootDir,
          activeSnapshot.graph,
        );
        const ownersEntry = this.#publishOwners(
          makeEntry({
            changeVersion: derivedEntry.changeVersion,
            dataVersion: owners.dataVersion,
            payload: owners,
            stamps: derivedEntry.stamps,
          }),
          ownersStartUs === undefined
            ? 0
            : Math.max(0, govCollector!.now() - ownersStartUs),
        );
        this.#captureDerivedGraphFastPath(
          activeSnapshot,
          this.#boundConfigHash,
          derivedEntry,
          ownersEntry,
          fastPathSeedFiles,
        );
        return {
          entry:
            dataKind === 'derived-reference-graph' ? derivedEntry : ownersEntry,
          ...(ownedTelemetry !== undefined && { telemetry: ownedTelemetry }),
        };
      }

      const graphRoute =
        activeSnapshot.graphRoute ??
        (await runScoped(() =>
          activeSnapshot.preflight.ensureSourceGraphProjectExtensions(),
        ));

      if (dataKind === 'source-knip-plan') {
        const changeVersion = this.#session.changes.version;
        const knipPlanStartUs = govCollector?.now();
        const built = await runScoped(() =>
          buildSourceKnipPlanEntry({
            activeSnapshot,
            baseObservedPaths,
            directoryStamps: this.#sharedDirectoryStamps(),
            graphOnly: graphOnly!,
            entries: preparation?.entries,
            graphRoute,
            root: this.#root,
            workspaceLookup,
            workspacePathIndex,
          }),
        );
        const entry = this.#publishInputs(
          dataKind,
          makeEntry({
            changeVersion,
            payload: built.payload,
            stamps: built.stamps,
          }),
          [],
          {
            durationUs:
              knipPlanStartUs === undefined
                ? 0
                : Math.max(0, govCollector!.now() - knipPlanStartUs),
          },
        );
        return { entry, telemetry: ownedTelemetry };
      }

      // Bind pages to this Source directory. Graph publishes its own validated
      // topology only after complete preparation.
      const graphVersion = ++this.#lastCommitId;
      const changeVersion = this.#session.changes.version;
      const sourceDirectoryStartUs = govCollector?.now();
      const previousSourceInputs = this.#latestData.get(dataKind)?.inputs;
      const built = await runScoped(() =>
        buildSourceDirectory({
          activeSnapshot,
          baseObservedPaths,
          directoryStamps: this.#sharedDirectoryStamps(),
          graphVersion,
          diagnostics: projectRouteDiagnostics(graphRoute),
          graphRoute,
          root: this.#root,
          workspaceLookup,
          workspacePathIndex,
        }),
      );
      const source = this.#sourceBatch();
      const entry = this.#publishInputs(
        dataKind,
        makeEntry({
          changeVersion,
          sourceCheckpoint:
            source?.snapshot === activeSnapshot
              ? source.sourceCheckpoint
              : undefined,
          payload: built.directory,
          stamps: built.stamps,
        }),
        built.slices,
        { durationUs: 0, deferProfileRecord: true },
      );
      const { manifest, byTarget } = built.directory;
      const keep = new Set(
        manifest.projects.map(({ configPath }) => configPath),
      );
      for (const path of this.#sourceProjectFactsCache.keys())
        if (!keep.has(path)) this.#sourceProjectFactsCache.delete(path);
      let retiredMemos = 0;
      for (const [key, memo] of this.#taskMemo) {
        const retired = memo.versions.find(
          ({ target, kind }) =>
            target !== undefined &&
            (kind === 'source-tsconfig-scope'
              ? !entry.inputs!.has(governanceKey(kind, target))
              : !byTarget.has(target)),
        );
        if (retired?.target === undefined) continue;
        this.#taskMemo.delete(key);
        retiredMemos += 1;
        const trace = currentIncrementalTrace();
        if (!trace) continue;
        // The key was issued by governanceKey for this targeted rule.
        const separator = key.indexOf('\0');
        trace.emit({
          kind: 'governance-retirement',
          rule: key.slice(0, separator) as MemoPublication['rule'],
          target: trace.path(retired.target),
          versions: memoVersions(trace, memo.versions),
        });
      }
      this.#recordPublishedProjection(
        dataKind,
        previousSourceInputs,
        entry.inputs!,
        {
          durationUs:
            sourceDirectoryStartUs === undefined
              ? 0
              : Math.max(0, govCollector!.now() - sourceDirectoryStartUs),
          directoryVersionAdvanced: previousSourceInputs !== undefined,
          retiredMemos,
        },
      );
      // Retain the providers only for the command that can request more rows.
      this.#retainPreflight(activeSnapshot.preflight);
      return {
        entry,
        preparation: built.preparation,
        telemetry: ownedTelemetry,
      };
    } catch (error) {
      govCollector?.recordDataStructure({
        kind: dataKind,
        status: 'failed',
        execution: 'failed',
        durationUs:
          ensureStartUs === undefined
            ? 0
            : Math.max(0, govCollector.now() - ensureStartUs),
        failureReason: 'projection-failed',
      });
      if (command?.phase === 'aborted' || command !== this.#command)
        throw error;
      this.#latestData.delete(dataKind);
      throw error;
    } finally {
      if (retainedPreflight !== undefined) {
        this.#releasePreflight(retainedPreflight);
      }
    }
  }

  async #openRuleRead(
    projection: GovernanceProjection,
    request: GovernanceRead & {
      readonly cache?: boolean;
    },
    signal: AbortSignal,
  ): Promise<{ read: RuleRead; telemetry?: DaemonProfileTelemetry }> {
    signal.throwIfAborted();
    if (this.#command && !this.isCommandRunning)
      throw new AnalysisInputDriftError(this.#root);
    if (this.#command?.failure) throw this.#command.failure.error;
    const { checkId, snapshotId } = request;
    const previous = this.#reads.get(projection);
    if (previous?.checkId === checkId) {
      if (
        previous.signal !== signal ||
        previous.snapshotId !== snapshotId ||
        (snapshotId !== undefined && !this.#liveHandles.has(snapshotId))
      ) {
        throw new Error('Mismatched governance read.');
      }
      return { read: previous };
    }

    this.#derivedGraphFastPath.stopIdleWarm();
    if (!this.#command) await this.#prewarm.flush(signal);
    else if (this.#prewarm.status().active) await this.#prewarm.suspend(signal);
    await setImmediate(undefined, { signal });
    if (this.#command && !this.isCommandRunning)
      throw new AnalysisInputDriftError(this.#root);
    const { entry, preparation, telemetry } = await this.#ensureGovernanceData(
      projection,
      signal,
      {
        canBindPrewarm: request.cache && snapshotId === undefined,
        isCacheEnabled: request.cache,
        profile: request.profile,
        snapshotId,
      },
    );
    if (previous?.preparation)
      this.#releasePreflight(previous.preparation.snapshot.preflight);
    const read = {
      checkId,
      snapshotId,
      signal,
      projection,
      entry,
      preparation,
    };
    this.#reads.set(projection, read);
    return { read, telemetry };
  }

  #checkDirectory(
    read: RuleRead,
    graphVersion: number | undefined,
  ): SourceDirectory {
    const directory = read.entry.payload as SourceDirectory;
    if (
      directory.manifest.graphVersion !== graphVersion ||
      this.#latestData.get(read.projection) !== read.entry
    ) {
      throw new Error('Stale source graph version.');
    }
    return directory;
  }

  async #loadSourceRows(
    read: RuleRead,
    directory: SourceDirectory,
    targets: readonly string[],
  ): Promise<FactMetrics> {
    const { entry, preparation, signal } = read;
    const inputs = entry.inputs!;
    const missing = new Map<string, string>();
    for (const target of targets) {
      const project = directory.byTarget.get(target);
      if (!project) throw new Error(`Unknown source graph node ${target}.`);
      if (!inputs.has(governanceKey('source-project-facts', target)))
        missing.set(project.configPath, target);
    }
    const trace = currentIncrementalTrace();
    const govCollector = currentDaemonGovernanceCollector();
    const rowsStartUs = govCollector?.now();
    trace?.emit({
      kind: 'source-rows',
      requested: trace.paths(targets),
      missing: trace.paths(missing.values()),
    });
    if (missing.size === 0) {
      govCollector?.recordSourceFactRead(targets, 0);
      return {
        visited: targets.length,
        collected: 0,
        adopted: 0,
        reused: targets.length,
        collectionUs: 0,
        validationUs: 0,
      };
    }
    if (!preparation) throw new Error('Missing source fact preparation.');
    const command = this.#command;
    const decisions =
      govCollector && new Map<string, 'collected' | 'adopted'>();
    const { rows, metrics, observed } = await withRequestSignal(signal, () =>
      withCheckFileDigests(() =>
        withRawSourceConfigCache(() =>
          this.#session.cache.run(() =>
            collectSourceRows({
              decisions,
              preparation,
              signal,
              targetPaths: new Set(missing.keys()),
              cache: this.#sourceProjectFactsCache,
              snapshotFacts: this.#facts,
              snapshotId: read.snapshotId ?? read.checkId,
            }),
          ),
        ),
      ),
    );
    signal.throwIfAborted();
    if (
      command !== this.#command ||
      command?.phase === 'aborted' ||
      this.#reads.get(read.projection) !== read ||
      this.#hasDerivedHandleMismatch(entry, read.snapshotId) ||
      !areStampsCurrent(entry.stamps)
    )
      throw new AnalysisInputDriftError(this.#root);
    this.#checkDirectory(read, directory.manifest.graphVersion);
    if (missing.keys().some((path) => !rows.has(path)))
      throw new Error('Incomplete source project facts.');
    // Resource resolution runs lazily, after the project batch. Preserve
    // its exact positive and negative probes independently of the importer.
    await this.#session.observeLookups(
      [observed],
      nativeCompilerPathPolicy().key,
      'source',
    );
    for (const file of addObservedParentDirectories(observed, this.#root)) {
      if (!entry.stamps.has(file)) entry.stamps.set(file, statStamp(file));
    }
    for (const [path, target] of missing) {
      const row = rows.get(path)!;
      const previous = this.#sourceProjectFactsCache.get(path);
      const { workspaceVersion } = preparation;
      const packageVersion =
        previous?.digest === row.digest &&
        previous.workspaceVersion === workspaceVersion
          ? previous.packageVersion
          : preparation.packageVersion(row.imports);
      const commitId =
        previous?.digest === row.digest &&
        previous.packageVersion === packageVersion
          ? previous.commitId
          : ++this.#lastCommitId;
      if (govCollector) {
        govCollector.recordSourceFact(
          target,
          decisions!.get(path) ?? 'reused',
          previous === undefined
            ? 'added'
            : commitId === previous.commitId
              ? 'retained'
              : 'modified',
        );
      }
      this.#sourceProjectFactsCache.set(path, {
        ...row,
        commitId,
        workspaceVersion,
        packageVersion,
      });
      inputs.set(governanceKey('source-project-facts', target), {
        kind: 'source-project-facts',
        target,
        commitId,
        dataVersion: sourceFactsVersion(row.digest, packageVersion),
        payload: row.imports,
      });
      trace?.emit({
        kind: 'governance-input',
        input: 'source-project-facts',
        target: trace.path(target),
        source: 'facts',
        commitId,
        previousCommitId: previous?.commitId,
        retained: commitId === previous?.commitId,
        changeVersion: entry.changeVersion,
        generation: this.#session.cache.generation,
      });
    }
    directory.loaded += missing.size;
    // The next receipt must cover the additional physical inputs just read.
    read.validatedAt = undefined;
    if (govCollector !== undefined && rowsStartUs !== undefined) {
      const durationUs = Math.max(0, govCollector.now() - rowsStartUs);
      govCollector.recordSourceFactRead(targets, durationUs, metrics);
    }
    return metrics;
  }

  #releaseRuleReads(): void {
    for (const { preparation } of this.#reads.values()) {
      if (preparation) this.#releasePreflight(preparation.snapshot.preflight);
    }
    this.#reads.clear();
  }

  #setRegions(regions: WorkspaceRegionPathIndex): void {
    const isFirst = this.#regions === undefined;
    this.#regions = regions;
    const command = this.#command;
    if (!isFirst || command?.phase !== 'running') return;
    // The first index can arrive after binding. Include edits observed since
    // admission without copying the journal when a client joins the queue.
    for (const file of this.#session.changes.since(command.startVersion)
      .files) {
      this.#observeRegionChange(file);
      if (!this.isCommandRunning) break;
    }
  }

  #observeRegionChange(file: string): void {
    const command = this.#command;
    if (
      command?.phase !== 'running' ||
      this.#session.changes.version <= command.startVersion ||
      isPathInsideDirectory(
        file,
        path.join(this.#root, LIMINA_ARTIFACT_DIR_NAME),
      ) ||
      (!this.#regions?.isInsideActivatedRegion(file) &&
        !this.#session.isObservedInput(file))
    )
      return;
    // Directory watchers may deliver a previous command's write after the
    // next admission. A later edit to the same path must still cancel.
    const previous = this.#lastExport.get(file);
    if (
      previous &&
      areFileMetadataStampsEqual(previous, readFileMetadataStamp(file, true))
    )
      return;
    this.#abortCommand(command, [path.relative(this.#root, file)]);
  }

  #abortCommand(command: ActiveCommand, files: readonly string[]): void {
    command.phase = 'aborted';
    command.pending.clear();
    const trace = this.#session.changes.trace ?? currentIncrementalTrace();
    trace?.emit({
      kind: 'command-aborted',
      version: this.#session.changes.version,
      files: trace.paths(files.map((file) => path.resolve(this.#root, file))),
    });
    // Watcher callbacks may run outside the command trace. Its detached
    // receipt identities remain with this command until endCommand.
    command.pendingKnipReport = undefined;
    command.notify(files);
  }

  #validateKnipDependencies(command: ActiveCommand): boolean {
    if (!command.knipRead) return true;
    const file = changedKnipDependency(
      command.knipRead.dependencyStamps,
      command.knipRead.retiredProbes,
    );
    if (file === undefined) return true;
    this.#abortCommand(command, [path.relative(this.#root, file)]);
    return false;
  }

  #summarizeBindAnalysis(options: {
    activateOutcome: BatchActivateOutcome | undefined;
    isForced: boolean;
    isNewBind: boolean;
  }): DaemonBindAnalysisSummary {
    const previousCommandVersion = this.#lastCommandBatchVersion;
    const lastBatch =
      options.activateOutcome?.lastBatch ?? this.#prewarm.status().lastBatch;
    if (lastBatch?.status === 'committed') {
      this.#lastCommandBatchVersion = Math.max(
        this.#lastCommandBatchVersion,
        lastBatch.version,
      );
    }
    if (options.isForced) {
      return { durationMs: 0, mode: 'cold' };
    }
    const projectCounts = (batch: typeof lastBatch) => {
      if (batch === undefined) return {};
      const rebuilt = (batch.full ?? 0) + (batch.incremental ?? 0);
      const reused = batch.reused ?? 0;
      const total = rebuilt + reused;
      if (total === 0) return {};
      return {
        rebuiltProjects: rebuilt,
        reusedProjects: reused,
        totalProjects: total,
      };
    };
    const outcome = options.activateOutcome;
    if (outcome !== undefined && outcome.batchesRun > 0) {
      const isCold = options.isNewBind || outcome.wasBaseline;
      return {
        ...(!isCold &&
          outcome.changedFiles > 0 && {
            changedFiles: outcome.changedFiles,
          }),
        durationMs: outcome.durationMs,
        mode: isCold ? 'cold' : 'incremental',
        ...projectCounts(lastBatch),
      };
    }
    if (
      lastBatch !== undefined &&
      lastBatch.status === 'committed' &&
      lastBatch.version > previousCommandVersion
    ) {
      return {
        ...(lastBatch.files > 0 && { changedFiles: lastBatch.files }),
        durationMs: lastBatch.durationMs,
        mode: 'prewarm',
        ...projectCounts(lastBatch),
      };
    }
    const knownProjects = this.#projects?.projects.size;
    return {
      durationMs: 0,
      mode: options.isNewBind ? 'cold' : 'warm',
      ...(knownProjects !== undefined &&
        knownProjects > 0 && {
          rebuiltProjects: 0,
          reusedProjects: knownProjects,
          totalProjects: knownProjects,
        }),
    };
  }

  #admitSelection(selection: WorkspaceSelection): void {
    this.#members = {
      directories: new Set(
        selection.packages.map((member) => member.directory),
      ),
      version: this.#session.changes.version,
      admitted: selection,
    };
  }

  async #refreshWorkspaceMembers(
    config: ResolvedLiminaConfig,
    signal: AbortSignal,
  ) {
    if (!this.#members || config.governanceRoot.kind === 'single-package')
      return;
    let directories: Set<string>;
    try {
      directories = await workspacePackageDirectories(config);
    } catch {
      signal.throwIfAborted();
      // Let normal preparation report discovery errors through the owning
      // task. An incomplete probe cannot qualify any previous result.
      if (this.#members.admitted) {
        this.#session.recordChange(undefined, 'unknown');
        this.#members = {
          directories: this.#members.directories,
          version: this.#session.changes.version,
        };
      }
      return;
    }
    signal.throwIfAborted();
    if (this.#session.reconcileWorkspaceMembers(directories, this.#members))
      this.#members = { directories, version: this.#session.changes.version };
  }

  #publishedInputs() {
    return [
      ...this.#preparedSnapshotCache.values(),
      ...this.#latestData
        .values()
        .filter(
          (entry) => entry.watchGeneration === this.#session.watchGeneration,
        ),
      ...(this.#hardBoundaryCache ? [this.#hardBoundaryCache] : []),
    ];
  }

  async #awaitBinding(
    request: BindWorkspaceRequest,
    signal: AbortSignal,
  ): Promise<BatchActivateOutcome | undefined> {
    const config = this.#boundConfig!;
    const configBuffer = this.#boundConfigBuffer!;
    const analysis = request.analysis;
    if (this.#command?.phase === 'waiting')
      this.#command.profile = analysis?.profile;
    const modules = getBoundConfigModuleSnapshot(config);
    const clientInputs = new Set([config.configPath]);
    const files = modules?.files ?? [];
    const dependencies = modules?.dependencies ?? [];
    for (const file of files) {
      clientInputs.add(file.path);
      if (file.logicalPath) clientInputs.add(file.logicalPath);
    }
    for (const file of dependencies) {
      clientInputs.add(file.path);
      clientInputs.add(file.resolvedPath);
    }
    this.#session.bindWorkspaceInputs(this.#root, clientInputs);
    const trace = currentIncrementalTrace();
    trace?.emit({
      kind: 'workspace-inputs',
      config: trace.path(config.configPath),
      files: trace.paths(clientInputs),
      cache: config.cache !== false,
    });
    await this.#refreshWorkspaceMembers(config, signal);
    this.#session.assertAvailable();
    if (!analysis?.force && this.#canUseStampFastPath()) {
      this.#session.reconcileInputs(this.#publishedInputs());
    }
    let activateOutcome: BatchActivateOutcome | undefined;
    if (
      analysis &&
      !analysis.force &&
      config.cache !== false &&
      isQualifiedConfigHash(this.#boundConfigHash) &&
      effectiveConfigVersion(config) !== undefined &&
      analysis.subscriptionCapabilities.length > 0
    ) {
      try {
        activateOutcome = await this.#prewarm.activate(
          {
            caller: callerIdentity(this.#root),
            needsCallerEnvironment:
              missingCallerEnvironment.getStore() !== undefined,
            configBuffer,
            capabilities: analysis.subscriptionCapabilities,
          },
          signal,
        );
      } catch (error) {
        if (error instanceof CallerEnvironmentRequired)
          requireCallerEnvironment();
        if (
          signal.aborted ||
          !request.deferPreparationFailure ||
          this.#command?.phase !== 'waiting'
        )
          throw error;
        // Deliver the same error to its owning check task so --issues gets
        // the normal failure record. Never retry the failed preparation.
        this.#command.failure = { workspace: !this.#workspaceAdmitted, error };
      }
    } else if (analysis && (this.#prewarm.status().active || analysis.force)) {
      await this.#prewarm.reset(true);
    } else if (this.#prewarm.status().active) {
      await this.#prewarm.suspend(signal);
    }
    signal.throwIfAborted();
    this.#prewarm.reportBackground(
      activateOutcome === undefined ? 'retain' : 'consume',
    );
    const command = this.#command;
    if (command?.phase !== 'waiting') {
      return activateOutcome;
    }

    this.#session.admitInputs(this.#publishedInputs());
    command.startVersion = this.#session.changes.version;
    command.phase = 'running';
    return activateOutcome;
  }

  // runSerializedCommand owns the permit. Watcher callbacks and beginFinish
  // run synchronously on the same event loop, so exactly one wins the cutoff.
  admitCommand(notify: ActiveCommand['notify'], isWaiting = false): void {
    this.#prewarm.setCommandActive(true);
    this.#releaseRuleReads();
    this.#command = {
      startVersion: this.#session.changes.version,
      notify,
      pending: new Map(),
      issued: new Map(),
      phase: isWaiting ? 'waiting' : 'running',
    };
  }

  get isCommandWaiting(): boolean {
    return this.#command?.phase === 'waiting';
  }

  get isCommandRunning(): boolean {
    return this.#command?.phase === 'running';
  }

  beginFinish(): boolean {
    const command = this.#command;
    if (command?.phase !== 'running') return false;
    // Fully reused checks send no report. Their inputs must still be current
    // at the same publication cutoff as packages that actually ran.
    if (!this.#validateKnipDependencies(command)) return false;
    // A registration error may still publish its diagnostic.
    // No success receipt can cross a gap known at the cutoff.
    if (this.#session.isDegraded) {
      command.pending.clear();
      discardMemoTrace(command, 'degraded');
      command.pendingKnipReport = undefined;
    }
    command.phase = 'finishing';
    return true;
  }

  endCommand(isPublished: boolean, exportPaths?: readonly string[]): void {
    const command = this.#command;
    this.#command = undefined;
    this.#session.endCommand();
    this.#prewarm.setCommandActive(false);
    this.#releaseRuleReads();
    if (!isPublished || command?.phase !== 'finishing') {
      if (command)
        discardMemoTrace(
          command,
          command.phase === 'aborted'
            ? 'aborted'
            : isPublished
              ? 'unfinished'
              : 'unpublished',
        );
      return;
    }
    if (exportPaths) {
      this.#lastExport.clear();
      for (const file of exportPaths) {
        const stamp = readFileMetadataStamp(file, true);
        if (stamp.exists)
          this.#lastExport.set(normalizeAbsolutePath(file), stamp);
      }
    }
    if (command.pendingKnipReport) {
      this.#knipGovernance.commitReport(command.pendingKnipReport);
      const trace = currentIncrementalTrace();
      trace?.emit({
        kind: 'knip-publication',
        completed: trace.paths(
          command.pendingKnipReport.completed.map(
            (entry) => entry.packageDirectory,
          ),
        ),
        cacheRefreshed: trace.paths(command.pendingKnipReport.cacheRefreshed),
      });
    }
    for (const [task, entry] of command.pending) {
      if (entry === null) this.#taskMemo.delete(task);
      else this.#taskMemo.set(task, entry);
      const receipt = command.pendingTrace?.get(task);
      if (receipt)
        currentIncrementalTrace()?.emit({
          kind: 'memo-publication',
          ...receipt,
          action: entry === null ? 'evict' : 'write',
          reason: 'published',
        });
    }
  }

  setActiveClients(count: number): void {
    this.#activeClients = count;
    if (count === 0) this.#releaseRuleReads();
    this.#prewarm.setActiveClients(count);
    if (count > 0) {
      this.#derivedGraphFastPath.stopIdleWarm();
    } else {
      this.#scheduleDerivedGraphTextWarm();
    }
  }

  onWorkspaceInvalidated(file: string | undefined): void {
    // A failed exact-input handle may live outside the source region. Its
    // directory is not itself a file role, but coverage is already broken.
    if (file !== undefined && !this.#session.isDegraded)
      this.#observeRegionChange(file);
    else if (this.#command?.phase === 'running')
      this.#abortCommand(this.#command, []);
    this.#derivedGraphFastPath.stopIdleWarm();
    this.#prewarm.invalidate();
  }

  close(): void {
    this.#prewarm.close();
    this.endCommand(false);
    this.#regions = undefined;
    this.#members = undefined;
    this.#directoryListings = undefined;
    this.#lastExport.clear();
    this.#derivedGraphFastPath.clear();
    this.#taskMemo.clear();
    this.#knipGovernance.resetAll(this.#session.changes.version);
    this.#latestData.clear();
    this.#directoryStamps.clear();
    this.#directoryStampsVersion = undefined;
    this.#sourceProjectFactsCache.clear();
    this.#hardBoundaryCache = undefined;
    this.#projects = undefined;
    this.#missedChange = undefined;
    this.#boundConfigBuffer = undefined;
    this.#proofBaseline = undefined;
    this.#sourceQueries = undefined;
    this.#runtimeQueries = undefined;
    this.#clearSnapshotCaches();
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId);
    }
  }

  async validateWorkspace(signal: AbortSignal): Promise<void> {
    const failure = this.#command?.failure;
    if (failure?.workspace) throw failure.error;
    if (failure) return;
    this.#derivedGraphFastPath.stopIdleWarm();
    if (!this.#command) await this.#prewarm.flush(signal);
    else if (this.#prewarm.status().active) await this.#prewarm.suspend(signal);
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
    const { graph, preflight, materialized } = handle.snapshot;
    const derived = this.#latestData.get('derived-reference-graph');
    const outcome = await withRequestSignal(signal, () =>
      materializePreparedGraphArtifacts(
        preflight.artifactNamespace,
        graph,
        preflight.run.metrics,
        materialized,
      ),
    );
    signal.throwIfAborted();
    if (outcome === 'needs-replan') {
      this.#evictCachedSnapshotsForPreflight(preflight);
      return { kind: 'needs-replan' };
    }
    if (
      graph.purpose === 'complete' &&
      !handle.snapshot.hasSvelteCheckProjects &&
      !graph.auxiliaryArtifacts?.length &&
      graph.artifactPlan.baseRevision !== graph.artifactPlan.desiredRevision
    ) {
      handle.snapshot.materialized = true;
      const prepared = this.#preparedSnapshotCache.get('complete');
      // Never restat to bless a later external edit. These are the stable
      // stamps bracketing the verified byte read under the writer lease.
      if (
        !materialized &&
        !handle.aborted &&
        outcome.plan === graph.artifactPlan &&
        outcome.verified &&
        derived?.stagedWrites &&
        isPreparedSnapshot(prepared) &&
        prepared.snapshot === handle.snapshot &&
        prepared.stagedWrites === derived.stagedWrites &&
        derived === this.#latestData.get('derived-reference-graph') &&
        derived.watchGeneration === this.#session.watchGeneration &&
        derived.changeVersion === this.#session.changes.version
      ) {
        const { paths, stamps } = outcome.verified;
        for (const [index, path] of paths.entries()) {
          const file = normalizeAbsolutePath(path);
          if (derived.stagedWrites.has(file) && derived.stamps.has(file))
            derived.stamps.set(file, `f:${stamps[index]}`);
        }
      }
    }
    return {
      changed: !materialized && graph.changed,
      desiredRevision: graph.artifactPlan.desiredRevision,
      kind: 'materialized',
    };
  }

  restartBinding(): BindWorkspaceRequest | undefined {
    const binding = this.#prewarm.binding;
    const configHash = this.#boundConfigHash;
    if (
      !binding ||
      binding.needsCallerEnvironment ||
      !isQualifiedConfigHash(configHash) ||
      !this.#monitor ||
      !this.#boundConfigBuffer?.equals(binding.configBuffer)
    )
      return undefined;
    return {
      rootDir: this.#root,
      configHash,
      config: binding.configBuffer,
      restartClosure: this.#monitor.configClosureVersion(),
      analysis: {
        force: false,
        profile: false,
        subscriptionCapabilities: binding.capabilities,
      },
    };
  }

  async bindWorkspace(
    request: BindWorkspaceRequest,
    signal: AbortSignal,
  ): Promise<BindWorkspaceResponse> {
    signal.throwIfAborted();
    if (
      normalizeAbsolutePath(endpoint(request.rootDir, false).root) !==
      this.#canonicalRoot
    ) {
      throw new Error('Invalid workspace root for daemon bind request.');
    }
    if (
      request.restartClosure !== undefined &&
      this.#boundConfigHash !== undefined
    )
      throw new Error('Another client already bound this daemon.');
    this.#releaseRuleReads();
    if (
      this.#boundConfigHash === request.configHash &&
      !request.analysis?.force
    ) {
      const previous = this.#boundConfigBuffer!;
      if (!previous.equals(request.config)) {
        const buffer = Buffer.from(request.config);
        const config = receiveConfig(buffer);
        if (
          !isQualifiedConfigHash(request.configHash) ||
          !hasSameConfigInputs(this.#boundConfig!, config)
        ) {
          throw new Error(
            'Configuration transfer does not match the bound configuration.',
          );
        }
        if (this.#prewarm.status().active) await this.#prewarm.suspend(signal);
        signal.throwIfAborted();
        this.#prewarm.refreshConfig(previous, buffer);
        this.#boundConfig = config;
        this.#boundConfigBuffer = buffer;
      }
      this.#monitor?.refreshConfigClosure();
      const activateOutcome = await this.#awaitBinding(request, signal);
      const analysis = this.#summarizeBindAnalysis({
        activateOutcome,
        isForced: false,
        isNewBind: false,
      });
      currentDaemonGovernanceCollector()?.recordBind({
        bindMode: analysis.mode,
        batchAnalysisRequested: request.analysis !== undefined,
        batchConsumed: activateOutcome !== undefined,
        cacheEnabled: this.#boundConfig?.cache !== false,
        forced: false,
        reset: false,
        ...(this.#command?.failure && {
          deferredFailure: this.#command.failure.workspace
            ? 'workspace-validation'
            : 'batch-preparation',
        }),
        snapshotConfigs: this.#projects?.projects.keys(),
        totalProjects: analysis.totalProjects,
        reusedProjects: analysis.reusedProjects,
      });
      return {
        analysis,
        configHash: request.configHash,
        reset: false,
        ...(this.#command?.batchTelemetry !== undefined && {
          telemetry: this.#command.batchTelemetry,
        }),
      };
    }
    const isReset = this.#boundConfigHash !== undefined;
    await this.#prewarm.reset();
    signal.throwIfAborted();
    for (const snapshotId of this.#liveHandles.keys()) {
      this.releaseSnapshot(snapshotId, true);
    }
    this.#derivedGraphFastPath.clear();
    this.#taskMemo.clear();
    this.#knipGovernance.resetAll(this.#session.changes.version);
    // A policy edit resets all published projections. Keep only a comparison
    // baseline. The next Proof rebuilds discovery on the current tree and
    // independently revalidates every compiler read before using it.
    const proof = this.#latestData.get('proof-coverage');
    const proofDirectories = this.#directoryHistory(proof);
    this.#latestData.clear();
    this.#directoryStamps.clear();
    this.#directoryStampsVersion = undefined;
    this.#sourceProjectFactsCache.clear();
    this.#hardBoundaryCache = undefined;
    this.#projects = undefined;
    this.#missedChange = undefined;
    // A rebind retires every graph. Only independent compiler reads can be
    // offered to the next Source request, after it validates its own inputs.
    const previous =
      this.#preparedSnapshotCache.get('source')?.snapshot ??
      this.#preparedSnapshotCache.get('complete')?.snapshot;
    this.#sourceQueries =
      request.analysis?.subscriptionCapabilities.includes('source:check') &&
      !request.analysis.force &&
      previous?.capabilities.includes('source:check')
        ? projectSourceQueries(
            previous.config,
            previous.preflight.getAnalysisCache()?.cache,
          )
        : undefined;
    this.#runtimeQueries = undefined;
    this.#clearSnapshotCaches();
    this.#regions = undefined;
    this.#members = undefined;
    this.#directoryListings = undefined;
    this.#lastExport.clear();
    if (isReset) {
      this.#command?.issued.clear();
      this.#command?.pending.clear();
      if (this.#command) discardMemoTrace(this.#command, 'config-reset');
      this.#session.resetForConfigChange({
        isForced: Boolean(request.analysis?.force),
      });
      this.#configResets++;
    }
    // The synchronous reset records a synthetic unknown change. Reject
    // earlier history loss above, then check each name set against current
    // directory identity and any further changes from this point onward.
    this.#proofBaseline = proof && {
      changeVersion: this.#session.changes.version,
      proofMembership: proof.proofMembership,
      proofDirectories,
    };
    const configBuffer = Buffer.from(request.config);
    const config = receiveConfig(configBuffer);
    this.#boundConfigHash = request.configHash;
    this.#boundConfig = config;
    this.#boundConfigBuffer = configBuffer;
    this.#monitor?.syncConfigClosure(
      config,
      getBoundConfigModuleSnapshot(config),
    );
    if (
      request.restartClosure !== undefined &&
      this.#monitor?.configClosureVersion() !== request.restartClosure
    ) {
      this.#boundConfigHash = undefined;
      this.#boundConfigBuffer = undefined;
      this.#boundConfig = undefined;
      throw new Error(
        'Configuration changed while restarting. Run limina check to reload it.',
      );
    }
    let activateOutcome: BatchActivateOutcome | undefined;
    try {
      activateOutcome = await this.#awaitBinding(request, signal);
    } finally {
      this.#sourceQueries = undefined;
    }
    const analysis = this.#summarizeBindAnalysis({
      activateOutcome,
      isForced: request.analysis?.force === true,
      isNewBind: true,
    });
    currentDaemonGovernanceCollector()?.recordBind({
      bindMode: analysis.mode,
      batchAnalysisRequested: request.analysis !== undefined,
      batchConsumed: activateOutcome !== undefined,
      cacheEnabled: this.#boundConfig?.cache !== false,
      forced: request.analysis?.force === true,
      reset: isReset,
      ...(this.#command?.failure && {
        deferredFailure: this.#command.failure.workspace
          ? 'workspace-validation'
          : 'batch-preparation',
      }),
      totalProjects: analysis.totalProjects,
      reusedProjects: analysis.reusedProjects,
    });
    return {
      analysis,
      configHash: request.configHash,
      reset: isReset,
      ...(this.#command?.batchTelemetry !== undefined && {
        telemetry: this.#command.batchTelemetry,
      }),
    };
  }

  async readGovernanceData(
    request: ReadGovernanceDataRequest,
    signal: AbortSignal,
  ): Promise<ReadGovernanceDataResponse> {
    if (request.kind === 'region-file-owners') {
      const { read, telemetry } = await this.#openRuleRead(
        request.kind,
        request,
        signal,
      );
      return { payload: read.entry.payload as RegionFileOwnersData, telemetry };
    }
    if (
      !request.checkId ||
      (request.kind !== 'source-projects-manifest' &&
        this.#reads.get('source-projects-manifest')?.checkId !==
          request.checkId)
    ) {
      throw new Error('Unknown source read.');
    }
    const { read, telemetry } = await this.#openRuleRead(
      'source-projects-manifest',
      request,
      signal,
    );
    if (request.kind === 'source-projects-manifest') {
      return {
        payload: (read.entry.payload as SourceDirectory).manifest,
        telemetry,
      };
    }
    const directory = this.#checkDirectory(read, request.graphVersion);
    if (request.kind === 'source-knip-packages') {
      if (!this.#boundConfig || !isSourceKnipEnabled(this.#boundConfig))
        throw new Error('Knip is disabled.');
      const knip = await this.#openRuleRead(
        'source-knip-plan',
        request,
        signal,
      );
      // A second Source step must not replace the first step's observations
      // while its successful report is still waiting for publication.
      if (this.#command && !this.#validateKnipDependencies(this.#command))
        throw new AnalysisInputDriftError(this.#root);
      const registry = knip.read.entry.payload as SourceKnipRegistry;
      const canCache =
        request.cache &&
        this.#boundConfig.cache !== false &&
        this.#canUseStampFastPath() &&
        (!knip.read.entry.usedCallerEnvironment ||
          missingCallerEnvironment.getStore() === undefined);
      if (!canCache) {
        this.#knipGovernance.resetAll(this.#session.changes.version);
      }
      const knipCollector = currentDaemonGovernanceCollector();
      const knipSelectStartUs = knipCollector?.now();
      this.#knipGovernance.syncBeforeQuery({
        config: this.#boundConfig,
        currentStamps: knip.read.entry.stamps,
        missingProbeOwners: registry.missingProbeOwners,
        isDegraded: this.#session.isDegraded,
        journal: this.#session.changes,
        packageFingerprints: registry.byDirectory,
        pathIndex: registry.pathIndex,
        sourceConfigPaths: registry.sourceConfigPaths,
      });
      const configFindings: SourceFinding[] = [];
      const knipWorkspaceConfigs = collectSourceKnipWorkspaceConfigs({
        config: this.#boundConfig,
        findings: configFindings,
        workspaceContext: registry.workspaceContext,
      });
      const rootKnipConfig = loadRootKnipConfig({
        config: this.#boundConfig,
        findings: configFindings,
      });
      const hasConfigErrors =
        configFindings.length > 0 ||
        registry.generatedKnipDiagnostics.length > 0;
      const targets = hasConfigErrors
        ? []
        : selectRequiredKnipTargets({
            config: this.#boundConfig,
            declarations: registry.workspaceDependencyDeclarations,
            knipWorkspaceConfigs,
            ownerModuleSets: registry.ownerModuleSets,
            rootKnipConfig,
            workspaceContext: registry.workspaceContext,
            workspacePackages: registry.workspacePackages,
          });
      const selection = this.#knipGovernance.selectPendingPackages({
        canCache,
        targets,
      });
      if (knipCollector !== undefined && knipSelectStartUs !== undefined) {
        knipCollector.recordDataStructure({
          kind: 'source-knip-plan',
          status: 'reused',
          execution: 'reused',
          durationUs: 0,
          knipSelection: {
            pending: selection.pendingPackages.length,
            reused: selection.reusedPackages,
            total: selection.totalTargets,
            durationUs: Math.max(0, knipCollector.now() - knipSelectStartUs),
          },
        });
      }
      if (this.#command) {
        this.#command.knipRead = {
          cacheableTargetDirectories: new Set(
            targets
              .filter((target) => target.cacheEnabled)
              .map((target) => normalizeAbsolutePath(target.directory)),
          ),
          checkId: request.checkId,
          dependencyStamps: selection.dependencyStamps,
          retiredProbes: selection.retiredProbes,
          graphVersion: request.graphVersion,
          read: knip.read,
          targetDirectories: new Set(
            targets.map((target) => normalizeAbsolutePath(target.directory)),
          ),
        };
      }
      const rootDirectory = normalizeAbsolutePath(
        this.#boundConfig.governanceRoot.rootDir,
      );
      // A package without a Knip target has no previous success that can
      // vouch for the client's entry and ignoreFiles settings.
      const unselectedPackageDirectories = new Set(registry.byDirectory.keys());
      for (const target of targets)
        unselectedPackageDirectories.delete(target.directory);
      const payload: SourceKnipPackagesData = {
        generatedKnipDiagnostics: registry.generatedKnipDiagnostics,
        hasCacheDependencies:
          selection.dependencyStamps.size > 0 ||
          selection.retiredProbes.length > 0,
        pendingPackages: selection.pendingPackages,
        reusedChecks: selection.reusedChecks,
        reusedPackages: selection.reusedPackages,
        rootHasSourceModules:
          registry.byDirectory.get(rootDirectory)?.ownerModuleSet !== undefined,
        totalTargets: selection.totalTargets,
        unselectedPackageDirectories,
        workspaceContext: registry.workspaceContext,
        workspaceDependencyDeclarations:
          registry.workspaceDependencyDeclarations,
        workspacePackages: registry.workspacePackages,
      };
      return { payload, telemetry: knip.telemetry };
    }
    if (
      request.kind === 'source-knip-package-files' ||
      request.kind === 'source-knip-package-files-batch'
    ) {
      if (!this.#boundConfig || !isSourceKnipEnabled(this.#boundConfig))
        throw new Error('Knip is disabled.');
      const knipRead = this.#reads.get('source-knip-plan');
      if (
        !knipRead ||
        knipRead.checkId !== request.checkId ||
        this.#latestData.get('source-knip-plan') !== knipRead.entry
      ) {
        throw new Error('Unknown Knip governance read.');
      }
      const registry = knipRead.entry.payload as SourceKnipRegistry;
      const readPackageFiles = (
        rawDirectory: string,
      ): SourceKnipPackageFilesData => {
        const packageDirectory = normalizeAbsolutePath(rawDirectory);
        const entry = registry.byDirectory.get(packageDirectory);
        if (entry === undefined) {
          throw new Error(
            `Unknown Knip workspace package: ${packageDirectory}.`,
          );
        }
        return {
          generatedFiles: entry.generatedFiles,
          ...(entry.generatedKnipConfig !== undefined && {
            generatedKnipConfig: entry.generatedKnipConfig,
          }),
          ...(entry.ownerModuleSet !== undefined && {
            ownerModuleSet: entry.ownerModuleSet,
          }),
          packageDirectory: entry.packageDirectory,
        };
      };
      if (request.kind === 'source-knip-package-files') {
        return { payload: readPackageFiles(request.packageDirectory) };
      }
      if (
        request.packageDirectories.length === 0 ||
        request.packageDirectories.length > sourcePageSize
      ) {
        throw new Error('Invalid Knip package batch.');
      }
      const seen = new Set<string>();
      const packages: SourceKnipPackageFilesData[] = [];
      for (const rawDirectory of request.packageDirectories) {
        const normalized = normalizeAbsolutePath(rawDirectory);
        if (seen.has(normalized)) {
          throw new Error('Invalid Knip package batch.');
        }
        seen.add(normalized);
        packages.push(readPackageFiles(normalized));
      }
      const payload: SourceKnipPackageFilesBatchData = { packages };
      return { payload };
    }
    const inputs = read.entry.inputs!;
    if (request.kind === 'source-import-policy') {
      return {
        payload: inputs.get('source-import-policy')!
          .payload as SourceImportPolicyData,
      };
    }
    const { targets, includeImports } = request;
    if (
      new Set(targets).size !== targets.length ||
      (includeImports && targets.length > sourcePageSize)
    )
      throw new Error('Invalid source fact page.');
    const metrics = await this.#loadSourceRows(read, directory, targets);
    return {
      payload: {
        rows: includeImports
          ? targets.map((target) => {
              const data = inputs.get(
                governanceKey('source-project-facts', target),
              )!;
              return {
                target,
                factsDigest: data.dataVersion,
                imports: data.payload as CachedSourceProjectFacts['imports'],
              };
            })
          : [],
      },
      telemetry:
        !includeImports && request.profile
          ? mergeProfileTelemetry(
              telemetry,
              sourceFactMetricsToTelemetry(metrics),
            )
          : telemetry,
    };
  }

  async requestGovernanceTask(
    request: RequestGovernanceTask,
    signal: AbortSignal,
  ): Promise<RequestGovernanceTaskResponse> {
    const trace = currentIncrementalTrace();
    const started = trace?.now();
    let stage: Extract<MemoTraceEvent, { kind: 'memo-error' }>['stage'] =
      'subscription';
    try {
      validateSubscription(request);
      const { taskId, subtaskId, target, requestId } = request;
      const command = this.#command;
      stage = 'duplicate';
      if (command?.issued.has(requestId))
        throw new Error('Duplicate governance request ID.');
      const projection =
        taskId === 'graph:check'
          ? 'derived-reference-graph'
          : taskId === 'proof:check'
            ? 'proof-coverage'
            : 'source-projects-manifest';
      if (taskId === 'source:check') {
        stage = 'source-read';
        const source = this.#reads.get('source-projects-manifest');
        if (
          !source ||
          source.checkId !== request.checkId ||
          source.snapshotId !== request.snapshotId
        )
          throw new Error('Unknown source read.');
        stage = 'source-version';
        this.#checkDirectory(source, request.graphVersion);
      }
      stage = 'open-read';
      const { read, telemetry } = await this.#openRuleRead(
        projection,
        request,
        signal,
      );
      const { entry } = read;
      if (
        subtaskId === 'source:import-authority' &&
        !entry.inputs!.has(governanceKey('source-project-facts', target))
      ) {
        stage = 'load-facts';
        await this.#loadSourceRows(read, entry.payload as SourceDirectory, [
          target!,
        ]);
      }
      stage = 'command';
      signal.throwIfAborted();
      if (command !== this.#command || command?.phase === 'aborted')
        throw new AnalysisInputDriftError(this.#root);
      stage = 'inputs';
      const inputs = request.dependencies.map((kind) => {
        const key = governanceKey(
          kind,
          isTargetedDependency(kind) ? target : undefined,
        );
        const input = entry.inputs?.get(key);
        if (!input)
          throw new Error(`Unknown governance input ${kind} for ${target}.`);
        return input;
      });
      const versions = inputs
        .map(({ kind, target: scope, commitId }) => ({
          kind,
          target: scope,
          commitId,
        }))
        .sort((a, b) => compareCodeUnits(a.kind, b.kind));
      const primaryKind =
        subtaskId === 'source:import-authority'
          ? 'source-project-facts'
          : ruleDependencies[subtaskId][0];
      const primary = inputs.find((input) => input.kind === primaryKind)!;
      const lookupStarted = trace?.now();
      const key = governanceKey(subtaskId, target);
      const memo = this.#taskMemo.get(key);
      const isCacheEnabled =
        request.cache && this.#boundConfig?.cache !== false;
      const canUseStamps = isCacheEnabled && this.#canUseStampFastPath();
      const canCache =
        canUseStamps &&
        (!entry.usedCallerEnvironment ||
          missingCallerEnvironment.getStore() === undefined);
      const hasMatchingPolicy =
        canCache &&
        memo !== undefined &&
        memo.policyDigest === request.policyDigest;
      const isHit =
        hasMatchingPolicy && haveSameVersions(memo.versions, versions);
      const lookupUs = trace?.elapsed(lookupStarted);
      const shared = {
        dataVersion: primary.dataVersion,
        versions,
        telemetry: request.profile
          ? mergeProfileTelemetry(telemetry, [
              {
                key: `governance.${subtaskId.replace(':', '.')}.hit`,
                scope: ['invocation'],
                unit: 'calls',
                value: Number(isHit),
              },
            ])
          : telemetry,
      };
      let response: RequestGovernanceTaskResponse;
      if (isHit) {
        command?.issued.set(requestId, null);
        response = { ...shared, kind: 'skip', summary: memo.summary };
      } else {
        command?.issued.set(requestId, { read, request, versions });
        // Imports and shared policy are paged independently of the decision.
        response =
          subtaskId === 'source:import-authority'
            ? { ...shared, kind: 'execute' }
            : {
                ...shared,
                kind: 'execute',
                ...(request.clientHasVersion === primary.dataVersion
                  ? { reuseClientData: true }
                  : { payload: primary.payload }),
              };
      }
      const durationUs = trace?.elapsed(started);
      const identity = trace && memoIdentity(trace, request);
      if (trace && identity) {
        let reason: Extract<MemoTraceEvent, { kind: 'memo' }>['reason'];
        if (!request.cache) reason = 'request-disabled';
        else if (!isCacheEnabled) reason = 'config-disabled';
        else if (!canUseStamps)
          reason = this.#session.isDegraded ? 'degraded' : 'unqualified-config';
        else if (!canCache) reason = 'caller-environment';
        else if (!memo) reason = 'absent';
        else if (hasMatchingPolicy) reason = isHit ? 'same' : 'inputs';
        else reason = 'policy';
        trace.emit({
          kind: 'memo',
          ...identity,
          decision: response.kind,
          reason,
          versions: memoVersions(trace, versions),
          previous: memo && memoVersions(trace, memo.versions),
          policy:
            typeof request.policyDigest === 'string'
              ? trace.key(request.policyDigest)
              : undefined,
          previousPolicy:
            typeof memo?.policyDigest === 'string'
              ? trace.key(memo.policyDigest)
              : undefined,
          dataVersion: trace.key(primary.dataVersion),
          clientHasPrimary: request.clientHasVersion === primary.dataVersion,
          payload:
            response.kind === 'skip'
              ? 'summary'
              : response.reuseClientData
                ? 'reuse'
                : subtaskId === 'source:import-authority'
                  ? 'paged'
                  : 'send',
          generation: this.#session.cache.generation,
          changeVersion: entry.changeVersion,
          journal: this.#session.changes.version,
          producer:
            entry.producerReceiptIdentity === undefined
              ? undefined
              : trace.key(entry.producerReceiptIdentity),
          revision:
            entry.desiredRevision === undefined
              ? undefined
              : trace.key(entry.desiredRevision),
          lookupUs: lookupUs!,
          durationUs: durationUs!,
        });
      }
      return response;
    } catch (error) {
      const identity = trace && request && memoIdentity(trace, request);
      if (trace && identity)
        trace.emit({
          kind: 'memo-error',
          ...identity,
          stage,
          durationUs: trace.elapsed(started),
        });
      throw error;
    }
  }

  reportGovernanceTask(report: ReportGovernanceTask): boolean {
    const command = this.#command;
    if (command?.phase !== 'running') {
      traceMemoRejection(report, 'not-running');
      return false;
    }
    const issued = command.issued.get(report.requestId);
    if (!issued) {
      traceMemoRejection(
        report,
        issued === null ? 'closed-request' : 'unknown-request',
      );
      return false;
    }
    const { request, versions, read } = issued;
    const { entry, projection } = read;
    if (read.signal.aborted) {
      traceMemoRejection(report, 'aborted', request);
      return false;
    }
    if (this.#reads.get(projection) !== read) {
      traceMemoRejection(report, 'replaced-read', request);
      return false;
    }
    if (report.taskId !== request.taskId) {
      traceMemoRejection(report, 'task', request);
      return false;
    }
    if (report.subtaskId !== request.subtaskId) {
      traceMemoRejection(report, 'rule', request);
      return false;
    }
    if (report.target !== request.target) {
      traceMemoRejection(report, 'target', request);
      return false;
    }
    if (!haveSameVersions(versions, report.versions)) {
      traceMemoRejection(report, 'versions', request);
      return false;
    }
    if (this.#hasDerivedHandleMismatch(entry, read.snapshotId)) {
      traceMemoRejection(report, 'snapshot', request);
      return false;
    }
    command.issued.set(report.requestId, null);
    const key = governanceKey(report.subtaskId, report.target);
    if (report.status === 'error') {
      const pending = command.pending.get(key);
      const remove = pending && haveSameVersions(pending.versions, versions);
      if (remove) command.pending.delete(key);
      const previous = this.#taskMemo.get(key);
      const evict = previous && haveSameVersions(previous.versions, versions);
      if (evict) command.pending.set(key, null);
      traceAcceptedReport(
        command,
        report,
        key,
        versions,
        evict ? 'evict' : remove ? 'remove' : 'unchanged',
      );
      return true;
    }
    if (report.status !== 'ok') {
      traceMemoRejection(report, 'status', request);
      return false;
    }
    if (!request.cache) {
      traceMemoRejection(report, 'request-disabled', request);
      return false;
    }
    if (this.#boundConfig?.cache === false) {
      traceMemoRejection(report, 'config-disabled', request);
      return false;
    }
    if (this.#session.isDegraded) {
      traceMemoRejection(report, 'degraded', request);
      return false;
    }
    if (!hasRuleSummary(report.subtaskId, report.summary)) {
      traceMemoRejection(report, 'summary', request);
      return false;
    }
    if (
      projection === 'derived-reference-graph' &&
      report.summary.projects !==
        (entry.payload as DerivedReferenceGraphData).nodes.length
    ) {
      traceMemoRejection(report, 'project-count', request);
      return false;
    }
    if (this.#latestData.get(projection) !== entry) {
      traceMemoRejection(report, 'replaced-entry', request);
      return false;
    }
    if (read.validatedAt === undefined) {
      if (
        !this.#isCachedGovernanceDataReusable(
          projection,
          entry,
          read.snapshotId,
          'receipt',
          request,
        )
      ) {
        if (projection === 'derived-reference-graph')
          this.#prewarm.forgetPreparedCoverage();
        traceMemoRejection(report, 'stale-inputs', request);
        return false;
      }
      read.validatedAt = this.#session.changes.version;
    }
    if (read.validatedAt !== this.#session.changes.version) {
      traceMemoRejection(report, 'journal', request);
      return false;
    }
    command.pending.set(key, {
      versions,
      summary: report.summary,
      policyDigest: request.policyDigest,
    });
    traceAcceptedReport(command, report, key, versions, 'write');
    return true;
  }

  reportKnipPackages(report: ReportKnipPackagesRequest): boolean {
    const command = this.#command;
    if (command?.phase !== 'running') return false;
    const { knipRead } = command;
    if (
      !knipRead ||
      this.#boundConfig?.cache === false ||
      this.#session.isDegraded ||
      knipRead.checkId !== report.checkId ||
      knipRead.graphVersion !== report.graphVersion ||
      knipRead.read.signal.aborted ||
      !Array.isArray(report.completed) ||
      !Array.isArray(report.cacheRefreshed) ||
      this.#reads.get('source-knip-plan') !== knipRead.read ||
      this.#latestData.get('source-knip-plan') !== knipRead.read.entry ||
      this.#hasDerivedHandleMismatch(
        knipRead.read.entry,
        knipRead.read.snapshotId,
      ) ||
      report.completed.some(
        (entry) =>
          typeof entry.packageDirectory !== 'string' ||
          !knipRead.targetDirectories.has(
            normalizeAbsolutePath(entry.packageDirectory),
          ) ||
          !Number.isSafeInteger(entry.checks) ||
          entry.checks < 0,
      ) ||
      report.cacheRefreshed.some(
        (directory) =>
          typeof directory !== 'string' ||
          !knipRead.targetDirectories.has(normalizeAbsolutePath(directory)),
      ) ||
      !this.#validateKnipDependencies(command)
    ) {
      return false;
    }
    if (knipRead.read.validatedAt === undefined) {
      if (
        !this.#isCachedGovernanceDataReusable(
          knipRead.read.projection,
          knipRead.read.entry,
          knipRead.read.snapshotId,
          'receipt',
        )
      ) {
        return false;
      }
      knipRead.read.validatedAt = this.#session.changes.version;
    }
    if (knipRead.read.validatedAt !== this.#session.changes.version) {
      return false;
    }
    command.pendingKnipReport = {
      cacheRefreshed: report.cacheRefreshed
        .map((directory) => normalizeAbsolutePath(directory))
        .filter((directory) =>
          knipRead.cacheableTargetDirectories.has(directory),
        ),
      completed: report.completed
        .map((entry) => ({
          checks: entry.checks,
          packageDirectory: normalizeAbsolutePath(entry.packageDirectory),
        }))
        .filter((entry) =>
          knipRead.cacheableTargetDirectories.has(entry.packageDirectory),
        ),
    };
    return true;
  }

  status(): {
    activeHandles: number;
    boundConfigHash: string | undefined;
    configResets: number;
    derivedGraphFastPath: ReturnType<DerivedGraphFastPath['status']>;
    governance: Record<string, number>;
    prewarm: ReturnType<BatchScheduler['status']>;
    taskMemoSize: number;
  } {
    return {
      activeHandles: this.#liveHandles.size,
      boundConfigHash: this.#boundConfigHash,
      configResets: this.#configResets,
      derivedGraphFastPath: this.#derivedGraphFastPath.status(),
      governance: this.#facts.status(),
      prewarm: this.#prewarm.status(),
      taskMemoSize: this.#taskMemo.size,
    };
  }

  async prepare(
    request: PrepareRequest,
    signal: AbortSignal,
  ): Promise<PrepareResponse> {
    const command = this.#command;
    const firstGraphBatch = takeFirstGraphBatch(command);
    this.#derivedGraphFastPath.stopIdleWarm();
    if (this.#command?.failure) throw this.#command.failure.error;
    const capabilities = request.subscriptionCapabilities;
    if (
      capabilities.length === 0 ||
      (request.needGraphExport !== undefined &&
        !capabilities.includes('dependency-graph'))
    )
      throw new Error('Missing analysis subscription.');
    signal.throwIfAborted();
    const configBuffer = Buffer.from(request.config);
    const config = receiveConfig(configBuffer);
    if (
      normalizeAbsolutePath(endpoint(config.rootDir, false).root) !==
      this.#canonicalRoot
    ) {
      throw new Error('Invalid workspace root for daemon prepare request.');
    }
    const { outputBuildTarget } = request;
    if (
      outputBuildTarget !== undefined &&
      (request.purpose !== 'complete' ||
        request.canPublish ||
        request.needGraphExport !== undefined ||
        !isDeepStrictEqual(capabilities, ['checker:build']) ||
        normalizeAbsolutePath(outputBuildTarget) !== outputBuildTarget ||
        !isPathInsideDirectory(outputBuildTarget, config.rootDir))
    )
      throw new Error('Invalid scoped build request.');
    if (!command && !request.force) {
      // Direct callers lack the foreground admission in #awaitBinding.
      // An unobserved new member must also wake a clean prewarm binding.
      await this.#refreshWorkspaceMembers(config, signal);
      await this.#prewarm.flush(signal);
    } else if (this.#prewarm.status().active) {
      await this.#prewarm.suspend(signal);
    }
    const version = this.#session.changes.version;
    signal.throwIfAborted();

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
                  forceAnalysisCache: request.force,
                  workspaceSelection: request.force
                    ? undefined
                    : this.#members?.admitted,
                  config,
                  signal,
                  subscriptionPlan: planCapabilitySubscriptions([
                    'dependency-graph',
                  ]),
                });
                try {
                  const workspace = await preflight.ensureWorkspaceValidated();
                  const index = await preflight.ensureWorkspacePathIndex();
                  await this.#observeRegions(workspace, index);
                  this.#setRegions(index);
                  if (
                    this.#isCachedSnapshotConfigEligible(
                      config,
                      request.force,
                      configBuffer,
                    )
                  )
                    await preflight.ensureGeneratedGraph();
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
      let candidate = this.#selectPreparedCacheCandidate(
        request.purpose,
        outputBuildTarget,
      );
      // Do not share a producer-build snapshot across concurrent live handles,
      // because a prepareConsumer miss mutates its preflight in place.
      const isProducerExclusive =
        candidate?.snapshot.graph.purpose !== 'producer-build' ||
        this.#preflightRefCount(candidate.snapshot.preflight) <= 1;
      if (
        candidate &&
        !request.canPublish &&
        capabilities.length < candidate.snapshot.capabilities.length
      ) {
        candidate = await this.#projectCheckerSnapshot(
          candidate,
          subscriptionPlan.capabilities,
          configHash,
          signal,
        );
      } else if (
        candidate &&
        (!isProducerExclusive ||
          !(await this.#isCachedSnapshotReusable(candidate, {
            canPublish: request.canPublish,
            readOnly: true,
            capabilities: subscriptionPlan.capabilities,
            configHash,
            usedCallerEnvironment: candidate.snapshot.usedCallerEnvironment,
          })))
      ) {
        candidate = undefined;
      }
      if (candidate) {
        signal.throwIfAborted();
        currentDaemonGovernanceCollector()?.recordReusedSnapshotProjects(
          candidate.snapshot.graph.governedSources
            .values()
            .flatMap((units) => units.keys()),
        );
        if (
          candidate.batch &&
          request.canPublish &&
          candidate.publishedStoreRevision === undefined &&
          candidate.snapshot.graph.purpose === 'complete'
        ) {
          const response = this.#registerSnapshot(
            {
              ...candidate,
              firstGraphBatch:
                firstGraphBatch &&
                command?.phase === 'running' &&
                command === this.#command &&
                isDeepStrictEqual(capabilities, ['graph:prepare']) &&
                candidate.storeRevision === undefined &&
                this.#session.changes.version === 0 &&
                !this.#session.isDegraded &&
                candidate.snapshot.generation ===
                  this.#session.cache.generation &&
                this.#preparedSnapshotCache.get('complete') === candidate &&
                this.#liveHandles.size === 0 &&
                this.#preflightRefCount(candidate.snapshot.preflight) === 1
                  ? firstGraphBatch
                  : undefined,
            },
            request,
          );
          candidate.publishedStoreRevision =
            resolveInitialPublishedStoreRevision(
              this.#liveHandles.get(response.snapshotId)?.stagedPublication,
              candidate.storeRevision,
            );
          return {
            ...response,
            telemetry:
              request.profile && !this.#command?.batchTelemetry
                ? reuseTelemetry()
                : undefined,
          };
        }
        const snapshotId = this.#registerReusedSnapshot({
          cached: candidate,
          producerRequest: request,
          usedCallerEnvironment: candidate.snapshot.usedCallerEnvironment,
        });
        if (outputBuildTarget === undefined)
          this.#prewarm.bind(
            request,
            config,
            configBuffer,
            capabilities,
            version,
          );
        const { graph } = candidate.responseTemplate;
        return {
          ...candidate.responseTemplate,
          ...(candidate.snapshot.materialized &&
            graph && {
              graph: {
                ...graph,
                changed: false,
                artifactPlan: {
                  ...graph.artifactPlan,
                  baseOwnedPaths: graph.artifactPlan.ownedPaths,
                  baseRevision: graph.artifactPlan.desiredRevision,
                },
              },
            }),
          snapshotId,
          ...(request.profile && { telemetry: reuseTelemetry() }),
        };
      }
    }

    const computeStartedAt = performance.now();
    const computed = await this.#computePreparedSnapshot({
      outputBuildTarget,
      discovery: this.#takeValidatedDiscovery(configBuffer),
      capabilities,
      config,
      detached: request.canPublish,
      force: request.force,
      profile: request.profile,
      purpose: request.purpose,
      signal,
    });
    const computeDurationMs = Math.max(0, performance.now() - computeStartedAt);
    const totalProjects = new Set(
      computed.graph.governedSources.values().flatMap((units) => units.keys()),
    ).size;
    if (outputBuildTarget === undefined)
      this.#prewarm.bind(request, config, configBuffer, capabilities, version);
    const response = this.#registerSnapshot({ snapshot: computed }, request);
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
        this.#preparedSnapshotCache.get(computed.graph.purpose)?.stamps,
        this.#sharedDirectoryStamps(),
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
    return {
      ...response,
      computeSummary: {
        durationMs: computeDurationMs,
        mode: 'cold',
        totalProjects,
      },
    };
  }

  async prepareConsumer(
    request: PrepareConsumerRequest,
    signal: AbortSignal,
  ): Promise<PrepareConsumerResponse> {
    this.#derivedGraphFastPath.stopIdleWarm();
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
      const prepared = this.#preparedSnapshotCache.get('producer-build');
      const hasSameReceiptAfterMaterialization =
        cachedConsumer?.receiptIdentity === receipt.identity &&
        cachedConsumer.producerDesiredRevision !==
          graph.artifactPlan.desiredRevision &&
        cachedConsumer.snapshot.graph.artifactPlan.desiredRevision ===
          graph.artifactPlan.baseRevision;
      const canRetainProducer =
        isCacheEligible &&
        configHash !== undefined &&
        original.canPublish &&
        hasSameReceiptAfterMaterialization &&
        prepared?.snapshot === handle.snapshot &&
        prepared.configHash === configHash &&
        handle.generation === this.#session.cache.generation &&
        this.#preflightRefCount(preflight) === 2 &&
        prepared.storeRevision !== undefined &&
        prepared.storeRevision === cachedConsumer.publishedStoreRevision &&
        preflight.canRetainProducer(graph, prepared.storeRevision) &&
        prepared.storeRevision ===
          readPhysicalRevision(handle.snapshot.storePath);
      const computeConsumer = (
        consumerConfig: ResolvedLiminaConfig,
        retainedRevision?: string,
      ) =>
        this.#computePreparedSnapshot({
          capabilities: original.subscriptionCapabilities,
          config: consumerConfig,
          consumer: {
            producer: preflight,
            retainedRevision,
            receipt,
            finishPhase,
          },
          detached: original.canPublish,
          force: original.force,
          profile: original.profile,
          purpose: 'complete',
          signal,
        });
      let computed: ComputedSnapshot | undefined;
      if (canRetainProducer) {
        const consumerConfig = receiveConfig(Buffer.from(original.config));
        try {
          if (hasSameConfigInputs(config, consumerConfig))
            computed = await computeConsumer(
              consumerConfig,
              prepared.storeRevision,
            );
        } catch (error) {
          if (!(error instanceof IneligibleProducerHandoff)) throw error;
          signal.throwIfAborted();
        }
      }
      if (!computed) {
        this.#evictCachedPreparedForPreflight(preflight);
        if (this.#preflightRefCount(preflight) > 1) {
          releaseProducerReference();
          return { unavailable: true };
        }
        computed = await computeConsumer(config);
      }
      if (signal.aborted && computed.preflight !== preflight)
        computed.preflight.dispose();
      signal.throwIfAborted();
      assertBuildSnapshot(computed);
      const response = this.#registerSnapshot(
        { snapshot: computed },
        original,
        finishPhase,
      );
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
        const stamps = collectSnapshotStamps(
          computed,
          this.#root,
          extraPaths,
          undefined,
          this.#sharedDirectoryStamps(),
        );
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
    this.#derivedGraphFastPath.stopIdleWarm();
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
        'scopeId' in request ||
        registered.closureId !== request.closureId ||
        !isDeepStrictEqual(registered.request.invocation, request.invocation)
      )
        return invalid();
      input = registered.request;
    } else if ('scopeId' in request) {
      const selection = handle.scopes.get(request.scopeId)?.selection;
      if (
        !selection ||
        'closure' in request ||
        selection.executedConfigs[0] !== configPath ||
        !Array.isArray(request.evidence?.references) ||
        (request.evidence.projects !== undefined &&
          !Array.isArray(request.evidence.projects))
      )
        return invalid();
      input = captureScopedExecution(request, selection);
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
    const version = this.#session.changes.version;
    let replay: EpochInputReplay | undefined;
    const responses: ValidateInputsResponse[] = [];
    for (const entry of batch) {
      replay ??= new EpochInputReplay({ profileReads: profile !== undefined });
      const response = await this.#validateInputs(entry, replay);
      responses.push(response);
      const hasChanged =
        peers.length > 0 && version !== this.#session.changes.version;
      if (!hasChanged && response.ok && responses.length < batch.length)
        continue;
      if (profile && replay.readProfile) {
        for (const kind of ['unique', 'duplicate', 'reused'] as const)
          profile.metric(
            `daemon.execution.replay.${kind}`,
            ['invocation'],
            'items',
            replay.readProfile[kind],
          );
      }
      if (hasChanged) break;
      replay = undefined;
    }
    if (handle?.aborted || this.#liveHandles.get(request.snapshotId) !== handle)
      return batch.map(() => ({
        ok: false,
        errorMessage: 'Daemon snapshot is no longer active.',
      }));
    if (peers.length > 0 && version !== this.#session.changes.version) {
      const { files } = this.#session.changes.since(version);
      return batch.map((_, index) => {
        const response = responses[index];
        if (response && !response.ok) return response;
        return {
          ok: false,
          driftPath: files[0] ?? this.#root,
          errorMessage: 'Workspace changed during shared input validation.',
        };
      });
    }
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
        if (entry.sourceCheckpoint)
          entry.snapshot.preflight
            .getAnalysisCache()
            ?.observePublishedSnapshot(staged);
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
