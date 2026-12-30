import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaInputs } from '#config/runner';
import type { ImportAnalysisContext } from '#core/import-analysis/runner';
import { toRelativePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { analysisStart } from '#utils/workflow-notifications';
import { currentProfile } from '../../application/analysis/observability';
import { LiminaStructuredError } from '../../check-reporting/errors';
import { observeAsyncWork, observeWork } from '../analysis-profile';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import { createProjectDependencyCaches } from '../project-dependencies/runner';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { CandidateAdmissionUnavailable } from './analysis-admission';
import { assertCollectedExecution } from './analysis-failure';
import type { BuildOutputDiagnostics } from './build-output-diagnostics';
import { colorBuildCheckerComponents } from './checker-build-coloring';
import {
  collectCheckerDependencyFacts,
  createOwnershipDependenciesByConfig,
} from './checker-ownership-dependencies';
import {
  type CheckerOwnershipDiscovery,
  createOwnershipSelections,
  discoverCheckerOwnership,
} from './checker-ownership-discovery';
import {
  addLocalCheckerRequirement,
  assertOwnershipPhase,
} from './checker-ownership-evidence';
import { promoteFrameworkOwners } from './checker-ownership-promotion';
import { validateFrameworkPromotionReferences } from './checker-ownership-promotion-constraints';
import type { TypeConfigOwnershipState } from './checker-ownership-types';
import { validateFrozenSemanticAuthorities } from './checker-semantic-authority';
import { collectionGeneration } from './collection-generation';
import {
  coreCollectionRun,
  recordFrameworkInferenceAmbiguities,
} from './core-collection-run';
import { createGeneratedGraphStructuredError } from './problems';
import { hasSealedSourceWork } from './source-completeness-seal';
import type {
  CheckerSelectionResolution,
  CoreAnalysisPhase,
  CoreAnalysisPhaseObserver,
} from './types';

function applyVuePromotion(options: {
  config: ResolvedLiminaInputs;
  consumer: TypeConfigOwnershipState;
  consumerPath: string;
  providerPath: string;
}): void {
  const problem = addLocalCheckerRequirement({
    config: options.config,
    evidence: {
      checker: 'vue-tsc',
      configPath: options.consumerPath,
      detail: `consumer depends on Vue provider ${toRelativePath(options.config.rootDir, options.providerPath)}`,
      source: 'vue-promotion',
    },
    state: options.consumer,
  });
  if (problem === null) return;
  throw createGeneratedGraphStructuredError({
    config: options.config,
    fallback: 'Failed to promote Vue checker ownership.',
    problems: [problem],
  });
}

function isVueProvider(
  discovery: CheckerOwnershipDiscovery,
  providerPath: string,
): boolean {
  const provider = discovery.plan.typeConfigs.get(providerPath);
  return (
    provider !== undefined &&
    provider.localOwner.kind === 'resolved' &&
    provider.localOwner.checker === 'vue-tsc'
  );
}

function runVuePromotion(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
}): void {
  const dependenciesByConsumer = createOwnershipDependenciesByConfig({
    discovery: options.discovery,
  });
  let isChanged = true;
  while (isChanged) {
    isChanged = false;
    for (const [consumerPath, dependencies] of dependenciesByConsumer) {
      const consumer = options.discovery.plan.typeConfigs.get(consumerPath);
      if (consumer === undefined || consumer.localOwner.kind === 'resolved')
        continue;
      const providerPath = [...dependencies].find((candidate) =>
        isVueProvider(options.discovery, candidate),
      );
      if (providerPath === undefined) continue;
      applyVuePromotion({ ...options, consumer, consumerPath, providerPath });
      isChanged = true;
    }
    if (isChanged)
      validateOwnershipConstraints({
        config: options.config,
        discovery: options.discovery,
        phase: 'directed Vue promotion',
      });
  }
}

