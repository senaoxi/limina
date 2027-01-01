import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { withSourceConfigTextScope } from '#utils/source-config-text';
import { workflowMode } from '#utils/workflow-mode';
import { notifyGraph } from '#utils/workflow-notifications';
import {
  currentProfile,
  observeWork,
} from '../../application/analysis/observability';
import { OutputTargetError } from '../../domain/analysis/output-target';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { EpochInputs } from '../analysis-cache/epoch-inputs';
import { retainGraphExecutionInputs } from '../analysis-cache/execution-inputs';
import { AstroSemanticContextManager } from '../astro-semantic/context';
import { createProjectDependencyCaches } from '../project-dependencies/runner';
import { SvelteSemanticContextManager } from '../svelte-semantic/context';
import { VueSemanticContextManager } from '../vue-semantic/context';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../workspace/validated-context';
import {
  createGraphPreparationError,
  failedGraphAnalysis,
} from './analysis-failure';
import type { BuildOutputDiagnostics } from './build-output-diagnostics';
import { prepareCheckerOwnership } from './checker-ownership-resolution';
import type { CheckerOwnershipPlan } from './checker-ownership-types';
import { collectionGeneration } from './collection-generation';
import { beginCoreCollection } from './core-collection-run';
import { finishPreparedGraph } from './finish-prepared-graph';
import { recordGraphPreparation } from './graph-profile';
import {
  analyzeAndCompleteGeneratedGraph,
  validateAndCompleteGeneratedGraph,
} from './graph-validation';
import { resolveBuildGraphImportAnalysis } from './import-analysis-context';
import type { FrozenSemanticProject } from './locked-semantic-project';
import { prepareCheckerGraph } from './prepare-checkers';
import {
  createGeneratedGraphPreparationState,
  registerPreparedChecker,
} from './prepare-state';
import { observeProducerOutputMappings } from './producer-receipt';
import { createReferenceInference } from './reference-inference';
import {
  createSvelteConsumerView,
  projectSvelteConsumerConfigs,
} from './svelte-consumer-view';
import type {
  AnalyzedTsconfigGraph,
  DependencyAnalysisResult,
  GeneratedTsconfigGraphResult,
  PreparedCheckerGraph,
  PrepareGeneratedTsconfigGraphOptions,
  ProducerBuildPlan,
  ResolvedCheckerEntrySelection,
  SourceCheckGraph,
  SourceGovernanceGraph,
} from './types';
import { getBuildGraphWorkspace } from './workspace-input';

function prepareCheckerGraphs(options: {
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  activatedRegions: WorkspaceRegionPathIndex;
  config: ResolvedLiminaInputs;
  ownershipPlan: CheckerOwnershipPlan;
  frozenProjectsByConfigPath: ReadonlyMap<string, FrozenSemanticProject>;
  projectConfigCache?: CheckerProjectConfigCache;
  selections: ResolvedCheckerEntrySelection[];
}): PreparedCheckerGraph[] {
  const explicitOwnerByConfigPath = new Map(
    options.ownershipPlan.typeConfigs
      .values()
      .flatMap((state) =>
        state.finalOwner === undefined
          ? []
          : [[state.configPath, state.finalOwner] as const],
      ),
  );
  const inheritedOwnerByConfigPath = new Map(explicitOwnerByConfigPath);
  return options.selections.map((selection) =>
    prepareCheckerGraph({
      ...options,
      explicitOwnerByConfigPath,
      inheritedOwnerByConfigPath,
      selection,
    }),
  );
}

function getWorkspacePathIndex(options: {
  workspaceContext: ValidatedWorkspaceContext;
  workspacePathIndex?: WorkspaceRegionPathIndex;
}): WorkspaceRegionPathIndex {
  return (
    options.workspacePathIndex ??
    new WorkspaceRegionPathIndex(options.workspaceContext)
  );
}

function prepareGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
  isAnalysisOnly: boolean,
  purpose: AnalyzedTsconfigGraph['purpose'] = 'complete',
): Promise<AnalyzedTsconfigGraph | DependencyAnalysisResult> {
  return withSourceConfigTextScope(() =>
    prepareGraphInScope(config, options, isAnalysisOnly, purpose),
  );
}

