import { isBuildCapablePreset } from '#checkers';
import type {
  ResolvedCheckerConfig,
  ResolvedLiminaInputs,
} from '#config/runner';
import { appendRecords } from '#utils/collections';
import { toRelativePath } from '#utils/path';
import { workflowMode } from '#utils/workflow-mode';
import { OutputTargetError } from '../../domain/analysis/output-target';
import { createBuildArtifactScope } from '../../domain/artifacts/plan';
import { createProjectDependencyCaches } from '../project-dependencies/cache';
import type { ProjectDependencyCaches } from '../project-dependencies/contracts';
import type { WorkspaceRegionPathIndex } from '../workspace/validated-context';
import { finishAnalysisOutcome } from './analysis-outcome';
import {
  type BuildOutputDiagnostics,
  recordBuildOutputProblems,
} from './build-output-diagnostics';
import {
  assertGeneratedGraphAdmission,
  createCandidateBuildPlan,
} from './candidate-build-plan';
import { compareDependencyEdges } from './dependency-edge-order';
import { archiveAnalysisDiagnostics } from './diagnostic-budget';
import { readOutputDeclaration } from './generated/config-readers';
import {
  addDuplicateCheckerOwnershipProblems,
  addOverlappingCheckerEntryProblems,
} from './generated/validation';
import { mergeManifestEdges } from './manifest-edge-merge';
import { mergeNativeAnalysis } from './native-analysis-evidence';
import { createCheckerOutputGraph } from './output-graph';
import { createOutputTargetSelector } from './output-target';
import type { GeneratedGraphPreparationState } from './prepare-state';
import { getCheckerProjects } from './prepare-state';
import { createSourceProjectsByDtsPath } from './project-indexes';
import { addOutputBuildOwnerCollisionProblems } from './provider-selection';
import { createReferenceInference } from './reference-inference';
import { bindSourceCompleteness } from './source-completeness-seal';
import { createEmptySourceConfigCollection } from './source-config-collection';
import { addActivatedRegionSourceProjectProblems } from './source-projects';
import type {
  GovernedSourceUnit,
  PrepareGeneratedTsconfigGraphOptions,
} from './types';
function getAllProjects(
  state: GeneratedGraphPreparationState,
): ReturnType<typeof getCheckerProjects> {
  return state.projectsByChecker.values().toArray().flat();
}
function getAllGovernedSources(state: GeneratedGraphPreparationState) {
  return state.governedSourcesByChecker.values().toArray().flat();
}
function getCheckerGovernedSources(options: {
  checkerName: string;
  state: GeneratedGraphPreparationState;
}) {
  return options.state.governedSourcesByChecker.get(options.checkerName) ?? [];
}
function getCheckerPrimaryProjects(options: {
  checkerName: string;
  state: GeneratedGraphPreparationState;
}) {
  return options.state.primaryProjectsByChecker.get(options.checkerName) ?? [];
}
function addCheckerOwnershipProblems(options: {
  checkers: ResolvedCheckerConfig[];
  config: ResolvedLiminaInputs;
  projectConfigCache?: PrepareGeneratedTsconfigGraphOptions['projectConfigCache'];
  state: GeneratedGraphPreparationState;
}): void {
  const base = {
    checkerCollectionsByName: options.state.checkerCollectionsByName,
    checkers: options.checkers,
    problems: options.state.problems,
    rootDir: options.config.rootDir,
  };
  addOverlappingCheckerEntryProblems(base);
  addDuplicateCheckerOwnershipProblems(base);
}

function addProjectValidationProblems(options: {
  activatedRegions: WorkspaceRegionPathIndex;
  allProjects: ReturnType<typeof getAllProjects>;
  config: ResolvedLiminaInputs;
  projectDependencyCaches?: ProjectDependencyCaches;
  projectConfigCache?: PrepareGeneratedTsconfigGraphOptions['projectConfigCache'];
  state: GeneratedGraphPreparationState;
}): void {
  addActivatedRegionSourceProjectProblems({
    activatedRegions: options.activatedRegions,
    cache: options.projectDependencyCaches?.analysisCache,
    config: options.config,
    problems: options.state.problems,
    projects: options.allProjects,
  });
  addOutputBuildOwnerCollisionProblems({
    config: options.config,
    problems: options.state.problems,
    projects: options.allProjects,
  });
}

