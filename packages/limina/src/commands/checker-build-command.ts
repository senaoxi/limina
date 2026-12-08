import { createTaskFailureIssue } from '../check-reporting/snapshot';
import { formatErrorMessage } from '../logger';
import {
  runCheckerBuildImpl,
  type RunCheckerBuildOptions,
  type RunCheckerBuildResult,
} from '../typecheck/runner';
import {
  createCheckerFailureIssues,
  getCheckerFailureFilePath,
} from './checker-failure-issues';
import {
  type DeferredCheckIssueOptions,
  isTypecheckReportDeferred,
  runTypecheckLifecycleCommand,
} from './typecheck-command-shared';

type CheckerBuildCommandOptions = RunCheckerBuildOptions &
  DeferredCheckIssueOptions;

function getUnexpectedBuildIssuePresentation(
  isDeferred: boolean,
  errorMessage: string,
): {
  detailLines?: string[];
  reason: string;
  summary?: string;
} {
  if (isDeferred) {
    return {
      reason: 'Checker build failed.',
      summary: 'Checker build failed',
    };
  }

  return {
    detailLines: [errorMessage],
    reason: `Checker build failed: ${errorMessage}.`,
  };
}

export async function runCheckerBuild(
  options: CheckerBuildCommandOptions,
): Promise<RunCheckerBuildResult> {
  return runTypecheckLifecycleCommand({
    createResultFailureIssues: (commandOptions, result) => {
      const isDeferred = isTypecheckReportDeferred(commandOptions);
      return createCheckerFailureIssues({
        failedTargets: result.failedTargets,
        fallbackFilePath: getCheckerFailureFilePath(commandOptions),
        fallbackReason: 'Checker build finished with failures.',
        failureKind: result.failureKind,
        fix: isDeferred
          ? 'Run `limina checker build` to inspect the checker diagnostics, then rerun `limina check`.'
          : 'Inspect the checker build output above, then rerun `limina checker build` or `limina check`.',
        hideExecutionDetails: isDeferred,
        projectRootDir: result.projectRootDir,
        problems: result.problems,
        task: 'checker:build',
        title: 'Checker build failed',
      });
    },
    createUnexpectedIssue: (commandOptions, error) => {
      const isDeferred = isTypecheckReportDeferred(commandOptions);
      return createTaskFailureIssue({
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        ...getUnexpectedBuildIssuePresentation(
          isDeferred,
          formatErrorMessage(error),
        ),
        filePath: getCheckerFailureFilePath(commandOptions),
        fix: isDeferred
          ? 'Run `limina checker build` to inspect the checker error, then rerun `limina check`.'
          : 'Inspect the checker build error above, then rerun `limina checker build` or `limina check`.',
        rootDir: commandOptions.config.rootDir,
        task: 'checker:build',
        title: 'Checker build failed',
      });
    },
    execute: (commandOptions, preflight) =>
      runCheckerBuildImpl({ ...commandOptions, preflight }),
    label: 'checker build',
    options,
    reportCommand: 'limina checker build',
    reportTitle: 'Checker build summary',
    suppressForProgress: true,
  });
}
