import type { ResolvedLiminaConfig } from '#config/runner';
import { createElapsedTimer } from 'logaria/helper';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  appendTaskFailureIssueIfMissing,
  createTaskFailureIssue,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import { clearCliScreen, formatErrorMessage, ProofLogger } from '../logger';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import { withTaskReadView } from '../preflight/task-read-view';
import {
  isRunProofCheckImpl,
  type RunProofCheckOptions,
} from '../proof/runner';
import {
  type CommandTaskHandle,
  completeCommandSnapshot,
  createCommandFlowTask,
  failCommandTask,
  getStructuredErrorDetails,
  isCommandReportDeferred,
  isCommandSnapshotDeferred,
  logCommandIssueReport,
  persistCommandIssues,
  shouldClearCommandScreen,
  shouldLogCommandSuccess,
} from './command-shared';

export interface ProofCommandContext {
  config: ResolvedLiminaConfig;
  elapsed: ReturnType<typeof createElapsedTimer>;
  options: RunProofCheckOptions;
  preflight: LiminaPreflightManager;
  task: CommandTaskHandle | undefined;
}

export function createProofCommandContext(
  config: ResolvedLiminaConfig,
  options: RunProofCheckOptions,
): ProofCommandContext {
  if (shouldClearCommandScreen(options)) {
    clearCliScreen();
  }

  if (options.flow === undefined) {
    ProofLogger.info('proof check started');
  }

  return {
    config,
    elapsed: createElapsedTimer(),
    options,
    preflight: resolvePreflight(config, options, 'proof:check'),
    task: createCommandFlowTask(options, 'proof check'),
  };
}

function createProofFailureIssue(options: {
  config: ResolvedLiminaConfig;
  detailLines?: readonly string[];
  fix: string;
  reason: string;
}): LiminaCheckIssue {
  return createTaskFailureIssue({
    code: 'LIMINA_PROOF_CHECK_FAILED',
    detailLines: options.detailLines,
    filePath: options.config.configPath,
    fix: options.fix,
    reason: options.reason,
    rootDir: options.config.rootDir,
    task: 'proof:check',
    title: 'Proof check failed',
  });
}

async function recordFailedResult(
  context: ProofCommandContext,
  issues: readonly LiminaCheckIssue[],
  assertCurrent?: () => void,
): Promise<void> {
  const issue = createProofFailureIssue({
    config: context.config,
    fix: 'Inspect the proof check report above, then adjust checker coverage, entry references, or proof.allowlist.',
    reason:
      'Proof check found source coverage or checker graph proof violations.',
  });

  if (isCommandSnapshotDeferred(context.options)) {
    if (issues.length === 0) {
      context.options.issues?.push(issue);
    }
    return;
  }

  await appendTaskFailureIssueIfMissing({
    artifactNamespace: context.preflight.artifactNamespace,
    assertCurrent,
    issue,
    rootDir: context.config.rootDir,
  });
}

export async function isExecuteProofCommand(
  context: ProofCommandContext,
): Promise<boolean> {
  return withTaskReadView('proof', async (capture) => {
    const readView = capture?.(context.preflight);
    const issues = context.options.issues ?? [];
    const isPassed = await isRunProofCheckImpl(
      context.config,
      {
        deferSnapshot: context.options.deferSnapshot,
        generatedGraphProvider: context.options.generatedGraphProvider,
        issues,
        logSuccess: shouldLogCommandSuccess(context.options),
        onStats: context.options.onStats,
        preflight: context.preflight,
        progress: context.options.progress,
        providers: context.options.providers,
        report: context.options.report,
      },
      capture,
    );

    readView?.assertCurrent();
    if (isPassed) {
      await completeCommandSnapshot({
        artifactNamespace: context.preflight.artifactNamespace,
        assertCurrent: readView?.publicationGuard,
        commandOptions: context.options,
        rootDir: context.config.rootDir,
      });
      if (shouldLogCommandSuccess(context.options)) {
        ProofLogger.success('proof check finished', context.elapsed());
      }
      context.task?.pass();
      return true;
    }

    await recordFailedResult(context, issues, readView?.publicationGuard);
    if (
      !isCommandReportDeferred(context.options) &&
      context.options.flow === undefined
    ) {
      ProofLogger.error(
        'proof check finished with failures',
        context.elapsed(),
      );
    }
    failCommandTask(context.task, 'proof check finished with failures');
    return false;
  });
}

export async function handleProofCommandError(
  context: ProofCommandContext,
  error: unknown,
): Promise<never> {
  const errorMessage = formatErrorMessage(error);
  const issues =
    error instanceof LiminaStructuredError
      ? error.issues
      : [
          createProofFailureIssue({
            config: context.config,
            detailLines: [errorMessage],
            fix: 'Inspect the proof check error above, then rerun `limina proof check` or `limina check`.',
            reason: `Proof check failed: ${errorMessage}.`,
          }),
        ];
  await persistCommandIssues({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    issues,
    rootDir: context.config.rootDir,
  });
  if (!(error instanceof LiminaStructuredError)) {
    logCommandIssueReport({
      command: 'limina proof check',
      commandOptions: context.options,
      elapsed: context.elapsed(),
      issues,
      log: (message, elapsed) => ProofLogger.error(message, elapsed),
      title: 'Proof check summary',
    });
  }
  failCommandTask(
    context.task,
    'proof check failed',
    getStructuredErrorDetails(error),
  );
  throw error;
}
