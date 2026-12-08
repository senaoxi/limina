import { createTaskFailureIssue } from '../check-reporting/snapshot';
import { formatErrorMessage } from '../logger';
import {
  runCheckerTypecheckImpl,
  type RunCheckerTypecheckOptions,
  type RunCheckerTypecheckResult,
} from '../typecheck/runner';
import { createCheckerFailureIssues } from './checker-failure-issues';
import {
  type DeferredCheckIssueOptions,
  isTypecheckReportDeferred,
  runTypecheckLifecycleCommand,
} from './typecheck-command-shared';

type CheckerTypecheckCommandOptions = RunCheckerTypecheckOptions &
  DeferredCheckIssueOptions;

export async function runCheckerTypecheck(
  options: CheckerTypecheckCommandOptions,
): Promise<RunCheckerTypecheckResult> {
  return runTypecheckLifecycleCommand({
    createResultFailureIssues: (commandOptions, result) => {
      const isDeferred = isTypecheckReportDeferred(commandOptions);
      return createCheckerFailureIssues({
        failedTargets: result.failedTargets,
        fallbackCheckerNames: result.checkerNames,
        fallbackFilePath: commandOptions.config.configPath,
        fallbackReason: 'Checker typecheck finished with failures.',
        failureKind: result.failureKind,
        fix: isDeferred
          ? 'Run `limina checker typecheck` to inspect the checker diagnostics, then rerun `limina check`.'
          : 'Inspect the checker typecheck output above, then rerun `limina checker typecheck` or `limina check`.',
        projectRootDir: result.projectRootDir,
        problems: result.problems,
        task: 'checker:typecheck',
        title: 'Checker typecheck failed',
      });
    },
    createUnexpectedIssue: (commandOptions, error) => {
      const errorMessage = formatErrorMessage(error);
      const isDeferred = isTypecheckReportDeferred(commandOptions);
      return createTaskFailureIssue({
        code: 'LIMINA_CHECKER_TYPECHECK_FAILED',
        detailLines: [errorMessage],
        filePath: commandOptions.config.configPath,
        fix: isDeferred
          ? 'Run `limina checker typecheck` to inspect the checker error, then rerun `limina check`.'
          : 'Inspect the checker typecheck error above, then rerun `limina checker typecheck` or `limina check`.',
        reason: `Checker typecheck failed: ${errorMessage}.`,
        rootDir: commandOptions.config.rootDir,
        task: 'checker:typecheck',
        title: 'Checker typecheck failed',
      });
    },
    execute: (commandOptions, preflight) =>
      runCheckerTypecheckImpl({ ...commandOptions, preflight }),
    label: 'checker typecheck',
    options,
    reportCommand: 'limina checker typecheck',
    reportTitle: 'Checker typecheck summary',
    suppressForProgress: true,
  });
}
