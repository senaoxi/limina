import type { CheckerProjectConfigCache } from '#checkers';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  canUseVerdictCache,
  type GraphVerdictCacheData,
  type VerdictCacheScope,
} from '../governance/verdict-cache';
import type { LiminaPreflightManager } from '../preflight';
import { createGeneratedGraphPathAliases } from './check-context';
import type { GraphFinding } from './findings';
import { GraphVerdicts } from './incremental';
import {
  collectGraphProjects,
  type GraphProjects,
  type GraphRoute,
} from './project-inputs';
import { type NormalizedGraphRules, normalizeGraphRules } from './rules';
import { referencePackageTargets } from './workspace-reference-dependencies';

interface GraphContext extends GraphProjects {
  incremental: GraphVerdicts | undefined;
  packageTargets: ReturnType<typeof referencePackageTargets>;
  graphRules: NormalizedGraphRules;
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
  const { projects, managedOutputLookup, projectCheckerNamesByPath } =
    await collectGraphProjects({
      config,
      graphRoute,
      generatedGraph,
      providers,
      workspaceLookup,
      findings,
      hydrated: options.hydrated,
    });
  const graphRules = normalizeGraphRules({
    config,
    include: { deps: true, refs: true },
    packages,
    findings,
    projectPathAliases: createGeneratedGraphPathAliases(generatedGraph),
    projectPaths,
    solutionConfigPaths: new Set(generatedGraph.ownershipPlan.solutions.keys()),
    sourceConfigPaths: generatedGraph.ownershipPlan.typeConfigs.keys(),
  });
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
