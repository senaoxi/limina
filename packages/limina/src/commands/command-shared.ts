import { shouldUseColor } from '#utils/reporting';
import type { createElapsedTimer } from 'logaria/helper';
import { LiminaStructuredError } from '../check-reporting/errors';
import {
  type CheckIssueReportOptions,
  formatCheckIssueHumanReport,
} from '../check-reporting/human';
import {
  appendCheckIssues,
  completeCheckIssueSnapshot,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import type { LiminaArtifactNamespace } from '../domain/artifacts/namespace';
import type { TaskProgressReporter } from '../execution/progress';
import type { LiminaFlowReporter } from '../flow';
import { reportCommandResult } from '../logger';

export interface CommandLifecycleOptions {
  clearScreen?: boolean;
  deferSnapshot?: boolean;
  flow?: LiminaFlowReporter;
  flowDepth?: number;
  issues?: LiminaCheckIssue[];
  progress?: TaskProgressReporter;
  report?: CheckIssueReportOptions;
}

export interface CommandTaskHandle {
  fail(reason: string, details?: { error: unknown }): void;
  pass(): void;
  skip?(reason: string): void;
}

export function isCommandReportDeferred(
  options: CommandLifecycleOptions,
): boolean {
  return options.report?.defer === true;
}

export function isCommandInteractiveFlow(
  options: CommandLifecycleOptions,
): boolean {
  return options.flow?.interactive === true;
}

export function isCommandSnapshotDeferred(
  options: CommandLifecycleOptions,
): boolean {
  return options.deferSnapshot === true;
}

export function shouldClearCommandScreen(
  options: CommandLifecycleOptions,
): boolean {
  return options.clearScreen !== false;
}

export function shouldLogCommandSuccess(
  options: CommandLifecycleOptions,
): boolean {
  return (
    !isCommandReportDeferred(options) && !isCommandInteractiveFlow(options)
  );
}

export function getCommandReportCommand(
  options: CommandLifecycleOptions,
  fallback: string,
): string {
  return options.report?.command ?? fallback;
}

export function getCommandReportVerbose(
  options: CommandLifecycleOptions,
): boolean | undefined {
  return options.report?.verbose;
}

export function createCommandFlowTask(
  options: CommandLifecycleOptions,
  label: string,
  shouldSuppressForProgress = true,
): CommandTaskHandle | undefined {
  const task =
    shouldSuppressForProgress && options.progress !== undefined
      ? undefined
      : options.flow?.start(label, { depth: options.flowDepth ?? 0 });
  if (!task) return task;
  return {
    pass: () => reportCommandResult(() => task.pass()),
    fail: (...failure) => reportCommandResult(() => task.fail(...failure)),
    skip: (reason) => reportCommandResult(() => task.skip(reason)),
  };
}

export function failCommandTask(
  task: CommandTaskHandle | undefined,
  reason: string,
  details?: { error: unknown },
): void {
  if (task === undefined) return;
  if (details === undefined) {
    task.fail(reason);
    return;
  }
  task.fail(reason, details);
}

export function getStructuredErrorDetails(
  error: unknown,
): { error: unknown } | undefined {
  return error instanceof LiminaStructuredError ? undefined : { error };
}

export async function persistCommandIssues(options: {
  artifactNamespace: LiminaArtifactNamespace;
  assertCurrent?: () => void;
  commandOptions: CommandLifecycleOptions;
  issues: readonly LiminaCheckIssue[];
  rootDir: string;
}): Promise<void> {
  if (isCommandSnapshotDeferred(options.commandOptions)) {
    options.commandOptions.issues?.push(...options.issues);
    return;
  }

  await appendCheckIssues({
    artifactNamespace: options.artifactNamespace,
    assertCurrent: options.assertCurrent,
    issues: options.issues,
    rootDir: options.rootDir,
  });
}

export async function completeCommandSnapshot(options: {
  artifactNamespace: LiminaArtifactNamespace;
  assertCurrent?: () => void;
  commandOptions: CommandLifecycleOptions;
  rootDir: string;
}): Promise<void> {
  if (isCommandSnapshotDeferred(options.commandOptions)) return;
  await completeCheckIssueSnapshot({
    artifactNamespace: options.artifactNamespace,
    assertCurrent: options.assertCurrent,
    rootDir: options.rootDir,
  });
}

export function logCommandIssueReport(options: {
  command: string;
  commandOptions: CommandLifecycleOptions;
  elapsed?: ReturnType<ReturnType<typeof createElapsedTimer>>;
  issues: readonly LiminaCheckIssue[];
  log: (
    message: string,
    elapsed?: ReturnType<ReturnType<typeof createElapsedTimer>>,
  ) => void;
  title: string;
}): void {
  if (isCommandReportDeferred(options.commandOptions)) return;
  const formatted = formatCheckIssueHumanReport({
    color: shouldUseColor(),
    command: getCommandReportCommand(options.commandOptions, options.command),
    issues: options.issues,
    title: options.title,
    verbose: getCommandReportVerbose(options.commandOptions),
  });
  if (options.elapsed === undefined) {
    options.log(formatted);
    return;
  }
  options.log(formatted, options.elapsed);
}
