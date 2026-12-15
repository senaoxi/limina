import type {
  AstroConfigClosureEntry,
  CheckerProjectParseContext,
} from '#checkers';
import type {
  GeneratedTsconfigGraphResult,
  GovernedSourceUnit,
  PreparedTsconfigGraph,
  ProducerBuildPlan,
} from '#core/build-graph/runner';
import type * as CheckerRoutes from '#core/tsconfig/actions';
import type { PackageOwner, WorkspacePackage } from '#core/workspace/actions';
import { authenticateMutationAuthority } from '#utils/mutation-boundary';
import type ts from 'typescript';
import type { AnalysisObserver } from '../application/analysis/observability';
import type {
  CacheFact,
  MetricRecord,
} from '../application/analysis/observability-types';
import type {
  VueConfigClosureEntry,
  VueSemanticToolchainPaths,
} from '../checker/vue-semantic-types';
import {
  graphExecutionInputScope,
  type RemoteGraphExecutionInputData,
} from '../core/analysis-cache/execution-inputs';
import { peekFrameworkExecutionInputs } from '../core/analysis-cache/framework-execution-inputs';
import { generatedExecutionInputs } from '../core/analysis-cache/generated-execution-inputs';
import { peekVueExecutionInputs } from '../core/analysis-cache/vue-execution-inputs';
import type { RemoteExecutionRefusal } from '../core/build-graph/candidate-completeness-seal';
import type { FrameworkInferenceAmbiguity } from '../core/build-graph/core-collection-run';
import {
  peekGovernedSourceConfig,
  registerGovernedSourceConfig,
} from '../core/build-graph/governed-sources';
import { peekGeneratedVueExecutionInputs } from '../core/build-graph/vue-execution-receipt';
import type { SourceProjectEntry } from '../core/facts/source-entries';
import type { ProjectInfo } from '../core/import-graph/project-types';
import type { WorkspaceDependencyDeclaration } from '../core/packages/authority';
import type { ProjectDependencyCollection } from '../core/project-dependencies/contracts';
import type { ValidatedWorkspaceContext } from '../core/workspace/validated-context';
import type { DependencyGraphDocument } from '../dependency-graph/runner';
import {
  createLiminaArtifactNamespace,
  type LiminaArtifactNamespace,
  resolveArtifactNamespacePath,
} from '../domain/artifacts/namespace';
import {
  type ArtifactChange,
  type ArtifactPlan,
  createRevisionedArtifactPlan,
} from '../domain/artifacts/plan';
import type { MaterializationRevision } from '../domain/shared/identifiers';
import type { PlanBinding } from '../governance/plan';
import type { SourceImportInput } from '../governance/source-imports';
import type { DetachedCachePublicationPayload } from '../preflight/analysis-cache-store';
import type { SourcePlanEvidence } from '../source-check/plan';

export interface SerializedArtifactPlan {
  readonly baseOwnedPaths: readonly string[];
  readonly baseRevision: MaterializationRevision;
  readonly changes: readonly ArtifactChange[];
  readonly desiredRevision: MaterializationRevision;
  readonly ownedPaths: readonly string[];
}

export interface SerializedAuxiliaryArtifact {
  readonly generation: number;
  readonly plan: SerializedArtifactPlan;
  readonly retiring: boolean;
  readonly rootDir: string;
}

export type SerializedPreparedGraph = Omit<
  PreparedTsconfigGraph,
  | 'artifactPlan'
  | 'auxiliaryArtifacts'
  | 'governedSources'
  | 'producerBuildReceipt'
> & {
  readonly artifactPlan: SerializedArtifactPlan;
  readonly auxiliaryArtifacts?: readonly SerializedAuxiliaryArtifact[];
  readonly executionInputData: RemoteGraphExecutionInputData;
  readonly governedSources: ReadonlyMap<
    string,
    ReadonlyMap<string, GovernedSourceUnit>
  >;
};

export interface DaemonProfileMetricEntry {
  readonly key: string;
  readonly scope: MetricRecord['scope'];
  readonly unit: MetricRecord['unit'];
  readonly value: number;
}

