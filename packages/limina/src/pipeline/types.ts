import type { ExecutableBuiltinTaskName, PipelineStep } from '#config/runner';
import type { AnalysisProviderSet } from '#core';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import type {
  ChildProcess,
  SpawnOptions,
  SpawnSyncOptions,
} from 'node:child_process';
import type { CheckIssueReportOptions } from '../check-reporting/human';
import type {
  ExecutionPhaseItemSnapshot,
  LiminaCheckIssue,
} from '../check-reporting/snapshot';
import type { RunExecutionPlanOptions } from '../execution/executor';
import type { TaskProgressReporter } from '../execution/progress';
import type {
  CheckRunRecorder,
  LiminaCheckRunTaskStats,
} from '../execution/run-recorder';
import type { ExecutionPlan } from '../execution/tasks';
import type { LiminaFlowReporter, LiminaFlowTreeNode } from '../flow';
import type { LiminaPreflightManager } from '../preflight';
import type {
  SourceCheckIssue,
  SourceIssueReportOptions,
} from '../source-check/report';
import type { CheckerFailureTarget } from '../typecheck/runner';
import type {
  CheckerTargetOutcome,
  TypecheckTargetResult,
} from '../typecheck/targets';

export interface RunPipelineOptions {
  checkRunRecorder?: CheckRunRecorder;
  checkIssueReport?: CheckIssueReportOptions;
  commandProcess?: CommandProcessDependencies;
  daemonBacked?: boolean;
  providers?: AnalysisProviderSet;
  cwd?: string;
  enforceReferencePolicy?: boolean;
  flow?: LiminaFlowReporter;
  generatedGraphProvider?: () => Promise<GeneratedTsconfigGraphResult>;
  packageNames?: readonly string[];
  preflight?: LiminaPreflightManager;
  preplannedFlowNodes?: ReadonlyMap<string, LiminaFlowTreeNode>;
  resolveKnipCliPath?: () => string;
  progress?: TaskProgressReporter;
  sourceIssueReport?: SourceIssueReportOptions;
  executionPlan?: ExecutionPlan;
  snapshotWriters?: RunExecutionPlanOptions['snapshotWriters'];
  verbose?: boolean;
}

export interface CommandProcessDependencies {
  readonly spawn?: (
    command: string,
    arguments_: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  readonly spawnSync?: (
    command: string,
    arguments_: readonly string[],
    options: SpawnSyncOptions,
  ) => {
    readonly error?: Error;
    readonly signal: NodeJS.Signals | null;
    readonly status: number | null;
  };
  readonly timeoutMs?: number;
}

export type NormalizedPipelineStep = Exclude<PipelineStep, string>;

export type ExecutablePipelineStep =
  | Extract<NormalizedPipelineStep, { type: 'command' }>
  | {
      flowGroup?: { id: string; label: string };
      name: ExecutableBuiltinTaskName;
      requiresPreviousSuccess?: boolean;
      type: 'task';
    };

export interface BuiltinTaskResult {
  disabled?: boolean;
  issues: readonly LiminaCheckIssue[];
  passed: boolean;
  sourceSnapshot?: {
    issues: readonly SourceCheckIssue[];
    status: 'completed';
  };
  stats?: LiminaCheckRunTaskStats;
}

export interface CheckerTaskStatsInput {
  phases?: readonly ExecutionPhaseItemSnapshot[];
  targetOutcomes?: readonly CheckerTargetOutcome[];
  reusedTargetResults?: readonly TypecheckTargetResult[];
  disabled?: boolean;
  failedTargets: readonly CheckerFailureTarget[];
  passed: boolean;
  problems?: readonly string[];
  projectRootDir: string;
  rootConfigPaths: readonly string[];
  targetResults: readonly TypecheckTargetResult[];
}