async function prepareGraphInScope(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
  isAnalysisOnly: boolean,
  purpose: AnalyzedTsconfigGraph['purpose'],
): Promise<AnalyzedTsconfigGraph | DependencyAnalysisResult> {
  const workspaceContext = await getBuildGraphWorkspace({
    deferOutputFields: options.outputBuild !== undefined,
    config,
    workspaceContext: options.workspaceContext,
  });
  const activatedRegions = getWorkspacePathIndex({
    workspaceContext,
    workspacePathIndex: options.workspacePathIndex,
  });
  const hasExternalImportAnalysis = options.importAnalysisContext !== undefined;
  const ownedVueSemanticContexts = hasExternalImportAnalysis
    ? undefined
    : new VueSemanticContextManager(
        undefined,
        options.projectDependencyCaches?.analysisCache,
      );
  const ownedAstroSemanticContexts = hasExternalImportAnalysis
    ? undefined
    : new AstroSemanticContextManager({
        governanceRoot: config.governanceRoot,
      });
  const ownedSvelteSemanticContexts = hasExternalImportAnalysis
    ? undefined
    : new SvelteSemanticContextManager();
  const importAnalysisContext = resolveBuildGraphImportAnalysis({
    astroSemanticContexts: ownedAstroSemanticContexts,
    config,
    importAnalysisContext: options.importAnalysisContext,
    svelteSemanticContexts: ownedSvelteSemanticContexts,
    vueSemanticContexts: ownedVueSemanticContexts,
  });
  const projectDependencyCaches = dependencyCaches(options);
  if (options.precomputedCheckerSelection === undefined) {
    beginCoreCollection(projectDependencyCaches, options.retainCoreRelations);
  }
  let analysis: DependencyAnalysisResult = {
    complete: true,
    facts: [],
    diagnostics: [],
  };
  try {
    if (
      purpose !== 'source' &&
      !isAnalysisOnly &&
      options.precomputedCheckerSelection === undefined
    )
      notifyGraph(
        'buildStart',
        purpose,
        collectionGeneration(projectDependencyCaches),
      );
    // Shared ownership can finish before this graph starts collecting inputs.
    options.precomputedCheckerSelection?.inputs.publish();
    const coloringStart = performance.now();
    const checkerResolution =
      options.precomputedCheckerSelection === undefined
        ? await prepareCheckerOwnership({
            buildOutputDiagnostics: options.outputBuild?.diagnostics,
            activatedRegions,
            config,
            importAnalysisContext,
            projectDependencyCaches,
            projectConfigCache: options.projectConfigCache,
            workspaceSourceConfigPaths: workspaceContext.sourceConfigPaths,
          })
        : options.precomputedCheckerSelection;
    recordElapsed(projectDependencyCaches, 'coloringMs', coloringStart);
    const checkerSelections = checkerResolution.selections;
    const checkers = checkerSelections.map(({ checker }) => checker);
    const state = createGeneratedGraphPreparationState(
      config.rootDir,
      checkerResolution.ownershipPlan,
      purpose === 'source' ? 'complete' : purpose,
    );
    state.outputBuild = options.outputBuild;
    analysis = state.dependencyAnalysis;
    prepareAndRegisterCheckers(
      {
        buildOutputDiagnostics: options.outputBuild?.diagnostics,
        activatedRegions,
        config,
        ownershipPlan: checkerResolution.ownershipPlan,
        frozenProjectsByConfigPath:
          checkerResolution.frozenProjectsByConfigPath,
        projectConfigCache: options.projectConfigCache,
        selections: checkerSelections,
      },
      state,
    );
    if (purpose === 'complete' && options.producerBuildReceipt !== undefined) {
      createSvelteConsumerView(
        state,
        options.producerBuildReceipt,
        config.rootDir,
      );
      projectSvelteConsumerConfigs(state, config, {
        projectDependencyCaches,
      });
    }
    completePreparedGraph(isAnalysisOnly, {
      activatedRegions,
      checkers,
      config,
      importAnalysisContext,
      projectDependencyCaches,
      projectConfigCache: options.projectConfigCache,
      state,
    });
    if (state.svelteConsumerView !== undefined) {
      const { changed } = projectSvelteConsumerConfigs(state, config);
      if (changed) {
        const first = state.dependencyEdges.filter(
          (edge) => edge.fromChecker === 'svelte-check',
        );
        const inferCheckerReferences = createReferenceInference({
          activatedRegions,
          config,
          importAnalysisContext,
          ownerGovernedSources: state.governedSourcesByChecker
            .values()
            .toArray()
            .flat(),
          ownerProjects: state.projectsByChecker.values().toArray().flat(),
          projectDependencyCaches,
          svelteConsumerView: state.svelteConsumerView,
        });
        const confirmed = inferCheckerReferences({
          governedSources:
            state.governedSourcesByChecker.get('svelte-check') ?? [],
          primaryProjects:
            state.primaryProjectsByChecker.get('svelte-check') ?? [],
          projects: state.projectsByChecker.get('svelte-check') ?? [],
        });
        const identity = (edges: typeof first) =>
          JSON.stringify(
            [
              ...new Set(
                edges.map((edge) =>
                  JSON.stringify([edge.fromConfigPath, edge.toConfigPath]),
                ),
              ),
            ].sort(compareCodeUnits),
          );
        if (
          confirmed.problems.length > 0 ||
          identity(first) !== identity(confirmed.dependencyEdges)
        )
          throw new Error(
            `Final Svelte execution view changes consumer bindings: ${confirmed.problems.join('\n')}\nCandidate: ${JSON.stringify(first)}\nFinal: ${JSON.stringify(confirmed.dependencyEdges)}`,
          );
        state.dependencyEdges = [
          ...state.dependencyEdges.filter(
            (edge) => edge.fromChecker !== 'svelte-check',
          ),
          ...confirmed.dependencyEdges,
        ];
      }
    }
    const result = await finishPreparedGraph({
      sourceOnly: purpose === 'source',
      isAnalysisOnly,
      checkers,
      config,
      state,
      workspaceContext,
      options,
      projectDependencyCaches,
    });
    const cache = projectDependencyCaches.analysisCache;
    if (cache !== undefined)
      observeWork(currentProfile(), 'graph.capture.live-contexts', () =>
        cache.captureLiveContexts(),
      );
    return result;
  } catch (error) {
    if (
      error instanceof AnalysisInputDriftError ||
      error instanceof OutputTargetError
    )
      throw error;
    const failed = failedGraphAnalysis(
      error,
      analysis,
      projectDependencyCaches,
    );
    return returnFailedGraph(error, failed, isAnalysisOnly);
  } finally {
    ownedAstroSemanticContexts?.dispose();
    ownedSvelteSemanticContexts?.dispose();
    ownedVueSemanticContexts?.dispose();
  }
}