export interface DaemonProfileDecisionEntry {
  readonly fact: CacheFact;
  readonly layer: string;
  readonly subject?: string;
}

export interface DaemonProfileTelemetry {
  readonly decisions: readonly DaemonProfileDecisionEntry[];
  readonly metrics: readonly DaemonProfileMetricEntry[];
}

export interface PrepareConsumerRequest {
  readonly snapshotId: string;
  readonly generation: number;
  readonly receiptIdentity: string;
}

export type PrepareConsumerResponse =
  | PrepareResponse
  | { readonly unavailable: true };

export interface MatchingProjectFacts {
  readonly projectPath: string;
  readonly matchedDigest: string;
}

export interface SerializedGraphProjectFacts {
  readonly digest?: string;
  readonly declaration: Omit<ProjectDependencyCollection, 'nativeEvidence'>;
  readonly projectPath: string;
  readonly runtime: ProjectDependencyCollection;
}

export interface SerializedSourceProjectFacts {
  readonly digest?: string;
  readonly projectPath: string;
  readonly imports: readonly SourceImportInput[];
}

export interface GovernanceFactsResponse {
  readonly graphAllMatched?: boolean;
  readonly graphCycleDigest?: string;
  readonly sourceAllMatched?: boolean;
  readonly sourceEntries?: readonly SourceProjectEntry[];
  readonly sourceEvidence?: SourcePlanEvidence;
  readonly graphFacts: readonly (
    | SerializedGraphProjectFacts
    | MatchingProjectFacts
  )[];
  readonly sourceFacts: readonly (
    | SerializedSourceProjectFacts
    | MatchingProjectFacts
  )[];
  readonly telemetry?: DaemonProfileTelemetry;
}

export interface PrepareResponse {
  readonly cachePublication?: DetachedCachePublicationPayload;
  readonly dependencyGraph?: DependencyGraphDocument;
  readonly entryRoutes?: CheckerRoutes.CollectCheckerGraphProjectRoutesResult;
  readonly expectedSourceFiles?: readonly string[];
  readonly frameworkInferenceAmbiguities?: readonly FrameworkInferenceAmbiguity[];
  readonly generation: number;
  readonly graph?: SerializedPreparedGraph;
  readonly graphRoute?: CheckerRoutes.CollectSourceGraphProjectExtensionsResult;
  readonly graphRoutes?: CheckerRoutes.CollectCheckerGraphProjectRoutesResult;
  readonly hasSvelteCheckProjects?: boolean;
  readonly packageOwners?: readonly PackageOwner[];
  readonly snapshotId: string;
  readonly telemetry?: DaemonProfileTelemetry;
  readonly workspaceContext?: ValidatedWorkspaceContext;
  readonly workspaceDependencyDeclarations?: readonly WorkspaceDependencyDeclaration[];
  readonly workspacePackages?: readonly WorkspacePackage[];
}

export interface VerifyExecutionInput {
  readonly closure: {
    readonly configs: readonly string[];
    readonly executedConfigs: readonly string[];
    readonly inputs: readonly string[];
    readonly projects?: readonly object[];
    readonly references: readonly object[];
  };
  readonly invocation: {
    readonly checkerFamily?: string;
    readonly checkerName?: string;
    readonly configPath: string;
    readonly sourceConfigPath?: string;
  };
  readonly snapshotId: string;
}

export type VerifyExecutionRequest =
  | VerifyExecutionInput
  | (Omit<VerifyExecutionInput, 'closure'> & { readonly closureId: string });

export interface RegisteredExecutionInput {
  readonly closureId: string;
  readonly request: VerifyExecutionInput;
}

export function captureExecutionInput({
  closure,
  invocation,
  snapshotId,
}: VerifyExecutionInput): VerifyExecutionInput {
  const { inputs, ...selection } = closure;
  return {
    closure: { ...structuredClone(selection), inputs: inputs.slice() },
    invocation: structuredClone(invocation),
    snapshotId,
  };
}

