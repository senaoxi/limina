import { isSourceKnipEnabled, type ResolvedLiminaInputs } from '#config/runner';
import { workflowMode } from '#utils/workflow-mode';
import { setImmediate } from 'node:timers/promises';
import type { AnalysisMetricsRecorder } from '../../application/analysis/analysis-run';
import { currentProfile } from '../../application/analysis/observability';
import { LiminaStructuredError } from '../../check-reporting/errors';
import type { NativeEvidenceSnapshot } from '../../domain/analysis/native-evidence';
import { AnalysisInputDriftError } from '../analysis-cache/contracts';
import { completeFrameworkExecutionInputs } from '../analysis-cache/framework-execution-inputs';
import { observeAsyncWork, observeWork } from '../analysis-profile';
import type {
  NativeContextArchiveBinding,
  ProjectDependencyCaches,
} from '../project-dependencies/contracts';
import { nativeRuntimeReceiptMemo } from '../project-dependencies/native-runtime-receipts';
import type { TypeScriptSemanticDependencyContext } from '../typescript-semantic/contracts';
import { observationErrorDetail } from '../typescript-semantic/native-observation-failure';
import type { ValidatedWorkspaceContext } from '../workspace/validated-context';
import { CandidateAdmissionUnavailable } from './analysis-admission';
import { retainAnalysisFailure } from './analysis-failure';
import { finishAnalysisOutcome } from './analysis-outcome';
import { archiveSourceAnalysis } from './archive-source-analysis';
import { assertGeneratedGraphAdmission } from './candidate-build-plan';
import {
  bindCandidateCompleteness,
  sealCandidateCompleteness,
} from './candidate-completeness-seal';
import { coreCollectionRun } from './core-collection-run';
import {
  type DeclarationValidationTarget,
  validateDeclarationContexts,
} from './declaration-context-validation';
import { finalizeGeneratedGraph } from './finalize-generated-graph';
import { prepareGeneratedKnipPackageConfigs } from './generated-knip';
import { assertGeneratedReferenceBinding } from './generated-reference-binding';
import {
  createModuleProjectionCache,
  type ModuleProjectionCache,
} from './module-projection';
import { markPublishedNativeAnalysis } from './native-analysis-evidence';
import { proveOutputProjection } from './output-projection';
import {
  createStagedOutputView,
  type StagedOutputView,
} from './output-projection-context';
import type {
  createGeneratedGraphPreparationState,
  GeneratedGraphPreparationState,
} from './prepare-state';
import { attachCycleDiagnosticGraph } from './problems';
import {
  activeProducerHandoff,
  type ProducerDeclarationTargetProof,
  recordProducerDeclarationProofs,
} from './producer-handoff';
import { assertProducerBuildReceipt } from './producer-receipt';
import { validateStagedReferences } from './reference-validation';
import { sourceCompletenessSeal } from './source-completeness-seal';
import type {
  DependencyAnalysisResult,
  PreparedTsconfigGraph,
  PrepareGeneratedTsconfigGraphOptions,
  SourceProject,
} from './types';
import {
  retainVueExecutionReceipts,
  type VueExecutionReceipts,
} from './vue-execution-receipt';
import { writeGeneratedGraphConfigs } from './write-generated-graph';

