import type {
  PackageCheckToolSelection,
  ResolvedLiminaConfig,
} from '#config/runner';
import type { AnalysisProviderSet, SubscriptionPlan } from '#core';
import type {
  GeneratedTsconfigGraphResult,
  PreparedTsconfigGraph,
} from '#core/build-graph/runner';
import type { WorkspaceSelection } from '#core/workspace/actions';
import type { AnalysisMetricsRecorder } from '../application/analysis/analysis-run';
import type { AnalysisBlockReadFilter } from '../core/analysis-cache/snapshot-shards';
import type { LiminaPreflightManager } from './manager';
import type { SourceQuerySeed } from './source-query-history';

export interface LiminaPreflightManagerOptions {
  outputBuildTarget?: string;
  analysisCache?: boolean | 'read-only' | 'batch' | 'detached';
  cacheBlockReadFilter?: AnalysisBlockReadFilter;
  sourceQueries?: SourceQuerySeed;
  workspaceSelection?: WorkspaceSelection;
  sourceOnly?: boolean;
  forceAnalysisCache?: boolean;
  config: ResolvedLiminaConfig;
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  metrics?: AnalysisMetricsRecorder;
  providers?: AnalysisProviderSet;
  signal?: AbortSignal;
  subscriptionPlan?: SubscriptionPlan;
}

export interface PackageEntryPlanOptions {
  cwd: string;
  packageNames?: readonly string[];
  requireCwdPackageMatch: boolean;
  tool?: PackageCheckToolSelection;
}

export interface PreflightCapableOptions {
  outputBuildTarget?: string;
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  preflight?: LiminaPreflightManager;
  providers?: AnalysisProviderSet;
}

export interface MaterializationReceipt<
  G extends PreparedTsconfigGraph = PreparedTsconfigGraph,
> {
  changed: boolean;
  generation: number;
  graph: G;
}