export interface VerifyExecutionResponse {
  readonly closureId?: string;
  readonly refusal?: RemoteExecutionRefusal;
  readonly verified: boolean;
}

export type ValidateInputsRequest = {
  readonly snapshotId: string;
  readonly except?: readonly string[];
} & (
  | { readonly mode: 'graph' }
  | { readonly mode: 'discard' }
  | { readonly mode: 'governance'; readonly plan: PlanBinding }
  | { readonly mode: 'selected'; readonly scopeId: string }
  | {
      readonly mode: 'scope';
      readonly configs: readonly string[];
      readonly executedConfigs: readonly string[];
      readonly paths: readonly string[];
    }
);

export function validationBatchKind(
  request: ValidateInputsRequest,
): 'governance' | 'execution' | undefined {
  if (request.except !== undefined) return undefined;
  if (request.mode === 'governance') return 'governance';
  return request.mode === 'scope' || request.mode === 'selected'
    ? 'execution'
    : undefined;
}

export interface ValidateInputsResponse {
  readonly scopeId?: string;
  readonly driftPath?: string;
  readonly errorMessage?: string;
  readonly ok: boolean;
  // The client adds these paths to its existing reservation.
  readonly paths?: readonly string[];
}

function materializeArtifactContent(
  change: Extract<ArtifactChange, { artifact: unknown }>,
): ArtifactChange {
  const { byteSource, ...artifact } = change.artifact;
  if (byteSource === undefined) {
    return { ...change, artifact };
  }
  const buffers: Buffer[] = Array.from(byteSource.chunks(), (chunk) =>
    typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk),
  );
  return {
    ...change,
    artifact: {
      ...artifact,
      content: Buffer.concat(buffers),
    },
  };
}

export function serializeArtifactPlan(
  plan: ArtifactPlan,
): SerializedArtifactPlan {
  return {
    baseOwnedPaths: [...plan.baseOwnedPaths],
    baseRevision: plan.baseRevision,
    changes: plan.changes.map((change) =>
      change.status === 'delete'
        ? { path: change.path, status: 'delete' }
        : materializeArtifactContent(change),
    ),
    desiredRevision: plan.desiredRevision,
    ownedPaths: [...plan.ownedPaths],
  };
}

export function rehydrateArtifactPlan(
  namespace: LiminaArtifactNamespace,
  serialized: SerializedArtifactPlan,
): ArtifactPlan {
  const resolveRelative = (relativePath: string) =>
    resolveArtifactNamespacePath(namespace, ...relativePath.split('/'));
  const plan = createRevisionedArtifactPlan(namespace, serialized.changes, {
    baseOwnedPaths: serialized.baseOwnedPaths.map(resolveRelative),
    baseRevision: serialized.baseRevision,
    ownedPaths: serialized.ownedPaths.map(resolveRelative),
  });
  if (plan.desiredRevision !== serialized.desiredRevision) {
    throw new Error(
      'Rehydrated artifact plan digest does not match daemon plan.',
    );
  }
  return plan;
}

function omitFields<T extends object, K extends keyof T>(
  value: T,
  keys: readonly K[],
): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) {
    Reflect.deleteProperty(copy, key);
  }
  return copy;
}

function sanitizeCompilerOptions(
  options: ts.CompilerOptions,
): ts.CompilerOptions {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (
      typeof value === 'function' ||
      typeof value === 'symbol' ||
      value instanceof WeakMap ||
      value instanceof WeakSet
    ) {
      continue;
    }
    clean[key] = value;
  }
  return clean as ts.CompilerOptions;
}

function sanitizeProjectParseContext(
  context: CheckerProjectParseContext,
): CheckerProjectParseContext {
  return {
    checkerPresets: [...context.checkerPresets],
    extensions: [...context.extensions],
  };
}