function addDeclarationCheckerInvariantProblems(options: {
  config: ResolvedLiminaInputs;
  state: GeneratedGraphPreparationState;
}): void {
  options.state.problems.push(
    ...options.state.dependencyEdges
      .filter(isInvalidDeclarationCheckerEdge)
      .map((edge) => formatDeclarationCheckerInvariant(options.config, edge)),
  );
}

function isInvalidDeclarationCheckerEdge(
  edge: GeneratedGraphPreparationState['dependencyEdges'][number],
): boolean {
  return (
    edge.kind === 'declaration-provider' &&
    (edge.fromChecker !== edge.toChecker || edge.cacheReuse !== 'reusable')
  );
}

function formatDeclarationCheckerInvariant(
  config: ResolvedLiminaInputs,
  edge: GeneratedGraphPreparationState['dependencyEdges'][number],
): string {
  return [
    'Build checker ownership invariant failed:',
    `  consumer: ${edge.fromChecker} (${toRelativePath(config.rootDir, edge.fromConfigPath)})`,
    `  provider: ${edge.toChecker} (${toRelativePath(config.rootDir, edge.toConfigPath)})`,
    `  import: ${edge.file} -> ${edge.importedSpecifier}`,
    '  reason: every internal declaration-provider edge must use one identical build checker and reusable cache domain.',
    '  fix: align checker ownership or split the declaration boundary.',
  ].join('\n');
}

function addInferredReferences(options: {
  activatedRegions: WorkspaceRegionPathIndex;
  allProjects: ReturnType<typeof getAllProjects>;
  allGovernedSources: ReturnType<typeof getAllGovernedSources>;
  checkers: ResolvedCheckerConfig[];
  config: ResolvedLiminaInputs;
  importAnalysisContext?: PrepareGeneratedTsconfigGraphOptions['importAnalysisContext'];
  projectDependencyCaches?: ProjectDependencyCaches;
  projectConfigCache?: PrepareGeneratedTsconfigGraphOptions['projectConfigCache'];
  state: GeneratedGraphPreparationState;
}): void {
  const checkers =
    options.state.purpose === 'producer-build'
      ? options.checkers.filter((checker) => isBuildCapablePreset(checker.name))
      : options.checkers;
  if (checkers.length === 0) return;
  const inferCheckerReferences = createReferenceInference({
    activatedRegions: options.activatedRegions,
    config: options.config,
    importAnalysisContext: options.importAnalysisContext,
    ownerGovernedSources: options.allGovernedSources,
    ownerProjects: options.allProjects,
    projectDependencyCaches: options.projectDependencyCaches,
    svelteConsumerView: options.state.svelteConsumerView,
  });
  for (const checker of checkers) {
    const collection = inferCheckerReferences({
      governedSources: getCheckerGovernedSources({
        checkerName: checker.name,
        state: options.state,
      }),
      primaryProjects: getCheckerPrimaryProjects({
        checkerName: checker.name,
        state: options.state,
      }),
      projects: getCheckerProjects({ checker, state: options.state }),
    });
    mergeNativeAnalysis(options.state.dependencyAnalysis, collection.analysis);
    appendRecords(options.state.problems, collection.problems);
    appendRecords(options.state.dependencyEdges, collection.dependencyEdges);
  }
}

function formatFrameworkOutputProblem(options: {
  config: ResolvedLiminaInputs;
  unit: GovernedSourceUnit;
}): string {
  const families = options.unit.frameworkCapabilities
    .map((capability) => capability.family)
    .join(', ');
  return [
    'Framework source configs cannot declare Limina application outputs:',
    `  config: ${toRelativePath(options.config.rootDir, options.unit.configPath)}`,
    `  capabilities: ${families}`,
    '  field: liminaOptions.outputs',
    '  reason: Limina only projects TypeScript declaration builds and does not build Astro or Svelte applications.',
    '  fix: remove liminaOptions.outputs and run the framework application build with its owning framework tool.',
  ].join('\n');
}

