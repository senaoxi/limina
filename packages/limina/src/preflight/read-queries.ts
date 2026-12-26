import type { ResolvedLiminaConfig } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type {
  GeneratedTsconfigGraphResult,
  SourceCheckGraph,
} from '#core/build-graph/runner';
import type { AnalysisRun } from '../application/analysis/analysis-run';
import type { PreflightGenerationCache } from './cache';
import type { LiminaPreflightManager } from './manager';
import * as queries from './queries';

export type PreflightReadQueries = Readonly<
  Pick<
    LiminaPreflightManager,
    | 'providers'
    | 'ensureGeneratedGraph'
    | 'ensureSourceGraph'
    | 'ensureWorkspaceValidated'
    | 'ensureSourceGraphProjectExtensions'
    | 'ensureGraphProjectRoutes'
    | 'ensureCheckerEntryProjectRoutes'
    | 'ensureWorkspacePackages'
    | 'ensureWorkspaceLookupIndex'
    | 'ensureWorkspacePathIndex'
    | 'ensurePackageOwners'
    | 'ensureWorkspaceDependencyDeclarations'
    | 'ensureExpectedSourceFiles'
  >
>;

export function createPreflightReadQueries(options: {
  cache: PreflightGenerationCache;
  config: ResolvedLiminaConfig;
  providers: AnalysisProviderSet;
  run: AnalysisRun;
  ensureGeneratedGraph: () => Promise<GeneratedTsconfigGraphResult>;
  ensureSourceGraph?: () => Promise<SourceCheckGraph>;
}): PreflightReadQueries {
  const { cache, config, providers, run, ensureGeneratedGraph } = options;
  const ensureSourceGraph = options.ensureSourceGraph ?? ensureGeneratedGraph;
  const ensureWorkspaceValidated = () =>
    (cache.validatedWorkspaceContext ??=
      providers.workspace.getValidatedContext());
  const ensureCheckerRouteSnapshot = () =>
    (cache.checkerRouteSnapshot ??= queries.loadCheckerRouteSnapshot(
      config,
      ensureSourceGraph(),
      () => run.metrics,
    ));
  return Object.freeze({
    providers,
    ensureGeneratedGraph,
    ensureSourceGraph,
    ensureWorkspaceValidated,
    ensureSourceGraphProjectExtensions: () =>
      (cache.sourceGraphProjectExtensions ??=
        queries.loadSourceGraphProjectExtensions(
          config,
          Promise.all([ensureCheckerRouteSnapshot(), ensureSourceGraph()]),
        )),
    ensureGraphProjectRoutes: () =>
      (cache.graphProjectRoutes ??= queries.loadGraphProjectRoutes(
        config,
        ensureCheckerRouteSnapshot(),
      )),
    ensureCheckerEntryProjectRoutes: () =>
      (cache.checkerEntryProjectRoutes ??=
        queries.loadCheckerEntryProjectRoutes(
          config,
          ensureCheckerRouteSnapshot(),
        )),
    ensureWorkspacePackages: () =>
      (cache.workspacePackages ??= queries.loadWorkspacePackages(
        ensureWorkspaceValidated(),
      )),
    ensureWorkspaceLookupIndex: () =>
      (cache.workspaceLookup ??= providers.workspace.getLookupIndex()),
    ensureWorkspacePathIndex: () => providers.workspace.getPathIndex(),
    ensurePackageOwners: () =>
      (cache.packageOwners ??= providers.workspace.getPackageOwners()),
    ensureWorkspaceDependencyDeclarations: () =>
      (cache.workspaceDependencies ??=
        providers.workspace.getWorkspaceDependencyDeclarations()),
    ensureExpectedSourceFiles: (
      families?: Parameters<
        LiminaPreflightManager['ensureExpectedSourceFiles']
      >[0],
    ) =>
      (cache.expectedSourceFiles ??= queries.loadExpectedSourceFiles(
        config,
        ensureWorkspaceValidated(),
        {
          families,
          coreAnalysis: cache.coreAnalysis,
          generatedGraph: cache.generatedGraph,
          workspacePathIndex: () => providers.workspace.getPathIndex(),
        },
      )),
  });
}