export function sanitizeGraphRoute(
  graphRoute: NonNullable<PrepareResponse['graphRoute']>,
): NonNullable<PrepareResponse['graphRoute']> {
  const projectContextsByPath = new Map<string, CheckerProjectParseContext>();
  for (const [configPath, context] of graphRoute.projectContextsByPath) {
    projectContextsByPath.set(configPath, sanitizeProjectParseContext(context));
  }
  return {
    ...graphRoute,
    projectContextsByPath,
    projectExtensionsByPath: new Map(graphRoute.projectExtensionsByPath),
  };
}

function sanitizeGovernedSourceUnit(
  unit: GovernedSourceUnit,
): GovernedSourceUnit {
  const base = omitFields(unit, [
    'astroSemanticProject',
    'svelteSemanticProject',
  ]) as GovernedSourceUnit;
  return {
    ...base,
    context: sanitizeProjectParseContext(unit.context),
    ...(unit.executionConfig !== undefined && {
      executionConfig: {
        ...unit.executionConfig,
        options: sanitizeCompilerOptions(unit.executionConfig.options),
      },
    }),
  };
}

function sanitizeProjectInfo(project: ProjectInfo): ProjectInfo {
  const base = omitFields(project, [
    'astroSemanticProject',
    'svelteSemanticProject',
    'vueSemanticIdentity',
  ]) as ProjectInfo;
  return {
    ...base,
    options: sanitizeCompilerOptions(project.options),
  };
}

export function sanitizeSourceProjectEntry(
  entry: SourceProjectEntry,
): SourceProjectEntry {
  return {
    ...entry,
    project: sanitizeProjectInfo(entry.project),
  };
}

function collectExecutionInputData(
  graph: PreparedTsconfigGraph,
): RemoteGraphExecutionInputData {
  const bySourceConfig = new Map<string, readonly string[]>();
  const byGeneratedConfig = new Map<
    string,
    {
      readonly paths: readonly string[];
      readonly stagedFiles: readonly string[];
      readonly vuePaths: readonly string[];
    }
  >();
  const frameworkBySourceConfig = new Map<string, readonly string[]>();
  const governedSourceConfigs = new Map<
    string,
    {
      readonly configClosure: AstroConfigClosureEntry[];
      readonly options: ts.CompilerOptions;
    }
  >();
  const svelteConfigClosures = new Map<
    string,
    readonly AstroConfigClosureEntry[]
  >();
  const vueBySourceConfig = new Map<
    string,
    {
      readonly configClosure: readonly VueConfigClosureEntry[];
      readonly inputPaths: readonly string[];
      readonly toolchainPaths: VueSemanticToolchainPaths;
    }
  >();

  for (const [checkerName, units] of graph.governedSources) {
    for (const [configPath, unit] of units) {
      if (!bySourceConfig.has(configPath)) {
        const scope = graphExecutionInputScope(
          graph,
          new Set([configPath]),
          new Set(),
        );
        bySourceConfig.set(configPath, [...scope.paths]);
      }
      const sourceConfig = peekGovernedSourceConfig(unit);
      if (sourceConfig !== undefined) {
        governedSourceConfigs.set(`${checkerName}\0${configPath}`, {
          configClosure: [...sourceConfig.configClosure],
          options: sanitizeCompilerOptions(sourceConfig.options),
        });
      }
      const frameworkInputs = peekFrameworkExecutionInputs(unit);
      if (frameworkInputs !== undefined) {
        frameworkBySourceConfig.set(configPath, [...frameworkInputs.paths]);
      }
      if (unit.svelteSemanticProject?.configClosure !== undefined) {
        svelteConfigClosures.set(configPath, [
          ...unit.svelteSemanticProject.configClosure,
        ]);
      }
      const vueIdentity = unit.context.vueSemanticIdentity;
      if (vueIdentity === undefined) {
        continue;
      }
      const vueInputs = peekVueExecutionInputs(vueIdentity);
      vueBySourceConfig.set(configPath, {
        configClosure: [...vueIdentity.configClosure],
        inputPaths: vueInputs === undefined ? [] : [...vueInputs.paths],
        toolchainPaths: { ...vueIdentity.toolchain.paths },
      });
    }
  }

  for (const generatedConfig of graph.generatedFiles.keys()) {
    const generated = generatedExecutionInputs(
      graph.dependencyAnalysis,
      generatedConfig,
    );
    const vueLeaf = peekGeneratedVueExecutionInputs(graph, generatedConfig);
    if (generated !== undefined || vueLeaf !== undefined) {
      byGeneratedConfig.set(generatedConfig, {
        paths: generated === undefined ? [] : [...generated.inputs.paths],
        stagedFiles: generated === undefined ? [] : [...generated.stagedFiles],
        vuePaths: vueLeaf === undefined ? [] : [...vueLeaf.paths],
      });
    }
  }

  return {
    byGeneratedConfig,
    bySourceConfig,
    frameworkBySourceConfig,
    governedSourceConfigs,
    svelteConfigClosures,
    vueBySourceConfig,
  };
}

