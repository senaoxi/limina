import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type { CheckIssueReportOptions } from '../check-reporting/human';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { TaskProgressReporter } from '../execution/progress';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import type { LiminaFlowReporter } from '../flow';
import type { LiminaPreflightManager } from '../preflight';
import type { ProofFinding } from './findings';

export interface ProofPackageIdentity {
  packageManifestPath?: string;
  packageName?: string;
}

export interface RunProofCheckOptions {
  clearScreen?: boolean;
  providers?: AnalysisProviderSet;
  deferSnapshot?: boolean;
  flow?: LiminaFlowReporter;
  flowDepth?: number;
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  issues?: LiminaCheckIssue[];
  onStats?: (stats: LiminaCheckRunTaskStats) => void;
  preflight?: LiminaPreflightManager;
  progress?: TaskProgressReporter;
  report?: CheckIssueReportOptions;
}

export interface RunProofCheckImplOptions {
  providers?: AnalysisProviderSet;
  deferSnapshot?: boolean;
  findingSink?: ProofFinding[];
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  issues?: LiminaCheckIssue[];
  logSuccess?: boolean;
  onStats?: (stats: LiminaCheckRunTaskStats) => void;
  preflight?: LiminaPreflightManager;
  progress?: TaskProgressReporter;
  report?: CheckIssueReportOptions;
}

export const PROOF_PROGRESS_ITEM_NAMES = [
  'prepare proof inputs',
  'source coverage',
  'entry ancestry',
] as const;