function addFrameworkOutputProblems(options: {
  config: ResolvedLiminaInputs;
  governedSources: readonly GovernedSourceUnit[];
  problems: string[];
  buildOutputDiagnostics?: BuildOutputDiagnostics;
}): void {
  for (const unit of options.governedSources) {
    if (unit.frameworkCapabilities.length === 0) continue;
    const output = readOutputDeclaration(options.config, unit.configPath);
    if (output.outputs !== null)
      recordBuildOutputProblems(
        { ...options, sourceConfigPath: unit.configPath },
        [formatFrameworkOutputProblem({ config: options.config, unit })],
      );
  }
}

function synchronizeBuildProjectionSolutions(
  state: GeneratedGraphPreparationState,
): void {
  for (const [checkerName, governedSources] of state.governedSourcesByChecker) {
    const unitByBuildPath = new Map(
      governedSources.flatMap((unit) => {
        const projection = unit.buildProjection;
        return 'buildConfigPath' in projection
          ? [[projection.buildConfigPath, unit] as const]
          : [];
      }),
    );
    const solutions = state.solutionsByChecker.get(checkerName) ?? [];
    for (const solution of solutions) {
      const unit = unitByBuildPath.get(solution.buildConfigPath);
      if (unit === undefined) continue;
      const projection = unit.buildProjection;
      solution.references = new Set(
        'dtsConfigPath' in projection ? [projection.dtsConfigPath] : [],
      );
    }
  }
}

function addCheckerOutputGraph(options: {
  allProjectsByDtsPath: ReturnType<typeof createSourceProjectsByDtsPath>;
  checker: ResolvedCheckerConfig;
  config: ResolvedLiminaInputs;
  state: GeneratedGraphPreparationState;
}): void {
  const collection =
    options.state.checkerCollectionsByName.get(options.checker.name) ??
    createEmptySourceConfigCollection([]);
  const projects = getCheckerProjects(options);
  const selected = options.state.outputSelection;
  const outputGraph = createCheckerOutputGraph({
    scope: selected?.scope,
    allProjectsByDtsPath: options.allProjectsByDtsPath,
    checker: options.checker,
    collection,
    config: options.config,
    problems: options.state.problems,
    projects:
      selected === undefined
        ? projects
        : projects.filter((project) =>
            selected.sourceConfigPaths.has(project.configPath),
          ),
  });
  options.state.configToOutputBuildByChecker.set(
    options.checker.name,
    outputGraph.configToOutputBuild,
  );
  options.state.outputDeclarationCopiesByChecker.set(
    options.checker.name,
    outputGraph.outputDeclarationCopies,
  );
  options.state.outputProjectsByChecker.set(
    options.checker.name,
    outputGraph.outputProjects,
  );
  options.state.outputSolutionsByChecker.set(
    options.checker.name,
    outputGraph.outputSolutions,
  );
}

function addCheckerOutputGraphs(options: {
  allProjects: ReturnType<typeof getAllProjects>;
  checkers: ResolvedCheckerConfig[];
  config: ResolvedLiminaInputs;
  state: GeneratedGraphPreparationState;
}): void {
  const allProjectsByDtsPath = createSourceProjectsByDtsPath(
    options.allProjects,
  );
  const { state, config } = options;
  const request = state.outputBuild;
  if (request !== undefined) {
    if (state.problems.length > 0) return;
    const { sourceConfigPath } = request;
    const target = createOutputTargetSelector({ state, config })(
      sourceConfigPath,
    );
    if (target.kind === 'problem') throw new OutputTargetError(target.problem);
    state.outputSelection = {
      sourceConfigPaths: target.sourceConfigPaths,
      scope: createBuildArtifactScope({
        rootDir: config.rootDir,
        checkerName: target.checkerName,
        sourceConfigPath,
      }),
    };
  }
  for (const checker of options.checkers) {
    if (
      state.outputSelection &&
      checker.name !== state.outputSelection.scope.checkerName
    )
      continue;
    addCheckerOutputGraph({
      allProjectsByDtsPath,
      checker,
      config: options.config,
      state: options.state,
    });
  }
}

