import type { CheckerProjectConfigCache } from '#checkers';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import {
  filterProjectInfoToActivatedRegion,
  type ProjectInfo,
} from '#core/import-graph/context';
import type { WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import {
  createManagedOutputDeclarationLookup,
  type ManagedOutputDeclarationLookup,
} from '../core/import-graph/managed-output-provider';
import { joinTaskReads } from '../core/promise';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  canUseVerdictCache,
  type GraphVerdictCacheData,
  readVerdictCache,
  verdictCacheRevision,
  type VerdictCacheScope,
} from '../governance/verdict-cache';
import type { LiminaPreflightManager } from '../preflight';
import {
  alignProjectOwnedFilesWithGeneratedGraph,
  createGeneratedGraphPathAliases,
  createGraphCheckManagedOutputProjectContexts,
} from './check-context';
import type { GraphFinding } from './findings';
import { createGeneratedProjectCheckerNamesByPath } from './generated-project-paths';
import { GraphVerdicts } from './incremental';
import { type NormalizedGraphRules, normalizeGraphRules } from './rules';
import { referencePackageTargets } from './workspace-reference-dependencies';

interface GraphProjects {
  projects: ProjectInfo[];
  managedOutputLookup: ManagedOutputDeclarationLookup;
  projectCheckerNamesByPath: Map<string, string>;
}

interface GraphContext extends GraphProjects {
  incremental: GraphVerdicts | undefined;
  packageTargets: ReturnType<typeof referencePackageTargets>;
  graphRules: NormalizedGraphRules;
}

interface GraphPlan extends GraphProjects {
  inputs: EpochInputs;
  known: ReadonlyMap<string, string>;
  graphCycleDigest: string | undefined;
  revision: string | undefined;
}

type GraphRoute = Awaited<
  ReturnType<LiminaPreflightManager['ensureSourceGraphProjectExtensions']>
>;

export function graphProjectPaths(route: GraphRoute): string[] {
  return route.projectExtensionsByPath.keys().toArray().sort(compareCodeUnits);
}

export function graphVerdictScope(
  preflight: LiminaPreflightManager,
): VerdictCacheScope {
  const { config, artifactNamespace: namespace } = preflight;
  return {
    config,
    enabled: canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis,
      hasCustomMocks: preflight.isUsingCustomProviders,
    }),
    namespace,
  };
}

export async function prepareGraphContext(options: {
  scope: VerdictCacheScope;
  previous: GraphVerdictCacheData | undefined;
  graphRoute: GraphRoute;
  generatedGraph: GeneratedTsconfigGraphResult;
  projectPaths: string[];
  providers: LiminaPreflightManager['providers'];
  workspaceLookup: WorkspaceLookupIndex;
  packages: WorkspacePackage[];
  projectConfigCache: CheckerProjectConfigCache;
  findings: GraphFinding[];
  hydrated: boolean;
}): Promise<GraphContext> {
  const {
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
  } = options;
  const { config } = scope;
  const parsed = await joinTaskReads(
    projectPaths.map((projectPath) =>
      providers.tsconfig.getProject(
        projectPath,
        graphRoute.projectContextsByPath.get(projectPath),
        options.hydrated ? generatedGraph : undefined,
      ),
    ),
  );
  const projects = alignProjectOwnedFilesWithGeneratedGraph({
    generatedGraph,
    projects: parsed.map((project) =>
      filterProjectInfoToActivatedRegion(project, workspaceLookup),
    ),
  });
  const projectCheckerNamesByPath =
    createGeneratedProjectCheckerNamesByPath(generatedGraph);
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
  const packageTargets = referencePackageTargets(
    generatedGraph.dependencyAnalysis?.packageRequests ?? [],
    workspaceLookup,
  );
  const incremental = scope.enabled
    ? new GraphVerdicts({
        scope,
        previous,
        projects,
        graph: generatedGraph,
        packages,
        packageTargets,
        projectConfigCache,
        projectCheckerNamesByPath,
        workspaceLookup,
      })
    : undefined;
  return {
    projects,
    graphRules,
    managedOutputLookup,
    projectCheckerNamesByPath,
    packageTargets,
    incremental,
  };
}

export async function prepareGraphPlan(
  preflight: LiminaPreflightManager,
): Promise<GraphPlan> {
  const { providers } = preflight;
  const scope = graphVerdictScope(preflight);
  const previous = readVerdictCache<GraphVerdictCacheData>(scope, 'graph');
  const generatedGraph = await preflight.ensureGeneratedGraph();
  const graphRoute = await preflight.ensureSourceGraphProjectExtensions();
  const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
  const packages = await preflight.ensureWorkspacePackages();
  const findings: GraphFinding[] = [];
  const inputs = new EpochInputs(preflight.getAnalysisCache()?.cache.inputs);
  const {
    projects,
    managedOutputLookup,
    projectCheckerNamesByPath,
    incremental,
  } = await inputs.run(() =>
    prepareGraphContext({
      scope,
      previous,
      graphRoute,
      generatedGraph,
      projectPaths: graphProjectPaths(graphRoute),
      providers,
      workspaceLookup,
      packages,
      projectConfigCache: providers.projectConfigs,
      findings,
      hydrated: false,
    }),
  );
  // The client must rebuild the current diagnostics even when every row matches.
  const isClean = findings.length === 0 && graphRoute.diagnostics.length === 0;
  return {
    projects,
    managedOutputLookup,
    projectCheckerNamesByPath,
    inputs,
    known:
      isClean && incremental ? incremental.known : new Map<string, string>(),
    graphCycleDigest:
      isClean &&
      previous &&
      Object.keys(previous.projects).length === projects.length
        ? incremental?.cycles?.digest
        : undefined,
    revision: verdictCacheRevision(scope, 'graph'),
  };
}
