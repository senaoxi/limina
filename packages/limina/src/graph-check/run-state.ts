import type { CheckerProjectConfigCache } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  createFileOwnerLookup,
  type ProjectInfo,
} from '#core/import-graph/context';
import { currentProfile } from '../application/analysis/observability';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import { reportGovernanceWork } from '../execution/progress';
import {
  type CheckCounter,
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import {
  type GraphVerdictCacheData,
  readVerdictCache,
  verdictCacheRevision,
} from '../governance/verdict-cache';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import {
  getHydratedGraphBinding,
  governancePublication,
  readGovernanceFacts,
} from '../preflight/daemon-bridge';
import type {
  CaptureTaskReadView,
  TaskReadView,
} from '../preflight/task-read-view';
import { collectExpectedReferences } from './expected-reference-collection';
import type { GraphFinding } from './findings';
import type { GraphVerdicts } from './incremental';
import {
  graphProjectPaths,
  graphVerdictScope,
  prepareGraphContext,
} from './plan';
import type { NormalizedGraphRules } from './rules';
import {
  GRAPH_CHECK_ITEM_NAMES,
  type RunGraphCheckImplOptions,
} from './runner-types';
import type { referencePackageTargets } from './workspace-reference-dependencies';

interface GraphRun {
  generatedGraph: GeneratedTsconfigGraphResult;
  checks: CheckCounter;
  checkItems: ReturnType<typeof createCheckItemAccumulator>;
  config: ResolvedLiminaConfig;
  findings: GraphFinding[];
  graphRoute: Awaited<
    ReturnType<LiminaPreflightManager['ensureSourceGraphProjectExtensions']>
  >;
  options: RunGraphCheckImplOptions;
  projectPaths: string[];
  readView: TaskReadView | undefined;
}

export interface GraphRuleState extends GraphRun {
  graphRules: NormalizedGraphRules;
  incremental: GraphVerdicts | undefined;
  packageTargets: ReturnType<typeof referencePackageTargets>;
  referenceExpectations: Awaited<ReturnType<typeof collectExpectedReferences>>;
  projectCheckerNamesByPath: Map<string, string>;
  projectConfigCache: CheckerProjectConfigCache;
  projects: ProjectInfo[];
  projectsByPath: Map<string, ProjectInfo>;
  workspaceLookup: WorkspaceLookupIndex;
}

export type GraphCheckState =
  | GraphRuleState
  | (GraphRun & {
      incremental: undefined;
      reused: { references: number; completeness: number };
    });

function recordProjects(
  total: number,
  hits: number,
  transferred: number,
): void {
  const profile = currentProfile();
  profile?.metric(
    'governance.graph.hit-projects',
    ['invocation'],
    'calls',
    hits,
  );
  profile?.metric(
    'governance.graph.dirty-projects',
    ['invocation'],
    'calls',
    total - hits,
  );
  profile?.metric(
    'governance.graph.ipc-projects',
    ['invocation'],
    'calls',
    transferred,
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
  const projectPaths = graphProjectPaths(graphRoute);
  const run = {
    generatedGraph,
    checks,
    checkItems,
    config,
    findings,
    graphRoute,
    options,
    projectPaths,
    readView,
  };
  const publication = governancePublication(generatedGraph, 'graph');
  const scope = {
    ...graphVerdictScope(preflight),
    ...publication,
    assertCurrent: () => readView?.assertCurrent(),
    beforePublish: async () => {
      await publication.beforePublish?.();
      await readView?.assertInputsStable();
    },
  };
  const previous = readVerdictCache<GraphVerdictCacheData>(scope, 'graph');
  const revision = verdictCacheRevision(scope, 'graph');
  const reply = await readGovernanceFacts(generatedGraph, 'graph', revision);
  readView?.assertCurrent();
  readView?.observe('generatedGraph', generatedGraph);
  readView?.observe('sourceGraphProjectExtensions', graphRoute);

  if (reply) reportGovernanceWork(options, { unit: 'facts', ...reply.metrics });
  if (reply?.graphAllMatched) {
    if (
      revision === undefined ||
      !previous?.cycles ||
      previous.cycles.digest !== reply.graphCycleDigest ||
      reply.graphFacts.length > 0 ||
      graphRoute.diagnostics.length > 0 ||
      Object.keys(previous.projects).length !== projectPaths.length
    ) {
      throw new Error('Unqualified daemon graph plan.');
    }
    let references = previous.cycles.checks;
    let completeness = 0;
    for (const path of projectPaths) {
      const row = previous.projects[path];
      if (!row) throw new Error('Incomplete daemon graph plan.');
      references += row.checks;
      completeness += row.completenessChecks;
    }
    recordProjects(projectPaths.length, projectPaths.length, 0);
    return {
      ...run,
      incremental: undefined,
      reused: { references, completeness },
    };
  }

  const workspaceLookup = await reads.ensureWorkspaceLookupIndex();
  const packages = await reads.ensureWorkspacePackages();
  const providers = reads.providers;
  const projectConfigCache =
    readView?.queries === undefined
      ? providers.projectConfigs
      : readView.projectConfigs;
  const hydrate = getHydratedGraphBinding(generatedGraph);
  const prepare = () =>
    prepareGraphContext({
      scope,
      previous,
      graphRoute,
      generatedGraph,
      projectPaths,
      providers,
      workspaceLookup,
      packages,
      projectConfigCache,
      findings,
      hydrated: hydrate !== undefined && !hydrate.client.isClosed,
    });
  const {
    projects,
    graphRules,
    managedOutputLookup,
    projectCheckerNamesByPath,
    packageTargets,
    incremental,
  } = await (readView === undefined
    ? prepare()
    : readView.runWithInputs(prepare));
  const projectsByPath = new Map(
    projects.map((project) => [project.configPath, project]),
  );
  const prefetchedFacts =
    reply && new Map(reply.graphFacts.map((fact) => [fact.projectPath, fact]));
  if (
    prefetchedFacts &&
    (prefetchedFacts.size !== projects.length ||
      prefetchedFacts.size !== reply?.graphFacts.length)
  ) {
    throw new Error('Invalid daemon graph project coverage.');
  }
  const referenceExpectations = await collectExpectedReferences(
    {
      config,
      fileOwnerLookup: createFileOwnerLookup(projects),
      generatedGraph,
      graphRules,
      managedOutputLookup,
      packages,
      prefetchedFacts,
      incremental,
      projectCheckerNamesByPath,
      projectPaths,
      projects,
      projectsByPath,
      workspaceLookup,
    },
    providers,
  );
  recordProjects(
    projects.length,
    incremental?.hits.size ?? 0,
    reply?.graphFacts.filter((fact) => 'declaration' in fact).length ?? 0,
  );
  readView?.assertCurrent();
  readView?.observe('workspaceLookup', workspaceLookup);
  readView?.observe('workspacePackages', packages);
  readView?.observeProviders(providers);
  readView?.observeProjectConfigs(projectConfigCache);

  return {
    ...run,
    graphRules,
    incremental,
    packageTargets,
    referenceExpectations,
    projectCheckerNamesByPath,
    projectConfigCache,
    projects,
    projectsByPath,
    workspaceLookup,
  };
}