export async function analyzeProjectDependencies(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
): Promise<DependencyAnalysisResult> {
  const profile = currentProfile();
  if (profile === undefined) return analyzeDependencies(config, options);
  const id = profile.id('dependency-analysis');
  const work = profile.start('graph.prepare.dependency-analysis', [
    'graph',
    id,
  ]);
  const analysis = await profile.inWork(work, () =>
    analyzeDependencies(config, options),
  );
  profile.graph(id, {
    purpose: 'dependency-analysis',
    producer: work,
    source: 'computed',
  });
  profile.finish(
    work,
    analysis.complete ? 'computed' : 'failed',
    analysis.complete ? undefined : 'analysis-incomplete',
  );
  return analysis;
}

async function analyzeDependencies(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
): Promise<DependencyAnalysisResult> {
  const caches =
    options.projectDependencyCaches ?? createProjectDependencyCaches();
  try {
    return (await prepareGraph(
      config,
      { ...options, projectDependencyCaches: caches },
      true,
    )) as DependencyAnalysisResult;
  } catch (error) {
    return failedGraphAnalysis(
      error,
      { complete: false, facts: [], diagnostics: [] },
      caches,
    );
  }
}

function dependencyCaches(options: PrepareGeneratedTsconfigGraphOptions) {
  const caches =
    options.projectDependencyCaches ?? createProjectDependencyCaches();
  caches.analysisCache?.increment('graphBuilds');
  return caches;
}
function registerCheckers(
  checkers: ReturnType<typeof prepareCheckerGraphs>,
  state: ReturnType<typeof createGeneratedGraphPreparationState>,
): void {
  for (const preparedChecker of checkers)
    registerPreparedChecker({ preparedChecker, state });
}
function graphCompletion(isAnalysisOnly: boolean) {
  return isAnalysisOnly
    ? analyzeAndCompleteGeneratedGraph
    : validateAndCompleteGeneratedGraph;
}
function recordElapsed(
  caches: ReturnType<typeof dependencyCaches>,
  key: string,
  start: number,
): void {
  const metrics = caches.analysisCache?.metrics;
  if (metrics !== undefined) addElapsed(metrics, key, start);
}

