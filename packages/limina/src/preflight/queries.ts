import type { ResolvedLiminaConfig } from '#config/runner';
import type {
  AnalyzedTsconfigGraph,
  GeneratedTsconfigGraphResult,
  SourceCheckGraph,
} from '#core/build-graph/runner';
import {
  type CheckerRouteSnapshotCollection,
  type CollectCheckerGraphProjectRoutesResult,
  collectCheckerRouteSnapshot,
  type CollectSourceGraphProjectExtensionsResult,
  projectCheckerEntryProjectRoutes,
  projectGraphProjectRoutes,
  projectSourceGraphProjectExtensions,
} from '#core/tsconfig/actions';
import type { WorkspacePackage } from '#core/workspace/actions';
import type { AnalysisMetricsRecorder } from '../application/analysis/analysis-run';
import {
  type AnalysisObserver,
  currentProfile,
} from '../application/analysis/observability';
import {
  collectActiveFrameworkFamiliesFromGraph,
  collectActiveFrameworkFamiliesFromOwnershipPlan,
  discoverActiveFrameworkFamilies,
} from '../core/build-graph/active-framework-families';
import { graphPreparationWork } from '../core/build-graph/graph-profile';
import type { CheckerSelectionResolution } from '../core/build-graph/types';
import {
  type ActiveFrameworkSourceFamily,
  collectExpectedSourceFiles,
} from '../core/workspace/expected-source-files';
import type {
  ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import type { AnalysisCacheController } from './analysis-cache';
import type { ConfigObservation } from './config-observation';
import type { LiminaPreflightManager } from './manager';
import {
  createPackageEntrySelectionPlan,
  type PackageEntrySelectionPlan,
} from './package-entry-selection';
import type { PackageEntryPlanOptions } from './types';

export async function loadCheckerRouteSnapshot(
  config: ResolvedLiminaConfig,
  graph: Promise<SourceCheckGraph>,
  getMetrics: () => AnalysisMetricsRecorder,
): Promise<CheckerRouteSnapshotCollection> {
  const result = await graph;
  return collectCheckerRouteSnapshot(config, result, getMetrics());
}

export async function loadWorkspacePackages(
  validated: Promise<ValidatedWorkspaceContext>,
): Promise<WorkspacePackage[]> {
  const context = await validated;
  return context.packages.map((workspacePackage) => ({
    ...workspacePackage,
    manifest: { ...workspacePackage.manifest },
  }));
}

export async function loadSourceGraphProjectExtensions(
  config: ResolvedLiminaConfig,
  prerequisite: Promise<[CheckerRouteSnapshotCollection, SourceCheckGraph]>,
): Promise<CollectSourceGraphProjectExtensionsResult> {
  const [snapshot, graph] = await prerequisite;
  return projectSourceGraphProjectExtensions(config, snapshot, graph);
}

export async function loadGraphProjectRoutes(
  config: ResolvedLiminaConfig,
  prerequisite: Promise<CheckerRouteSnapshotCollection>,
): Promise<CollectCheckerGraphProjectRoutesResult> {
  return projectGraphProjectRoutes(config, await prerequisite);
}

export async function loadCheckerEntryProjectRoutes(
  config: ResolvedLiminaConfig,
  prerequisite: Promise<CheckerRouteSnapshotCollection>,
): Promise<CollectCheckerGraphProjectRoutesResult> {
  return projectCheckerEntryProjectRoutes(config, await prerequisite);
}

async function resolveActiveFrameworkFamiliesForSourceBoundary(options: {
  config: ResolvedLiminaConfig;
  coreAnalysis?: Promise<CheckerSelectionResolution>;
  generatedGraph?: Promise<GeneratedTsconfigGraphResult>;
  validated: ValidatedWorkspaceContext;
  workspacePathIndex?: () => Promise<WorkspaceRegionPathIndex>;
}) {
  if (options.generatedGraph !== undefined) {
    return collectActiveFrameworkFamiliesFromGraph(
      await options.generatedGraph,
    );
  }
  if (options.coreAnalysis !== undefined) {
    return collectActiveFrameworkFamiliesFromOwnershipPlan(
      (await options.coreAnalysis).ownershipPlan,
    );
  }
  return discoverActiveFrameworkFamilies({
    activatedRegions:
      options.workspacePathIndex === undefined
        ? undefined
        : await options.workspacePathIndex(),
    config: options.config,
    workspaceContext: options.validated,
  });
}

export async function loadExpectedSourceFiles(
  config: ResolvedLiminaConfig,
  workspaceContext: Promise<ValidatedWorkspaceContext>,
  options?: {
    families?: ReadonlySet<ActiveFrameworkSourceFamily>;
    coreAnalysis?: Promise<CheckerSelectionResolution>;
    generatedGraph?: Promise<GeneratedTsconfigGraphResult>;
    workspacePathIndex?: () => Promise<WorkspaceRegionPathIndex>;
  },
): Promise<Set<string>> {
  const validated = await workspaceContext;
  const activeFrameworkFamilies =
    options?.families ??
    (await resolveActiveFrameworkFamiliesForSourceBoundary({
      config,
      coreAnalysis: options?.coreAnalysis,
      generatedGraph: options?.generatedGraph,
      validated,
      workspacePathIndex: options?.workspacePathIndex,
    }));
  return collectExpectedSourceFiles(config, undefined, validated, {
    activeFrameworkFamilies,
    pathIndex: await options?.workspacePathIndex?.(),
  });
}

export async function loadPackageEntrySelectionPlan(
  source: Pick<LiminaPreflightManager, 'config' | 'ensureWorkspaceValidated'>,
  options: PackageEntryPlanOptions,
): Promise<PackageEntrySelectionPlan> {
  const context = await source.ensureWorkspaceValidated();
  return createPackageEntrySelectionPlan({
    config: source.config,
    cwd: options.cwd,
    packageNames: options.packageNames,
    requireCwdPackageMatch: options.requireCwdPackageMatch,
    tool: options.tool,
    workspaceContext: context,
  });
}

async function analyzeWithoutCache<T>(
  observation: Pick<ConfigObservation, 'assertStable'> | undefined,
  analyze: () => Promise<T>,
): Promise<T> {
  observation?.assertStable();
  const result = await analyze();
  observation?.assertStable();
  return result;
}

export function loadAnalyzedGraph<T extends AnalyzedTsconfigGraph>(options: {
  cache: AnalysisCacheController | undefined;
  configObservation?: Pick<ConfigObservation, 'assertStable'>;
  source: Pick<LiminaPreflightManager, 'ensureWorkspaceValidated'>;
  getGraph: () => Promise<T>;
  providerRun: (profile: AnalysisObserver) => string;
  canRetry?: () => boolean;
  refresh(): void;
}): Promise<T> {
  const profile = currentProfile();
  let previousAttempt: string | undefined;
  let attempt = 0;
  const analyze = async () => {
    if (profile === undefined) {
      await options.source.ensureWorkspaceValidated();
      return options.getGraph();
    }
    const number = ++attempt;
    const work = profile.start('graph.attempt', undefined, undefined, number);
    if (previousAttempt !== undefined) {
      profile.finish(previousAttempt, 'superseded', 'analysis-input-drift');
      profile.link('retry-of', work, previousAttempt);
    }
    previousAttempt = work;
    return profile.inWork(work, async () => {
      await options.source.ensureWorkspaceValidated();
      const providerRun = options.providerRun(profile);
      const graph = await profile.withProviderRun(
        providerRun,
        options.getGraph,
      );
      const producer = graphPreparationWork(profile, graph);
      if (producer !== undefined) profile.link('uses-result', work, producer);
      profile.graph(profile.identity(graph, 'graph'), {
        attempt: number,
        providerRun,
      });
      return graph;
    });
  };
  const result =
    options.cache === undefined
      ? analyzeWithoutCache(options.configObservation, analyze)
      : options.cache.analyze({
          analyze,
          canRetry: options.canRetry,
          refresh: options.refresh,
        });
  if (profile === undefined) return result;
  (async () => {
    try {
      await result;
      if (previousAttempt !== undefined) profile.finish(previousAttempt);
    } catch (error) {
      if (previousAttempt !== undefined)
        profile.fail(previousAttempt, error, 'graph-attempt-failed');
    }
  })();
  return result;
}