function sanitizeOwnershipPlan(
  plan: PreparedTsconfigGraph['ownershipPlan'],
): PreparedTsconfigGraph['ownershipPlan'] {
  return {
    dependencyFacts: [],
    solutions: plan.solutions,
    sourceConfigPathsByEntry: plan.sourceConfigPathsByEntry,
    typeConfigs: plan.typeConfigs,
  };
}

function sanitizeDependencyAnalysis(
  analysis: PreparedTsconfigGraph['dependencyAnalysis'],
): PreparedTsconfigGraph['dependencyAnalysis'] {
  if (analysis === undefined) return undefined;
  return {
    ...(analysis.candidate !== undefined && { candidate: analysis.candidate }),
    complete: analysis.complete,
    ...(analysis.declarationContexts !== undefined && {
      declarationContexts: analysis.declarationContexts,
    }),
    ...(analysis.declarationValidation !== undefined && {
      declarationValidation: analysis.declarationValidation,
    }),
    diagnostics: analysis.diagnostics,
    facts: [],
    ...(analysis.outcome !== undefined && { outcome: analysis.outcome }),
    ...(analysis.packageRequests !== undefined && {
      packageRequests: analysis.packageRequests,
    }),
    ...(analysis.referenceValidation !== undefined && {
      referenceValidation: analysis.referenceValidation,
    }),
  };
}

export function serializePreparedGraph(
  graph: PreparedTsconfigGraph,
): SerializedPreparedGraph {
  const executionInputData = collectExecutionInputData(graph);
  const governedSources = new Map<string, Map<string, GovernedSourceUnit>>();
  for (const [checkerName, units] of graph.governedSources) {
    const cleanUnits = new Map<string, GovernedSourceUnit>();
    for (const [configPath, unit] of units) {
      cleanUnits.set(configPath, sanitizeGovernedSourceUnit(unit));
    }
    governedSources.set(checkerName, cleanUnits);
  }
  const auxiliaryArtifacts = graph.auxiliaryArtifacts?.map((auxiliary) => ({
    generation: auxiliary.namespace.generation,
    plan: serializeArtifactPlan(auxiliary.plan),
    retiring: auxiliary.retiring,
    rootDir: auxiliary.namespace.configRootDir,
  }));
  const rest = omitFields(graph, [
    'artifactPlan',
    'auxiliaryArtifacts',
    'dependencyAnalysis',
    'governedSources',
    'ownershipPlan',
    'producerBuildReceipt',
    'sourceConfigCoverage',
  ]);
  const dependencyAnalysis = sanitizeDependencyAnalysis(
    graph.dependencyAnalysis,
  );
  return {
    ...rest,
    artifactPlan: serializeArtifactPlan(graph.artifactPlan),
    ...(auxiliaryArtifacts !== undefined && { auxiliaryArtifacts }),
    ...(dependencyAnalysis !== undefined && { dependencyAnalysis }),
    executionInputData,
    governedSources,
    ownershipPlan: sanitizeOwnershipPlan(graph.ownershipPlan),
    ...(graph.purpose === 'producer-build' &&
      graph.sourceConfigCoverage !== undefined && {
        sourceConfigCoverage: graph.sourceConfigCoverage,
      }),
  };
}

