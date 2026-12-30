import { toRelativePath } from '#utils/path';
import { formatShellCommand } from '../check-reporting/shell-command';
import { createTaskFailureIssue } from '../check-reporting/snapshot';
import { formatErrorMessage } from '../logger';
import { resolveOutputBuildPath } from '../typecheck/build/target-resolution';
import { runBuildWithWatch } from '../typecheck/managed-watch';
import {
  runBuildImpl,
  type RunBuildOptions,
  type RunBuildResult,
  runCheckerBuildImpl,
  type RunCheckerBuildOptions,
  type RunCheckerBuildResult,
  runCheckerTypecheckImpl,
  type RunCheckerTypecheckOptions,
  type RunCheckerTypecheckResult,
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

export type {
  RunBuildOptions,
  RunBuildResult,
  RunCheckerBuildOptions,
  RunCheckerBuildResult,
  RunCheckerTypecheckOptions,
  RunCheckerTypecheckResult,
} from '../typecheck/runner';
export type {
  CheckerTargetId,
  CheckerTargetOutcome,
  TypecheckRunner,
  TypecheckTarget,
  TypecheckTargetResult,
} from '../typecheck/targets';

export async function runBuild(
  options: RunBuildOptions & DeferredCheckIssueOptions,
): Promise<RunBuildResult> {
  const outputBuildTarget = resolveOutputBuildPath(options);
  const relative = toRelativePath(
    options.cwd ?? process.cwd(),
    outputBuildTarget,
  );
  const verifyCommand = formatShellCommand([
    'limina',
    'build',
    relative.startsWith('-') ? `./${relative}` : relative,
  ]);
  return runTypecheckLifecycleCommand({
    createResultFailureIssues(commandOptions, result) {
      if (result.failureKind === 'target-selection') {
        // The heading belongs in the summary. Keep the remaining lines
        // separate so each project and its owner wrap independently.
        const [heading, ...detailLines] =
          result.problems?.flatMap((problem) => problem.split(/\r?\n/u)) ?? [];
        return [
          createTaskFailureIssue({
            code: 'LIMINA_CHECKER_TARGET_SELECTION_FAILED',
            detailLines,
            filePath: outputBuildTarget,
            reason: heading?.replace(/:$/u, '.'),
            rootDir: result.projectRootDir,
            task: 'checker:build',
            title: 'Build target selection failed',
            verifyCommands: [verifyCommand],
          }),
        ];
      }
      return createCheckerFailureIssues({
        failedTargets: result.failedTargets,
        fallbackFilePath: getCheckerFailureFilePath(commandOptions),
        fallbackReason: 'Checker build finished with failures.',
        failureKind: result.failureKind,
        fix: 'Inspect the build output above and correct the reported problems.',
        verifyCommand,
        projectRootDir: result.projectRootDir,
        problems: result.problems,
        task: 'checker:build',
        title: 'Checker build failed',
      });
    },
    createUnexpectedIssue: (commandOptions, error) => {
      const errorMessage = formatErrorMessage(error);
      return createTaskFailureIssue({
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        detailLines: [errorMessage],
        filePath: getCheckerFailureFilePath(commandOptions),
        fix: 'Inspect the build error above and correct the reported problems.',
        verifyCommands: [verifyCommand],
        reason: `Checker build failed: ${errorMessage}.`,
        rootDir: commandOptions.config.rootDir,
        task: 'checker:build',
        title: 'Checker build failed',
      });
    },
    execute: (commandOptions, preflight) =>
      runBuildImpl(
        { ...commandOptions, preflight },
        commandOptions.outputBuildTarget,
      ),
    label: 'build',
    options: { ...options, outputBuildTarget },
    reportCommand: 'limina build',
    reportTitle: 'Build summary',
  });
}

export async function runCheckerBuild(
  options: RunCheckerBuildOptions & DeferredCheckIssueOptions,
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
      const errorMessage = formatErrorMessage(error);
      const isDeferred = isTypecheckReportDeferred(commandOptions);
      return createTaskFailureIssue({
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        ...(isDeferred
          ? {
              reason: 'Checker build failed.',
              summary: 'Checker build failed',
            }
          : {
              detailLines: [errorMessage],
              reason: `Checker build failed: ${errorMessage}.`,
            }),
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
      runBuildWithWatch({ ...commandOptions, preflight }, runCheckerBuildImpl),
    label: 'checker build',
    options,
    reportCommand: 'limina checker build',
    reportTitle: 'Checker build summary',
  });
}

export async function runCheckerTypecheck(
  options: RunCheckerTypecheckOptions & DeferredCheckIssueOptions,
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
  });
}
