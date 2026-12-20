import type { ResolvedLiminaConfig } from '#config/runner';
import { requestSignal } from '#utils/request-signal';
import { createElapsedTimer } from 'logaria/helper';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import { clearCliScreen, TypecheckLogger } from '../logger';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import {
  type CommandLifecycleOptions,
  type CommandTaskHandle,
  completeCommandSnapshot,
  createCommandFlowTask,
  failCommandTask,
  getCommandReportCommand,
  getStructuredErrorDetails,
  isCommandReportDeferred,
  logCommandIssueReport,
  persistCommandIssues,
  shouldClearCommandScreen,
  shouldLogCommandSuccess,
} from './command-shared';

export interface DeferredCheckIssueOptions {
  deferSnapshot?: boolean;
  issues?: LiminaCheckIssue[];
}

export type TypecheckCommandOptions = CommandLifecycleOptions &
  DeferredCheckIssueOptions & {
    config: ResolvedLiminaConfig;
    preflight?: LiminaPreflightManager;
  };

interface TypecheckResultShape {
  disabled?: boolean;
  passed: boolean;
}

interface TypecheckCommandSpec<
  TOptions extends TypecheckCommandOptions,
  TResult extends TypecheckResultShape,
> {
  createResultFailureIssues(
    options: TOptions,
    result: TResult,
  ): LiminaCheckIssue[];
  createUnexpectedIssue(options: TOptions, error: unknown): LiminaCheckIssue;
  execute(
    options: TOptions,
    preflight: LiminaPreflightManager,
  ): Promise<TResult>;
  label: string;
  options: TOptions;
  reportCommand: string;
  reportTitle: string;
  suppressForProgress: boolean;
}

interface TypecheckCommandRuntime<TOptions extends TypecheckCommandOptions> {
  elapsed: ReturnType<typeof createElapsedTimer>;
  options: TOptions;
  preflight: LiminaPreflightManager;
  task: CommandTaskHandle | undefined;
}

export { isCommandReportDeferred as isTypecheckReportDeferred } from './command-shared';

async function persistAndReportTypecheckIssues<
  TOptions extends TypecheckCommandOptions,
  TResult extends TypecheckResultShape,
>(
  spec: TypecheckCommandSpec<TOptions, TResult>,
  runtime: TypecheckCommandRuntime<TOptions>,
  issues: readonly LiminaCheckIssue[],
): Promise<void> {
  await persistCommandIssues({
    artifactNamespace: runtime.preflight.artifactNamespace,
    commandOptions: runtime.options,
    issues,
    rootDir: runtime.options.config.rootDir,
  });
  logCommandIssueReport({
    command: getCommandReportCommand(runtime.options, spec.reportCommand),
    commandOptions: runtime.options,
    elapsed: runtime.elapsed(),
    issues,
    log: (message, elapsed) => TypecheckLogger.error(message, elapsed),
    title: spec.reportTitle,
  });
}

async function handleTypecheckSuccess<
  TOptions extends TypecheckCommandOptions,
  TResult extends TypecheckResultShape,
>(
  spec: TypecheckCommandSpec<TOptions, TResult>,
  runtime: TypecheckCommandRuntime<TOptions>,
  result: TResult,
): Promise<TResult> {
  await completeCommandSnapshot({
    artifactNamespace: runtime.preflight.artifactNamespace,
    commandOptions: runtime.options,
    rootDir: runtime.options.config.rootDir,
  });

  if (shouldLogCommandSuccess(runtime.options)) {
    TypecheckLogger.success(`${spec.label} finished`, runtime.elapsed());
  }

  runtime.task?.pass();
  return result;
}

export async function runTypecheckLifecycleCommand<
  TOptions extends TypecheckCommandOptions,
  TResult extends TypecheckResultShape,
>(spec: TypecheckCommandSpec<TOptions, TResult>): Promise<TResult> {
  if (shouldClearCommandScreen(spec.options)) {
    clearCliScreen();
  }
  if (
    !isCommandReportDeferred(spec.options) &&
    spec.options.flow === undefined
  ) {
    TypecheckLogger.info(`${spec.label} started`);
  }

  const runtime: TypecheckCommandRuntime<TOptions> = {
    elapsed: createElapsedTimer(),
    options: spec.options,
    preflight: resolvePreflight(spec.options.config, spec.options),
    task: createCommandFlowTask(
      spec.options,
      spec.label,
      spec.suppressForProgress,
    ),
  };

  try {
    const result = await spec.execute(spec.options, runtime.preflight);
    requestSignal()?.throwIfAborted();
    if (result.disabled) {
      runtime.task?.skip?.('disabled: no framework targets');
      return result;
    }
    if (result.passed) {
      return await handleTypecheckSuccess(spec, runtime, result);
    }

    const issues = spec.createResultFailureIssues(spec.options, result);
    await persistAndReportTypecheckIssues(spec, runtime, issues);
    failCommandTask(runtime.task, `${spec.label} finished with failures`);
    return result;
  } catch (error) {
    requestSignal()?.throwIfAborted();
    const issues =
      error instanceof LiminaStructuredError
        ? error.issues
        : [spec.createUnexpectedIssue(spec.options, error)];
    await persistAndReportTypecheckIssues(spec, runtime, issues);
    failCommandTask(
      runtime.task,
      `${spec.label} failed`,
      getStructuredErrorDetails(error),
    );
    throw error;
  }
}