export function rehydratePreparedGraph(options: {
  namespace: LiminaArtifactNamespace;
  replanAuxiliary?: (rootDirectory: string) => Promise<{
    namespace: LiminaArtifactNamespace;
    plan: ArtifactPlan;
  }>;
  serialized: SerializedPreparedGraph;
}): PreparedTsconfigGraph {
  const { namespace, replanAuxiliary, serialized } = options;
  const artifactPlan = rehydrateArtifactPlan(
    namespace,
    serialized.artifactPlan,
  );
  const auxiliaryArtifacts = serialized.auxiliaryArtifacts?.map((auxiliary) => {
    const auxNamespace = createLiminaArtifactNamespace({
      generation: auxiliary.generation,
      rootDir: auxiliary.rootDir,
    });
    const plan = rehydrateArtifactPlan(auxNamespace, auxiliary.plan);
    return {
      namespace: auxNamespace,
      plan,
      retiring: auxiliary.retiring,
      replan: async () => {
        if (replanAuxiliary === undefined) {
          throw new Error(
            'Auxiliary artifact replanning is unavailable without an active daemon session.',
          );
        }
        return replanAuxiliary(auxiliary.rootDir);
      },
    };
  });
  const governedSources = new Map<string, Map<string, GovernedSourceUnit>>();
  for (const [checkerName, units] of serialized.governedSources) {
    const restoredUnits = new Map<string, GovernedSourceUnit>();
    for (const [configPath, unit] of units) {
      const clonedUnit: GovernedSourceUnit = { ...unit };
      const sourceConfig =
        serialized.executionInputData.governedSourceConfigs.get(
          `${checkerName}\0${configPath}`,
        );
      if (sourceConfig !== undefined) {
        registerGovernedSourceConfig(clonedUnit, sourceConfig);
      }
      restoredUnits.set(configPath, clonedUnit);
    }
    governedSources.set(checkerName, restoredUnits);
  }
  const rest = omitFields(serialized, [
    'artifactPlan',
    'auxiliaryArtifacts',
    'executionInputData',
    'governedSources',
  ]);
  if (rest.purpose === 'producer-build') {
    return {
      ...rest,
      artifactPlan,
      ...(auxiliaryArtifacts !== undefined && { auxiliaryArtifacts }),
      governedSources,
      purpose: 'producer-build',
    } satisfies ProducerBuildPlan;
  }
  return {
    ...rest,
    artifactPlan,
    ...(auxiliaryArtifacts !== undefined && { auxiliaryArtifacts }),
    governedSources,
    purpose: 'complete',
  } satisfies GeneratedTsconfigGraphResult;
}

export function rehydrateValidatedWorkspace(
  workspace: ValidatedWorkspaceContext,
): ValidatedWorkspaceContext {
  if (workspace.outputMutationAuthorities !== undefined) {
    for (const entry of workspace.outputMutationAuthorities.values()) {
      authenticateMutationAuthority(entry.authority);
    }
  }
  return workspace;
}

export function captureDaemonProfileTelemetry(
  observer: AnalysisObserver,
): DaemonProfileTelemetry {
  observer.stop(true, undefined);
  const snapshot = observer.snapshot();
  return {
    decisions: snapshot.decisions.map((decision) => ({
      fact: omitFields(decision, [
        'id',
        'work',
        'layer',
        'subject',
      ]) as CacheFact,
      layer: decision.layer,
      subject: decision.subject,
    })),
    metrics: snapshot.metrics.map(({ key, scope, unit, value }) => ({
      key,
      scope,
      unit,
      value,
    })),
  };
}

export function replayDaemonProfileTelemetry(
  target: AnalysisObserver | undefined,
  telemetry: DaemonProfileTelemetry | undefined,
): void {
  if (target === undefined || telemetry === undefined) return;
  for (const metric of telemetry.metrics) {
    target.metric(metric.key, metric.scope, metric.unit, metric.value);
  }
  for (const decision of telemetry.decisions) {
    target.decision(decision.layer, decision.fact, decision.subject);
  }
}
