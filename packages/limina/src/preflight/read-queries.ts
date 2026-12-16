import type { ResolvedLiminaConfig } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { AnalysisRun } from '../application/analysis/analysis-run';
import type { PreflightGenerationCache } from './cache';
import type { LiminaPreflightManager } from './manager';
import * as queries from './queries';

export type PreflightReadQueries = Readonly<
  Pick<
    LiminaPreflightManager,
    | 'providers'
    | 'ensureGeneratedGraph'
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
}): PreflightReadQueries {
  const { cache, config, providers, run, ensureGeneratedGraph } = options;
  const ensureWorkspaceValidated = () =>
    (cache.validatedWorkspaceContext ??=
      providers.workspace.getValidatedContext());
  const ensureCheckerRouteSnapshot = () =>
    (cache.checkerRouteSnapshot ??= queries.loadCheckerRouteSnapshot(
      config,
      ensureGeneratedGraph(),
      () => run.metrics,
    ));
  return Object.freeze({
    providers,
    ensureGeneratedGraph,
    ensureWorkspaceValidated,
    ensureSourceGraphProjectExtensions: () =>
      (cache.sourceGraphProjectExtensions ??=
        queries.loadSourceGraphProjectExtensions(
          config,
          Promise.all([ensureCheckerRouteSnapshot(), ensureGeneratedGraph()]),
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
    ensureExpectedSourceFiles: () =>
      (cache.expectedSourceFiles ??= queries.loadExpectedSourceFiles(
        config,
        ensureWorkspaceValidated(),
        {
          coreAnalysis: cache.coreAnalysis,
          generatedGraph: cache.generatedGraph,
          workspacePathIndex: () => providers.workspace.getPathIndex(),
        },
      )),
  });
}
