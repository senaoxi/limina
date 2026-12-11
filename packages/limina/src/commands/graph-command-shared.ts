import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import { clearCliScreen, GraphLogger } from '../logger';
import {
  type CommandLifecycleOptions,
  type CommandTaskHandle,
  logCommandIssueReport,
  shouldClearCommandScreen,
} from './command-shared';

export type GraphCommandOptionsBase = CommandLifecycleOptions;
export type GraphCommandTask = CommandTaskHandle;

export {
  createCommandFlowTask as createGraphCommandTask,
  failCommandTask as failGraphTask,
  isCommandInteractiveFlow as isGraphInteractiveFlow,
  isCommandReportDeferred as isGraphReportDeferred,
  isCommandSnapshotDeferred as isGraphSnapshotDeferred,
  persistCommandIssues as persistGraphIssues,
  shouldLogCommandSuccess as shouldLogGraphSuccess,
} from './command-shared';

export function prepareGraphCommand(options: GraphCommandOptionsBase): void {
  if (shouldClearCommandScreen(options)) {
    clearCliScreen();
  }
}

export function logGraphIssueReport(options: {
  command: string;
  commandOptions: GraphCommandOptionsBase;
  issues: readonly LiminaCheckIssue[];
  title: string;
}): void {
  logCommandIssueReport({
    command: options.command,
    commandOptions: options.commandOptions,
    issues: options.issues,
    log: (message) => GraphLogger.error(message),
    title: options.title,
  });
}

export function passGraphTask(task: GraphCommandTask | undefined): void {
  task?.pass();
}
