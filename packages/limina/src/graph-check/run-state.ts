import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  createFileOwnerLookup,
  type ProjectInfo,
} from '#core/import-graph/context';
import { prepareGraphProjectDependencies } from '../core/facts/graph-projects';
import { createManagedOutputDeclarationLookup } from '../core/import-graph/managed-output-provider';
import { joinTaskReads } from '../core/promise';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  type CheckCounter,
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import type {
  CaptureTaskReadView,
  TaskReadView,
} from '../preflight/task-read-view';
import {
  alignProjectOwnedFilesWithGeneratedGraph,
  createGeneratedGraphPathAliases,
  createGraphCheckManagedOutputProjectContexts,
  filterProjectInfoToActivatedRegion,
} from './check-context';
import { collectExpectedReferences } from './expected-reference-collection';
import type { GraphFinding } from './findings';
import { createGeneratedProjectCheckerNamesByPath } from './generated-project-paths';
import type { PreparedReferenceExpectations } from './reference-types';
import { type NormalizedGraphRules, normalizeGraphRules } from './rules';
import {
  GRAPH_CHECK_ITEM_NAMES,
  type RunGraphCheckImplOptions,
} from './runner-types';

export interface GraphCheckState {
  checks: CheckCounter;
  checkItems: ReturnType<typeof createCheckItemAccumulator>;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  graphRoute: Awaited<
    ReturnType<LiminaPreflightManager['ensureSourceGraphProjectExtensions']>
  >;
  graphRules: NormalizedGraphRules;
  options: RunGraphCheckImplOptions;
  readView: TaskReadView | undefined;
  referenceExpectations: PreparedReferenceExpectations;
  projectCheckerNamesByPath: Map<string, string>;
  projectConfigCache: CheckerProjectConfigCache;
  projectPaths: string[];
  projects: ProjectInfo[];
  projectsByPath: Map<string, ProjectInfo>;
  workspaceLookup: WorkspaceLookupIndex;
}

async function collectProjects(options: {
  providers: LiminaPreflightManager['providers'];
  projectPaths: string[];
  graphRoute: GraphCheckState['graphRoute'];
  workspaceLookup: WorkspaceLookupIndex;
}): Promise<ProjectInfo[]> {
  const projects = await joinTaskReads(
    options.projectPaths.map(async (projectPath) =>
      options.providers.tsconfig.getProject(
        projectPath,
        options.graphRoute.projectContextsByPath.get(projectPath),
      ),
    ),
  );

  return projects.map((project) =>
    filterProjectInfoToActivatedRegion(project, options.workspaceLookup),
  );
}

export async function createGraphCheckState(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<GraphCheckState> {
  const findings: GraphFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length,
    () => checks.value,
    { plannedItems: GRAPH_CHECK_ITEM_NAMES, progress: options.progress },
  );
  const preflight = resolvePreflight(config, options, 'graph:check');
  const readView = capture?.(preflight);
  const reads = readView?.queries ?? preflight;
  const generatedGraph = await reads.ensureGeneratedGraph();
  readView?.assertCurrent();
  const graphRoute = await reads.ensureSourceGraphProjectExtensions();
  const projectPaths = graphRoute.projectExtensionsByPath
    .keys()
    .toArray()
    .sort((left, right) => Number(left > right) - Number(left < right));
  const workspaceLookup = await reads.ensureWorkspaceLookupIndex();
  const projects = alignProjectOwnedFilesWithGeneratedGraph({
    generatedGraph,
    projects: await collectProjects({
      graphRoute,
      providers: reads.providers,
      projectPaths,
      workspaceLookup,
    }),
  });
  const projectsByPath = new Map(
    projects.map((project) => [project.configPath, project]),
  );
  const projectCheckerNamesByPath =
    createGeneratedProjectCheckerNamesByPath(generatedGraph);
  const packages = await reads.ensureWorkspacePackages();
  const graphRules = normalizeGraphRules({
    config,
    include: { deps: true, refs: true },
    packages,
    findings,
    projectPathAliases: createGeneratedGraphPathAliases(generatedGraph),
    projectPaths,
  });
  const managedOutputLookup = createManagedOutputDeclarationLookup(
    createGraphCheckManagedOutputProjectContexts({
      config,
      findings,
      projectCheckerNamesByPath,
      projects,
    }),
  );
  const providers = reads.providers;
  const projectDependencies = prepareGraphProjectDependencies({
    generatedGraph,
    managedOutputLookup,
    projects,
    providers,
    rootDir: config.rootDir,
    workspaceLookup,
  });
  const referenceExpectations = await collectExpectedReferences(
    {
      config,
      fileOwnerLookup: createFileOwnerLookup(projects),
      generatedGraph,
      graphRules,
      managedOutputLookup,
      packages,
      projectCheckerNamesByPath,
      projectPaths,
      projects,
      projectsByPath,
      workspaceLookup,
    },
    projectDependencies,
  );
  readView?.assertCurrent();
  const projectConfigCache =
    readView?.queries === undefined
      ? reads.providers.projectConfigs
      : readView.projectConfigs;
  readView?.observe('generatedGraph', generatedGraph);
  readView?.observe('sourceGraphProjectExtensions', graphRoute);
  readView?.observe('workspaceLookup', workspaceLookup);
  readView?.observe('workspacePackages', packages);
  readView?.observeProviders(providers);
  readView?.observeProjectConfigs(projectConfigCache);

  return {
    checks,
    checkItems,
    config,
    findings,
    generatedGraph,
    graphRoute,
    graphRules,
    options,
    readView,
    referenceExpectations,
    projectCheckerNamesByPath,
    projectConfigCache,
    projectPaths,
    projects,
    projectsByPath,
    workspaceLookup,
  };
}