export async function finishPreparedGraph(input: {
  isAnalysisOnly: boolean;
  checkers: Parameters<typeof prepareGeneratedKnip>[0]['checkers'];
  config: ResolvedLiminaInputs;
  state: ReturnType<typeof createGeneratedGraphPreparationState>;
  workspaceContext: ValidatedWorkspaceContext;
  options: PrepareGeneratedTsconfigGraphOptions;
  projectDependencyCaches: ProjectDependencyCaches;
}): Promise<PreparedTsconfigGraph | DependencyAnalysisResult> {
  const {
    config,
    checkers,
    state,
    options,
    workspaceContext,
    projectDependencyCaches,
  } = input;
  if (input.isAnalysisOnly) {
    if (
      workflowMode() === 'active' &&
      state.dependencyAnalysis.complete &&
      sourceCompletenessSeal(state.dependencyAnalysis) === undefined
    )
      throw new CandidateAdmissionUnavailable([
        'Source compilation evidence is incomplete.',
      ]);
    markPublishedNativeAnalysis(
      state.dependencyAnalysis,
      projectDependencyCaches,
    );
    return state.dependencyAnalysis;
  }
  if (releaseReferenceInferenceMemos(projectDependencyCaches, state) > 0)
    await setImmediate();
  state.sourceConfigCoverage = projectDependencyCaches.sourceConfigCoverage;
  const generatedKnip = prepareGeneratedKnip({
    checkers,
    config,
    state,
    workspaceContext,
  });
  await writeGeneratedGraphConfigs({
    cache: projectDependencyCaches.analysisCache,
    checkers,
    config,
    generatedKnip,
    state,
  });
  validateStagedReferences(state);
  const moduleProjectionCache = createModuleProjectionCache(
    projectDependencyCaches.analysisCache,
    state.writeContext.files,
  );
  await observeOutputProjections(
    state,
    projectDependencyCaches,
    moduleProjectionCache,
  );
  const observer = currentProfile();
  const capturedDeclarationProofs =
    state.purpose === 'producer-build'
      ? new Map<string, ProducerDeclarationTargetProof>()
      : undefined;
  const handoffDeclarationProofs =
    state.purpose === 'complete'
      ? activeProducerHandoff(projectDependencyCaches)?.declarationProofs
      : undefined;
  const vueExecutionReceipts = await observeAsyncWork(
    observer,
    'graph.validate.declaration-contexts',
    () =>
      validateStagedDeclarationContexts(
        state,
        projectDependencyCaches.metrics,
        moduleProjectionCache,
        {
          handoffProofs: handoffDeclarationProofs,
          captureProofs: capturedDeclarationProofs,
        },
      ),
  );
  const run = coreCollectionRun(projectDependencyCaches);
  if (run.transaction !== 'failed') run.transaction = 'completed';
  observeWork(observer, 'graph.finish.analysis-outcome', () =>
    finishAnalysisOutcome(
      state.dependencyAnalysis,
      projectDependencyCaches,
      state.dependencyAnalysis.outcome!.governance,
    ),
  );
  const completenessGap =
    workflowMode() === 'legacy'
      ? undefined
      : await sealCandidateCompleteness(state, options.producerBuildReceipt);
  if (completenessGap !== undefined && workflowMode() === 'active')
    run.transactionFailures.push(completenessGap);
  try {
    assertGeneratedGraphAdmission({ config, state, completenessGap });
  } catch (error) {
    const outcome = state.dependencyAnalysis.outcome;
    const isCycleOnly =
      error instanceof LiminaStructuredError &&
      outcome !== undefined &&
      outcome.governance.state !== 'violations' &&
      outcome.buildAdmission.state === 'denied' &&
      outcome.buildAdmission.reasons.length > 0 &&
      outcome.buildAdmission.reasons.every((reason) =>
        reason.startsWith('Generated project reference cycle:'),
      );
    if (isCycleOnly) {
      const diagnosticGraph = await finalizeGeneratedGraph({
        artifactNamespace: options.artifactNamespace,
        checkers,
        config,
        generatedKnip,
        state,
      });
      diagnosticGraph.dependencyAnalysis = state.dependencyAnalysis;
      diagnosticGraph.sourceConfigCoverage =
        projectDependencyCaches.sourceConfigCoverage;
      attachCycleDiagnosticGraph(error, diagnosticGraph);
    }
    throw error;
  }
  const result = await observeAsyncWork(
    observer,
    'graph.finalize.artifacts',
    () =>
      finalizeGeneratedGraph({
        artifactNamespace: options.artifactNamespace,
        checkers,
        config,
        generatedKnip,
        state,
      }),
  );
  result.dependencyAnalysis = state.dependencyAnalysis;
  result.sourceConfigCoverage = projectDependencyCaches.sourceConfigCoverage;
  retainVueExecutionReceipts(result, vueExecutionReceipts);
  if (
    capturedDeclarationProofs !== undefined &&
    state.dependencyAnalysis.declarationValidation?.state === 'admitted'
  )
    recordProducerDeclarationProofs(result, capturedDeclarationProofs);
  observeWork(observer, 'graph.validate.reference-bindings', () =>
    assertGeneratedReferenceBinding(result, config),
  );
  if (options.producerBuildReceipt !== undefined) {
    assertProducerBuildReceipt(options.producerBuildReceipt, result);
    result.producerBuildReceipt = options.producerBuildReceipt;
  }
  if (result.purpose === 'complete')
    await completeFrameworkExecutionInputs(result, config);
  if (workflowMode() !== 'legacy') bindCandidateCompleteness(result, state);
  return result;
}

/** Reference inference has consumed these views. An archived source context
 * keeps its exact runtime lookup binding and can be borrowed later. */
function releaseReferenceInferenceMemos(
  caches: ProjectDependencyCaches,
  state: ReturnType<typeof createGeneratedGraphPreparationState>,
): number {
  caches.referenceFacts?.clear();
  const { analysisCache, nativeContextsByConfig } = caches;
  if (analysisCache === undefined || nativeContextsByConfig === undefined)
    return 0;
  const released = new Set<TypeScriptSemanticDependencyContext>();
  const matched = new Map<
    NativeEvidenceSnapshot,
    NativeContextArchiveBinding
  >();
  for (const [key, memo] of nativeContextsByConfig) {
    if (memo.kind !== 'live' || memo.binding === undefined) continue;
    const { binding } = memo;
    if (
      !analysisCache.hasArchivedContext(
        binding.recordId,
        binding.evidenceContextId,
      )
    )
      continue;
    nativeContextsByConfig.set(key, {
      kind: 'archived',
      binding,
      runtimeReceipts: nativeRuntimeReceiptMemo(memo.context),
    });
    released.add(memo.context);
    const snapshot = memo.context.nativeEvidence;
    if (snapshot !== undefined) matched.set(snapshot, binding);
  }
  if (released.size === 0) return 0;
  for (const [key, context] of caches.typeScriptSemanticFactsCache)
    if (released.has(context)) caches.typeScriptSemanticFactsCache.delete(key);
  const isReleased = (context: TypeScriptSemanticDependencyContext) =>
    released.has(context);
  const resolvers = caches.runtimeSourceResolvers?.values() ?? [];
  for (const resolver of resolvers) resolver.releaseNativeContext(isReleased);
  return archiveSourceAnalysis(state, caches, matched);
}

