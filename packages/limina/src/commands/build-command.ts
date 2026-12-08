import { createTaskFailureIssue } from '../check-reporting/snapshot';
import { formatErrorMessage } from '../logger';
import {
  runBuildImpl,
  type RunBuildOptions,
  type RunBuildResult,
} from '../typecheck/runner';
import {
  createCheckerFailureIssues,
  getCheckerFailureFilePath,
} from './checker-failure-issues';
import {
  type DeferredCheckIssueOptions,
  runTypecheckLifecycleCommand,
} from './typecheck-command-shared';

type BuildCommandOptions = RunBuildOptions & DeferredCheckIssueOptions;

export async function runBuild(
  options: BuildCommandOptions,
): Promise<RunBuildResult> {
  return runTypecheckLifecycleCommand({
    createResultFailureIssues: (commandOptions, result) =>
      createCheckerFailureIssues({
        failedTargets: result.failedTargets,
        fallbackFilePath: getCheckerFailureFilePath(commandOptions),
        fallbackReason: 'Checker build finished with failures.',
        failureKind: result.failureKind,
        fix: 'Inspect the build output above, then rerun `limina build <config>`.',
        projectRootDir: result.projectRootDir,
        problems: result.problems,
        task: 'checker:build',
        title: 'Checker build failed',
      }),
    createUnexpectedIssue: (commandOptions, error) => {
      const errorMessage = formatErrorMessage(error);
      return createTaskFailureIssue({
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        detailLines: [errorMessage],
        filePath: getCheckerFailureFilePath(commandOptions),
        fix: 'Inspect the build error above, then rerun `limina build <config>`.',
        reason: `Checker build failed: ${errorMessage}.`,
        rootDir: commandOptions.config.rootDir,
        task: 'checker:build',
        title: 'Checker build failed',
      });
    },
    execute: (commandOptions, preflight) =>
      runBuildImpl({ ...commandOptions, preflight }),
    label: 'build',
    options,
    reportCommand: 'limina checker build',
    reportTitle: 'Build summary',
    suppressForProgress: false,
  });
}