function addElapsed(
  metrics: Record<string, number>,
  key: string,
  start: number,
): void {
  metrics[key] = (metrics[key] ?? 0) + performance.now() - start;
}

function prepareAndRegisterCheckers(
  options: Parameters<typeof prepareCheckerGraphs>[0],
  state: Parameters<typeof registerCheckers>[1],
): void {
  registerCheckers(prepareCheckerGraphs(options), state);
}

function completePreparedGraph(
  isAnalysisOnly: boolean,
  options: Parameters<typeof validateAndCompleteGeneratedGraph>[0],
): void {
  const start = performance.now();
  graphCompletion(isAnalysisOnly)(options);
  if (options.projectDependencyCaches !== undefined)
    recordElapsed(options.projectDependencyCaches, 'graphValidationMs', start);
}

function returnFailedGraph(
  error: unknown,
  analysis: DependencyAnalysisResult,
  isAnalysisOnly: boolean,
): DependencyAnalysisResult {
  if (isAnalysisOnly) return analysis;
  throw createGraphPreparationError(error, analysis);
}

export function prepareGeneratedTsconfigGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
): Promise<GeneratedTsconfigGraphResult> {
  return prepareInputsGraph(config, options, 'complete');
}

export function prepareSourceGovernanceGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
): Promise<SourceGovernanceGraph> {
  return prepareInputsGraph(config, options, 'source');
}

function prepareInputsGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
  purpose: 'complete',
): Promise<GeneratedTsconfigGraphResult>;
function prepareInputsGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
  purpose: 'source',
): Promise<SourceGovernanceGraph>;
function prepareInputsGraph(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
  purpose: SourceCheckGraph['purpose'],
): Promise<SourceCheckGraph> {
  return observeCorePreparation(async () => {
    const inputs = new EpochInputs(
      workflowMode() === 'active'
        ? options.projectDependencyCaches?.analysisCache?.inputs
        : undefined,
    );
    const graph = await inputs.collect(() =>
      prepareGraph(config, options, false, purpose),
    );
    if (!('purpose' in graph) || graph.purpose !== purpose)
      throw new Error(
        `Preparation did not establish the requested ${purpose} graph.`,
      );
    if (workflowMode() === 'active') inputs.compact();
    retainGraphExecutionInputs(graph, inputs);
    return graph;
  }, options.coreAnalysisWork);
}

export function prepareProducerBuildPlan(
  config: ResolvedLiminaInputs,
  options: PrepareGeneratedTsconfigGraphOptions,
): Promise<ProducerBuildPlan> {
  return observeCorePreparation(async () => {
    const inputs = new EpochInputs(
      workflowMode() === 'active'
        ? options.projectDependencyCaches?.analysisCache?.inputs
        : undefined,
    );
    const graph = await inputs.collect(() =>
      prepareGraph(config, options, false, 'producer-build'),
    );
    if (!('purpose' in graph) || graph.purpose !== 'producer-build')
      throw new Error(
        'Producer preparation did not establish a producer build plan.',
      );
    graph.declarationOutputs = await inputs.collect(() =>
      observeProducerOutputMappings(
        graph,
        config.rootDir,
        options.projectDependencyCaches?.analysisCache,
      ),
    );
    if (workflowMode() === 'active') inputs.compact();
    retainGraphExecutionInputs(graph, inputs);
    return graph;
  }, options.coreAnalysisWork);
}

function observeCorePreparation<T extends AnalyzedTsconfigGraph>(
  prepare: () => Promise<T>,
  coreAnalysisWork?: string,
): Promise<T> {
  const profile = currentProfile();
  if (profile === undefined) return prepare();
  const work = profile.start('graph.prepare.core');
  if (coreAnalysisWork !== undefined)
    profile.link('uses-result', work, coreAnalysisWork);
  return profile.inWork(work, async () => {
    try {
      const graph = await prepare();
      recordGraphPreparation(profile, graph, 'core', work);
      profile.finish(work, 'computed');
      return graph;
    } catch (error) {
      profile.fail(work, error, 'graph-preparation-failed');
      throw error;
    }
  });
}