function validateOwnershipConstraints(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
  phase: string;
}): void {
  const problems = options.discovery.plan.typeConfigs
    .values()
    .flatMap((state) =>
      state.authoritativeOwner !== undefined &&
      state.localOwner.kind === 'resolved' &&
      state.authoritativeOwner !== state.localOwner.checker
        ? [
            `Checker ownership conflict: ${state.configPath}: ${state.authoritativeOwner} != ${state.localOwner.checker}`,
          ]
        : [],
    )
    .toArray();
  assertOwnershipPhase({
    config: options.config,
    fallback: `Checker ownership conflict after ${options.phase}.`,
    problems,
  });
}

function finalizeOwnership(options: {
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
}): void {
  const { plan, autoChecker } = options.discovery;
  const observer = currentProfile();
  for (const state of plan.typeConfigs.values()) {
    state.finalOwner =
      state.localOwner.kind === 'resolved'
        ? state.localOwner.checker
        : autoChecker;
  }
  validateOwnershipConstraints({ ...options, phase: 'source finalization' });
  for (const state of plan.typeConfigs.values())
    observer?.project(state.configPath, {
      executionChecker: state.finalOwner,
      role: 'source',
      seenVia: 'checker-ownership',
    });
}

interface CheckerOwnershipOptions {
  activatedRegions: WorkspaceRegionPathIndex;
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  config: ResolvedLiminaInputs;
  importAnalysisContext: ImportAnalysisContext;
  onPhase?: CoreAnalysisPhaseObserver;
  projectDependencyCaches?: ProjectDependencyCaches;
  projectConfigCache?: CheckerProjectConfigCache;
  workspaceSourceConfigPaths: readonly string[];
}

async function withAsyncPhase<T>(
  onPhase: CoreAnalysisPhaseObserver | undefined,
  phase: CoreAnalysisPhase,
  run: () => Promise<T>,
): Promise<T> {
  const handle = onPhase?.(phase);
  try {
    const result = await run();
    handle?.pass();
    return result;
  } catch (error) {
    handle?.fail();
    throw error;
  }
}

function withSyncPhase<T>(
  onPhase: CoreAnalysisPhaseObserver | undefined,
  phase: CoreAnalysisPhase,
  run: () => T,
): T {
  const handle = onPhase?.(phase);
  try {
    const result = run();
    handle?.pass();
    return result;
  } catch (error) {
    handle?.fail();
    throw error;
  }
}

export async function prepareCheckerOwnership(
  options: CheckerOwnershipOptions,
): Promise<CheckerSelectionResolution> {
  const observer = currentProfile();
  const scoped = {
    ...options,
    projectDependencyCaches:
      options.projectDependencyCaches ?? createProjectDependencyCaches(),
  };
  analysisStart(collectionGeneration(scoped.projectDependencyCaches));
  const discovery = await withAsyncPhase(
    options.onPhase,
    'ownership-discovery',
    () =>
      observeAsyncWork(observer, 'checker-ownership-discovery', () =>
        discoverCheckerOwnership(scoped),
      ),
  );
  return resolveCheckerOwnership(scoped, discovery);
}

