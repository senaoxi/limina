import { createElapsedTimer } from 'logaria/helper';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  createTaskFailureIssue,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import { clearCliScreen, formatErrorMessage, PackageLogger } from '../logger';
import {
  runPackageCheckImpl,
  type RunPackageCheckOptions,
} from '../package-check/runner';
import { type LiminaPreflightManager, resolvePreflight } from '../preflight';
import {
  type CommandTaskHandle,
  completeCommandSnapshot,
  createCommandFlowTask,
  failCommandTask,
  getStructuredErrorDetails,
  isCommandReportDeferred,
  logCommandIssueReport,
  persistCommandIssues,
  shouldClearCommandScreen,
  shouldLogCommandSuccess,
} from './command-shared';

export interface PackageCommandContext {
  elapsed: ReturnType<typeof createElapsedTimer>;
  options: RunPackageCheckOptions;
  preflight: LiminaPreflightManager;
  task: CommandTaskHandle | undefined;
}

export function createPackageCommandContext(
  options: RunPackageCheckOptions,
): PackageCommandContext {
  const context: PackageCommandContext = {
    elapsed: createElapsedTimer(),
    options,
    preflight: resolvePreflight(options.config, options),
    task: createCommandFlowTask(options, 'package check'),
  };

  if (shouldClearCommandScreen(options)) {
    clearCliScreen();
  }

  if (!isCommandReportDeferred(options)) {
    PackageLogger.info('package check started');
  }
  return context;
}

function createPackageFailureIssue(options: {
  commandOptions: RunPackageCheckOptions;
  detailLines?: readonly string[];
  fix: string;
  reason: string;
}): LiminaCheckIssue {
  const packageNames = options.commandOptions.packageNames;
  return createTaskFailureIssue({
    code: 'LIMINA_PACKAGE_CHECK_FAILED',
    detailLines: options.detailLines,
    filePath: options.commandOptions.config.configPath,
    fix: options.fix,
    packageName: packageNames?.length === 1 ? packageNames[0] : undefined,
    reason: options.reason,
    rootDir: options.commandOptions.config.rootDir,
    task: 'package:check',
    title: 'Package check failed',
    tool: options.commandOptions.tool ?? 'all',
  });
}

function logPackageReport(
  context: PackageCommandContext,
  issues: readonly LiminaCheckIssue[],
): void {
  logCommandIssueReport({
    command: 'limina package check',
    commandOptions: context.options,
    elapsed: context.elapsed(),
    issues,
    log: (message, elapsed) => PackageLogger.error(message, elapsed),
    title: 'Package check summary',
  });
}

export async function isExecutePackageCommand(
  context: PackageCommandContext,
): Promise<boolean> {
  const issues: LiminaCheckIssue[] = [];
  const isPassed = await runPackageCheckImpl({
    ...context.options,
    issues,
    preflight: context.preflight,
  });

  if (isPassed) {
    await completeCommandSnapshot({
      artifactNamespace: context.preflight.artifactNamespace,
      commandOptions: context.options,
      rootDir: context.options.config.rootDir,
    });
    if (shouldLogCommandSuccess(context.options)) {
      PackageLogger.success('package check finished', context.elapsed());
    }
    context.task?.pass();
    return true;
  }

  const reportIssues =
    issues.length > 0
      ? issues
      : [
          createPackageFailureIssue({
            commandOptions: context.options,
            fix: 'Inspect the package check report above, then rerun `limina package check` or the package pipeline.',
            reason:
              'Package check found package manifest, publint, ATTW, or published boundary failures.',
          }),
        ];
  await persistCommandIssues({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    issues: reportIssues,
    rootDir: context.options.config.rootDir,
  });
  logPackageReport(context, reportIssues);
  failCommandTask(context.task, 'package check finished with failures');
  return false;
}

function createPackageCheckErrorIssues(
  error: unknown,
  options: RunPackageCheckOptions,
): readonly LiminaCheckIssue[] {
  if (error instanceof LiminaStructuredError) return error.issues;
  const errorMessage = formatErrorMessage(error);
  return [
    createPackageFailureIssue({
      commandOptions: options,
      detailLines: [errorMessage],
      fix: 'Inspect the package check error above, then rerun `limina package check` or the package pipeline.',
      reason: `Package check failed: ${errorMessage}.`,
    }),
  ];
}

export async function handlePackageCommandError(
  context: PackageCommandContext,
  error: unknown,
): Promise<never> {
  const issues = createPackageCheckErrorIssues(error, context.options);
  await persistCommandIssues({
    artifactNamespace: context.preflight.artifactNamespace,
    commandOptions: context.options,
    issues,
    rootDir: context.options.config.rootDir,
  });
  logPackageReport(context, issues);
  failCommandTask(
    context.task,
    'package check failed',
    getStructuredErrorDetails(error),
  );
  throw error;
}