function prepareGeneratedKnip(options: {
  checkers: Parameters<
    typeof prepareGeneratedKnipPackageConfigs
  >[0]['checkers'];
  config: ResolvedLiminaInputs;
  state: ReturnType<typeof createGeneratedGraphPreparationState>;
  workspaceContext: ValidatedWorkspaceContext;
}): ReturnType<typeof prepareGeneratedKnipPackageConfigs> {
  if (!isSourceKnipEnabled(options.config)) {
    return { configs: [], diagnostics: [] };
  }
  return prepareGeneratedKnipPackageConfigs({
    checkers: options.checkers,
    config: options.config,
    configToOutputBuildByChecker: options.state.configToOutputBuildByChecker,
    workspacePackages: options.workspaceContext.packages,
    workspaceContext: options.workspaceContext,
  });
}

function validateStagedDeclarationContexts(
  state: GeneratedGraphPreparationState,
  metrics?: AnalysisMetricsRecorder,
  moduleProjectionCache?: ModuleProjectionCache,
  handoff?: {
    handoffProofs?: ReadonlyMap<string, ProducerDeclarationTargetProof>;
    captureProofs?: Map<string, ProducerDeclarationTargetProof>;
  },
): Promise<VueExecutionReceipts> {
  const targets: DeclarationValidationTarget[] = [];
  for (const projects of state.projectsByChecker.values())
    for (const project of projects)
      targets.push({
        sourceConfig: project.configPath,
        generatedConfig: project.dtsConfigPath,
        checker: project.checkerName,
        executionRoot:
          project.context.vueSemanticIdentity?.projectRootDir ??
          state.writeContext.rootDir,
        preset: project.checkerName,
      });
  for (const projects of state.outputProjectsByChecker.values())
    for (const project of projects)
      targets.push({
        sourceConfig: project.configPath,
        generatedConfig: project.outputConfigPath,
        checker: project.checkerName,
        executionRoot:
          project.context.vueSemanticIdentity?.projectRootDir ??
          state.writeContext.rootDir,
        preset: project.checkerName,
        outputProjection: project.outputProjections?.find(
          (receipt) => receipt.generatedConfig === project.outputConfigPath,
        ),
      });
  return validateDeclarationContexts({
    analysis: state.dependencyAnalysis,
    dependencyEdges: state.dependencyEdges,
    files: state.writeContext.files,
    moduleProjectionCache,
    coverage: state.sourceConfigCoverage,
    targets,
    metrics,
    handoffProofs: handoff?.handoffProofs,
    captureProofs: handoff?.captureProofs,
  });
}

async function observeOutputProjections(
  state: GeneratedGraphPreparationState,
  caches: ProjectDependencyCaches,
  moduleProjectionCache?: ModuleProjectionCache,
): Promise<void> {
  const staged = createStagedOutputView(state.writeContext.files);
  for (const projects of state.outputProjectsByChecker.values()) {
    for (const project of projects) {
      await observeOutput({
        state,
        caches,
        project,
        staged,
        moduleProjectionCache,
      });
      if (workflowMode() === 'active') await setImmediate();
    }
  }
}

async function observeOutput(input: {
  state: GeneratedGraphPreparationState;
  caches: ProjectDependencyCaches;
  project: SourceProject;
  staged: StagedOutputView;
  moduleProjectionCache?: ModuleProjectionCache;
}): Promise<void> {
  try {
    const observer = currentProfile();
    const project = observer?.project(input.project.configPath);
    const receipt = await observeAsyncWork(
      observer,
      'graph-projection',
      () =>
        proveOutputProjection({
          ...input,
          cache: input.caches.analysisCache,
          metrics: input.caches.metrics,
        }),
      undefined,
      project === undefined ? undefined : ['project', project],
    );
    (input.project.outputProjections ??= []).push(receipt);
  } catch (error) {
    if (error instanceof AnalysisInputDriftError) throw error;
    input.state.dependencyAnalysis.diagnostics.push(
      observationErrorDetail(error),
    );
    retainAnalysisFailure(input.caches, error, input.project.configPath);
  }
}