async function resolveCheckerOwnership(
  options: CheckerOwnershipOptions,
  discovery: CheckerOwnershipDiscovery,
): Promise<CheckerSelectionResolution> {
  const observer = currentProfile();
  discovery.collectionProblems ??= [];
  deferOwnershipProblems(discovery, () =>
    validateOwnershipConstraints({
      config: options.config,
      discovery,
      phase: 'config evidence',
    }),
  );
  if (options.projectDependencyCaches !== undefined)
    recordFrameworkInferenceAmbiguities(
      options.projectDependencyCaches,
      discovery.ambiguities ?? [],
    );
  await withAsyncPhase(options.onPhase, 'dependency-analysis', () =>
    collectFrozenDependencyFacts(options, discovery),
  );
  if (options.projectDependencyCaches)
    coreCollectionRun(options.projectDependencyCaches).closed = true;
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Failed to resolve checker governance.',
    problems: discovery.collectionProblems,
  });
  assertCollectedExecution(options.projectDependencyCaches);
  if (discovery.collectionInputFailure !== undefined)
    throw discovery.collectionInputFailure;
  if (
    !options.projectDependencyCaches ||
    !hasSealedSourceWork(options.projectDependencyCaches, discovery.plan)
  )
    throw new CandidateAdmissionUnavailable([
      'Source completeness is unavailable before ownership finalization.',
    ]);
  withSyncPhase(options.onPhase, 'ownership-finalization', () =>
    observeWork(observer, 'checker-ownership-finalization', () =>
      finalizeLockedOwnership({
        buildOutputDiagnostics: options.buildOutputDiagnostics,
        config: options.config,
        discovery,
        analysis: options.projectDependencyCaches?.analysisCache,
      }),
    ),
  );
  return {
    frozenProjectsByConfigPath: discovery.frozenProjectsByConfigPath,
    ownershipPlan: discovery.plan,
    selections: createOwnershipSelections({
      config: options.config,
      discovery,
    }),
  };
}

export function finalizeLockedOwnership(options: {
  analysis?: ProjectDependencyCaches['analysisCache'];
  buildOutputDiagnostics?: BuildOutputDiagnostics;
  config: ResolvedLiminaInputs;
  discovery: CheckerOwnershipDiscovery;
}): void {
  const { discovery } = options;
  discovery.plan.coloringInputs = {
    version: 1,
    seeds: structuredClone(discovery.plan.typeConfigs),
  };
  if (workflowMode() === 'active') {
    promoteFrameworkOwners({
      analysis: options.analysis,
      config: options.config,
      discovery,
    });
    assertOwnershipPhase({
      config: options.config,
      fallback:
        'Failed to retain references after framework checker promotion.',
      problems: validateFrameworkPromotionReferences({
        buildOutputDiagnostics: options.buildOutputDiagnostics,
        config: options.config,
        discovery,
      }),
    });
  } else runVuePromotion({ config: options.config, discovery });
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Failed to color build checker declaration components.',
    problems: colorBuildCheckerComponents({
      analysis: options.analysis,
      config: options.config,
      discovery,
    }),
  });
  validateOwnershipConstraints({
    config: options.config,
    discovery,
    phase: 'build checker component coloring',
  });
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Checker build coloring changed frozen semantic authority.',
    problems: validateFrozenSemanticAuthorities({
      config: options.config,
      states: discovery.plan.typeConfigs.values(),
    }),
  });
  finalizeOwnership({ config: options.config, discovery });
  assertOwnershipPhase({
    config: options.config,
    fallback: 'Final checker ownership changed frozen semantic authority.',
    problems: validateFrozenSemanticAuthorities({
      config: options.config,
      states: discovery.plan.typeConfigs.values(),
    }),
  });
}

async function collectFrozenDependencyFacts(
  options: CheckerOwnershipOptions,
  discovery: CheckerOwnershipDiscovery,
): Promise<void> {
  const collect = () =>
    collectCheckerDependencyFacts({
      config: options.config,
      discovery,
      importAnalysis: options.importAnalysisContext,
      projectDependencyCaches: options.projectDependencyCaches,
    });
  const observer = currentProfile();
  if (observer === undefined) {
    discovery.collectionProblems!.push(...(await collect()));
    return;
  }
  const work = observer.start('locked-dependency-analysis');
  try {
    const problems = await observer.inWork(work, collect);
    observer.finish(work);
    discovery.collectionProblems!.push(...problems);
  } catch (error) {
    observer.fail(work, error);
    throw error;
  }
}

function deferOwnershipProblems(
  discovery: CheckerOwnershipDiscovery,
  collect: () => void,
): void {
  try {
    collect();
  } catch (error) {
    if (!(error instanceof LiminaStructuredError)) throw error;
    discovery.collectionProblems!.push(error.message);
  }
}