export function analyzeAndCompleteGeneratedGraph(options: {
  activatedRegions: WorkspaceRegionPathIndex;
  checkers: ResolvedCheckerConfig[];
  config: ResolvedLiminaInputs;
  importAnalysisContext?: PrepareGeneratedTsconfigGraphOptions['importAnalysisContext'];
  projectDependencyCaches?: ProjectDependencyCaches;
  projectConfigCache?: PrepareGeneratedTsconfigGraphOptions['projectConfigCache'];
  state: GeneratedGraphPreparationState;
}): void {
  addCheckerOwnershipProblems(options);
  const allProjects = getAllProjects(options.state);
  const allGovernedSources = getAllGovernedSources(options.state);
  addProjectValidationProblems({
    ...options,
    allProjects,
  });
  addFrameworkOutputProblems({
    buildOutputDiagnostics: options.state.outputBuild?.diagnostics,
    config: options.config,
    governedSources: allGovernedSources,
    problems: options.state.problems,
  });
  addInferredReferences({
    ...options,
    allGovernedSources,
    allProjects,
  });
  if (options.state.purpose === 'producer-build') {
    const producers = new Set<string>(
      options.checkers
        .filter((checker) => isBuildCapablePreset(checker.name))
        .map((checker) => checker.name),
    );
    for (const edge of options.state.dependencyEdges) {
      if (producers.has(edge.fromChecker) && !producers.has(edge.toChecker))
        options.state.problems.push(
          `Producer build closure requires a non-emitting checker: ${edge.fromConfigPath} -> ${edge.toConfigPath} (${edge.toChecker}).`,
        );
    }
  }
  synchronizeBuildProjectionSolutions(options.state);
  addDeclarationCheckerInvariantProblems(options);
  addCheckerOutputGraphs({ ...options, allProjects });
  if (workflowMode() === 'active')
    mergeManifestEdges(options.state.dependencyEdges);
  else options.state.dependencyEdges.sort(compareDependencyEdges);
  const { dependencyAnalysis: analysis } = options.state;
  analysis.candidate = createCandidateBuildPlan(
    options.state.purpose === 'producer-build'
      ? allGovernedSources.filter((source) =>
          isBuildCapablePreset(source.primaryCheckerName),
        )
      : allGovernedSources,
    options.state.dependencyEdges,
  );
  const candidateConfigPaths = new Set(analysis.candidate.configPaths);
  for (const [configPath, ownership] of options.state.checkerOwnershipPlan
    .typeConfigs) {
    if (
      options.state.purpose === 'producer-build' &&
      ownership.finalOwner !== undefined &&
      !isBuildCapablePreset(ownership.finalOwner)
    )
      continue;
    if (!candidateConfigPaths.has(configPath))
      options.state.problems.push(
        `Selected source config is missing from the build candidate: ${configPath}`,
      );
  }
  appendRecords(analysis.diagnostics, options.state.problems);
  analysis.diagnostics = [...new Set(analysis.diagnostics)];
  finishAnalysisOutcome(
    analysis,
    options.projectDependencyCaches ?? createProjectDependencyCaches(),
    {
      scope: 'generated-graph',
      state: options.state.problems.length === 0 ? 'compliant' : 'violations',
      diagnostics: [...options.state.problems],
    },
  );
  bindSourceCompleteness(analysis, options.projectDependencyCaches);
  if (analysis.complete && options.state.problems.length === 0)
    archiveAnalysisDiagnostics(analysis);
}

export function validateAndCompleteGeneratedGraph(
  options: Parameters<typeof analyzeAndCompleteGeneratedGraph>[0],
): void {
  analyzeAndCompleteGeneratedGraph(options);
  assertGeneratedGraphAdmission({
    ...options,
    allowPendingFinalValidation: true,
  });
}
