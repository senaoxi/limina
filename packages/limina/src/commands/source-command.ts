import type { ResolvedLiminaConfig } from '#config/runner';
import { createElapsedTimer } from 'logaria/helper';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  type CanonicalLiminaCheckIssue,
  createSourceCheckIssue,
  createTaskFailureIssue,
  type LiminaCheckIssue,
  writeNotRunSourceIssueSnapshot,
} from '../check-reporting/snapshot';
import { clearCliScreen, formatErrorMessage, SourceLogger } from '../logger';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import {
  isRunSourceCheckImpl,
  type RunSourceCheckOptions,
} from '../source-check/runner';
import {
  type CommandTaskHandle,
  createCommandFlowTask,
  getCommandReportCommand,
  isCommandReportDeferred,
  isCommandSnapshotDeferred,
  shouldClearCommandScreen,
  shouldLogCommandSuccess,
} from './command-shared';

interface SourceCommandContext {
  config: ResolvedLiminaConfig;
  elapsed: ReturnType<typeof createElapsedTimer>;
  options: RunSourceCheckOptions;
  preflight: LiminaPreflightManager;
  task: CommandTaskHandle | undefined;
}

export async function createSourceCommandContext(
  config: ResolvedLiminaConfig,
  options: RunSourceCheckOptions,
): Promise<SourceCommandContext> {
  const preflight = resolvePreflight(config, options, 'source:check');
  if (!isCommandSnapshotDeferred(options)) {
    await writeNotRunSourceIssueSnapshot({
      artifactNamespace: preflight.artifactNamespace,
      command: getCommandReportCommand(options, 'limina source check'),
      rootDir: config.rootDir,
    });
  }

  if (shouldClearCommandScreen(options)) {
    clearCliScreen();
  }

  const context: SourceCommandContext = {
    config,
    elapsed: createElapsedTimer(),
    options,
    preflight,
    task: createCommandFlowTask(options, 'source check'),
  };
  if (!options.flow) {
    SourceLogger.info('source check started');
  }
  return context;
}

function recordDeferredIssues(
  options: RunSourceCheckOptions,
  issues: readonly LiminaCheckIssue[],
): void {
  if (isCommandSnapshotDeferred(options)) {
    options.issues?.push(...issues);
  }
}

export async function isExecuteSourceCommand(
  context: SourceCommandContext,
): Promise<boolean> {
  const { options } = context;
  const sourceIssues = options.sourceIssues ?? [];
  const isPassed = await isRunSourceCheckImpl(context.config, {
    deferSnapshot: options.deferSnapshot,
    generatedGraphProvider: options.generatedGraphProvider,
    knipRunner: options.knipRunner,
    resolveKnipCliPath: options.resolveKnipCliPath,
    logSuccess: shouldLogCommandSuccess(options),
    onStats: options.onStats,
    onSourceSnapshot: options.onSourceSnapshot,
    preflight: context.preflight,
    progress: options.progress,
    providers: options.providers,
    report: options.report,
    sourceIssues,
  });

  if (isPassed) {
    if (shouldLogCommandSuccess(options)) {
      SourceLogger.success('source check finished', context.elapsed());
    }
    context.task?.pass();
    return true;
  }

  const issues =
    sourceIssues.length > 0
      ? sourceIssues.map((issue) =>
          createSourceCheckIssue({ issue, rootDir: context.config.rootDir }),
        )
      : [
          createTaskFailureIssue({
            code: 'LIMINA_SOURCE_CHECK_FAILED',
            filePath: context.config.configPath,
            fix: 'Inspect the source check report above, then rerun `limina source check` or `limina check`.',
            reason: 'Source check finished without structured issue details.',
            rootDir: context.config.rootDir,
            task: 'source:check',
            title: 'Source check failed',
          }),
        ];
  recordDeferredIssues(options, issues);
  if (!isCommandReportDeferred(options) && options.flow === undefined) {
    SourceLogger.error('source check failed', context.elapsed());
  }
  context.task?.fail('source check failed');
  return false;
}

function createUnexpectedErrorIssue(
  context: SourceCommandContext,
  error: unknown,
): CanonicalLiminaCheckIssue {
  return createTaskFailureIssue({
    code: 'LIMINA_SOURCE_CHECK_FAILED',
    filePath: context.config.configPath,
    fix: 'Inspect the source check error above, then rerun `limina source check` or `limina check`.',
    reason: `Source check failed: ${formatErrorMessage(error)}.`,
    rootDir: context.config.rootDir,
    task: 'source:check',
    title: 'Source check failed',
  });
}

export function isHandleSourceCommandError(
  context: SourceCommandContext,
  error: unknown,
): false {
  const issues =
    error instanceof LiminaStructuredError
      ? error.issues
      : [createUnexpectedErrorIssue(context, error)];
  recordDeferredIssues(context.options, issues);
  if (
    !isCommandReportDeferred(context.options) &&
    !(error instanceof LiminaStructuredError)
  ) {
    SourceLogger.error(
      `source check failed: ${formatErrorMessage(error)}`,
      context.elapsed(),
    );
  }
  context.task?.fail('source check failed');

  if (error instanceof LiminaStructuredError) {
    return false;
  }

  throw error;
}
