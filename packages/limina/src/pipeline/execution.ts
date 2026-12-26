import type { ResolvedLiminaConfig } from '#config/runner';
import {
  runExecutionPlan,
  type RunExecutionResult,
} from '../execution/executor';
import type { ExecutionPlan } from '../execution/tasks';
import { LiminaPreflightManager } from '../preflight';
import { disposeOwnedPreflight } from '../preflight/resolve';
import {
  isUsesAutoCheckers,
  reportAutoCheckerCapabilities,
  reportCheckerCapabilities,
} from './capabilities';
import { createDefaultExecutionPlan, createExecutionPlan } from './plan';
import type { RunPipelineOptions } from './types';

function reportCapabilityWarning(error: unknown): void {
  try {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `limina warning: checker capability reporting failed: ${message}\n`,
    );
  } catch {
    // Post-commit diagnostics must never alter committed execution.
  }
}

function createPreflight(
  config: ResolvedLiminaConfig,
  options: RunPipelineOptions,
): LiminaPreflightManager {
  if (options.preflight !== undefined) return options.preflight;
  return new LiminaPreflightManager({
    config,
    generatedGraphProvider: options.generatedGraphProvider,
    providers: options.providers,
  });
}

function getSnapshotWriterOptions(options: RunPipelineOptions) {
  return options.snapshotWriters === undefined
    ? {}
    : { snapshotWriters: options.snapshotWriters };
}

async function executePipelinePlan(options: {
  command: string;
  config: ResolvedLiminaConfig;
  pipelineOptions: RunPipelineOptions;
  plan: ExecutionPlan;
  preflight: LiminaPreflightManager;
}): Promise<RunExecutionResult> {
  return runExecutionPlan(options.plan, {
    checkRunRecorder: options.pipelineOptions.checkRunRecorder,
    command: options.command,
    daemonBacked: options.pipelineOptions.daemonBacked,
    flow: options.pipelineOptions.flow,
    preflight: options.preflight,
    preplannedFlowNodes: options.pipelineOptions.preplannedFlowNodes,
    rootDir: options.config.rootDir,
    verbose: options.pipelineOptions.verbose,
    ...getSnapshotWriterOptions(options.pipelineOptions),
  });
}

function getPipelineCommand(
  options: RunPipelineOptions,
  pipelineName: string,
): string {
  return options.checkIssueReport?.command ?? `limina check ${pipelineName}`;
}

function resolvePipelinePlan(options: {
  config: ResolvedLiminaConfig;
  pipelineName: string;
  pipelineOptions: RunPipelineOptions;
}): ExecutionPlan {
  return options.pipelineOptions.executionPlan === undefined
    ? createExecutionPlan(
        options.config,
        options.pipelineName,
        options.pipelineOptions,
      )
    : options.pipelineOptions.executionPlan;
}

export async function runPipelineWithResult(
  config: ResolvedLiminaConfig,
  pipelineName: string,
  options: RunPipelineOptions = {},
): Promise<RunExecutionResult> {
  const plan = resolvePipelinePlan({
    config,
    pipelineName,
    pipelineOptions: options,
  });
  const preflight = createPreflight(config, options);
  try {
    return await executePipelinePlan({
      command: getPipelineCommand(options, pipelineName),
      config,
      pipelineOptions: options,
      plan,
      preflight,
    });
  } finally {
    disposeOwnedPreflight(preflight, options);
  }
}

export async function isRunPipeline(
  config: ResolvedLiminaConfig,
  pipelineName: string,
  options: RunPipelineOptions = {},
): Promise<boolean> {
  return (await runPipelineWithResult(config, pipelineName, options)).passed;
}

function isReportConfiguredCheckerCapabilities(
  config: ResolvedLiminaConfig,
  options: RunPipelineOptions,
): boolean {
  const isAuto = isUsesAutoCheckers();
  if (!isAuto) reportCheckerCapabilities(config, options.flow);
  return isAuto;
}

function reportGeneratedCheckerCapabilities(options: {
  auto: boolean;
  config: ResolvedLiminaConfig;
  pipelineOptions: RunPipelineOptions;
  preflight: LiminaPreflightManager;
}): void {
  if (!options.auto) return;
  try {
    reportAutoCheckerCapabilities(
      options.config,
      options.pipelineOptions.flow,
      options.preflight,
    );
  } catch (error) {
    reportCapabilityWarning(error);
  }
}

function resolveDefaultPlan(
  config: ResolvedLiminaConfig,
  options: RunPipelineOptions,
): ExecutionPlan {
  return options.executionPlan === undefined
    ? createDefaultExecutionPlan(config, options)
    : options.executionPlan;
}

function getDefaultCheckCommand(options: RunPipelineOptions): string {
  return options.checkIssueReport?.command ?? 'limina check';
}

export async function runDefaultCheckWithResult(
  config: ResolvedLiminaConfig,
  options: RunPipelineOptions = {},
): Promise<RunExecutionResult> {
  const plan = resolveDefaultPlan(config, options);
  const preflight = createPreflight(config, options);
  try {
    const isAuto = isReportConfiguredCheckerCapabilities(config, options);
    const execution = await executePipelinePlan({
      command: getDefaultCheckCommand(options),
      config,
      pipelineOptions: options,
      plan,
      preflight,
    });
    reportGeneratedCheckerCapabilities({
      auto: isAuto,
      config,
      pipelineOptions: options,
      preflight,
    });
    return execution;
  } finally {
    disposeOwnedPreflight(preflight, options);
  }
}

export async function isRunDefaultCheck(
  config: ResolvedLiminaConfig,
  options: RunPipelineOptions = {},
): Promise<boolean> {
  return (await runDefaultCheckWithResult(config, options)).passed;
}
