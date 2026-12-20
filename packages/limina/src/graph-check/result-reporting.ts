import {
  type CheckIssueReportOptions,
  formatCheckIssueHumanReport,
} from '../check-reporting/human';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import { GraphLogger } from '../logger';
import { shouldUseColor } from '../utils/reporting';
import { createGraphCheckIssuesFromFindings } from './findings';
import type { GraphCheckState } from './run-state';

function pushIssues(
  target: LiminaCheckIssue[] | undefined,
  issues: LiminaCheckIssue[],
): void {
  target?.push(...issues);
}

function isReportDeferred(
  report: CheckIssueReportOptions | undefined,
): boolean {
  return report?.defer === true;
}

function getReportCommand(report: CheckIssueReportOptions | undefined): string {
  return report?.command ?? 'limina graph check';
}

function getReportVerbose(
  report: CheckIssueReportOptions | undefined,
): boolean | undefined {
  return report?.verbose;
}

function logFailure(
  issues: LiminaCheckIssue[],
  report: CheckIssueReportOptions | undefined,
): void {
  if (isReportDeferred(report)) {
    return;
  }

  GraphLogger.error(
    formatCheckIssueHumanReport({
      color: shouldUseColor(),
      command: getReportCommand(report),
      issues,
      title: 'Graph check summary',
      verbose: getReportVerbose(report),
    }),
  );
}

type FinishGraphCheckInput = Pick<
  GraphCheckState,
  'checkItems' | 'checks' | 'config' | 'findings' | 'options' | 'readView'
>;

function isReportGraphFailure(state: FinishGraphCheckInput): false {
  const issues = createGraphCheckIssuesFromFindings({
    config: state.config,
    findings: state.findings,
  });

  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: 0,
    total: state.checks.value,
  });
  state.readView?.assertCurrent();
  pushIssues(state.options.issues, issues);
  logFailure(issues, state.options.report);
  return false;
}

function isReportGraphSuccess(
  state: FinishGraphCheckInput,
  projectCount: number,
): true {
  if (state.options.logSuccess !== false) {
    GraphLogger.success(
      `Checked ${projectCount} graph projects; references are valid.`,
    );
  }

  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: state.checks.value,
    total: state.checks.value,
  });
  state.readView?.assertCurrent();
  return true;
}

export function isFinishGraphCheck(
  state: FinishGraphCheckInput,
  projectCount: number,
): boolean {
  state.readView?.assertCurrent();
  return state.findings.length > 0
    ? isReportGraphFailure(state)
    : isReportGraphSuccess(state, projectCount);
}

export function isReportGraphPreparationFailure(
  options: GraphCheckState['options'],
  issues: LiminaCheckIssue[],
): false {
  options.onStats?.({ items: [], passed: 0, total: issues.length });
  pushIssues(options.issues, issues);
  logFailure(issues, options.report);
  return false;
}
