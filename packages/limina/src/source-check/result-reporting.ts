import { shouldUseColor } from '#utils/reporting';
import { currentProfile } from '../application/analysis/observability';
import { writeCompletedStandaloneSourceCheckSnapshots } from '../check-reporting/snapshot';
import { recordGovernanceDurations } from '../execution/stats';
import { SourceLogger } from '../logger';
import { formatSourceCheckHumanReport, type SourceCheckIssue } from './report';
import type { SourceCheckState } from './run-state';

type SourceCheckResultInput = Readonly<
  Pick<
    SourceCheckState,
    | 'checkItems'
    | 'checks'
    | 'config'
    | 'findings'
    | 'options'
    | 'preflight'
    | 'readView'
    | 'sourceIssues'
  > & { projectCount: number }
>;

function collectStructuredIssues(
  state: SourceCheckResultInput,
): SourceCheckIssue[] {
  return [...state.sourceIssues, ...state.findings];
}

function publishStructuredIssues(
  state: SourceCheckResultInput,
  issues: SourceCheckIssue[],
): void {
  state.options.sourceIssues?.push(...issues);
  state.options.onSourceSnapshot?.(issues);
}

function getReportCommand(state: SourceCheckResultInput): string {
  return state.options.report?.command ?? 'limina source check';
}

async function persistIssues(
  state: SourceCheckResultInput,
  issues: SourceCheckIssue[],
): Promise<void> {
  if (state.options.deferSnapshot === true) {
    return;
  }

  state.readView?.assertCurrent();
  await writeCompletedStandaloneSourceCheckSnapshots({
    assertCurrent: state.readView?.publicationGuard,
    artifactNamespace:
      (state.readView?.queries === undefined
        ? undefined
        : state.readView.snapshot.namespace) ??
      state.preflight.artifactNamespace,
    command: getReportCommand(state),
    issues,
    rootDir: state.config.rootDir,
  });
}

function reportFailureStats(state: SourceCheckResultInput): void {
  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: 0,
    total: state.checks.value,
  });
}

function logFailure(
  state: SourceCheckResultInput,
  issues: SourceCheckIssue[],
): void {
  if (state.options.report?.defer === true) {
    return;
  }

  SourceLogger.error(
    formatSourceCheckHumanReport({
      color: shouldUseColor(),
      config: state.config,
      issues,
      report: state.options.report,
    }),
  );
}

function isReportSuccess(state: SourceCheckResultInput): true {
  if (state.options.logSuccess !== false) {
    SourceLogger.success(
      `Checked ${state.projectCount} source project owners; package scopes are valid.`,
    );
  }

  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: state.checks.value,
    total: state.checks.value,
  });
  return true;
}

export async function isFinishSourceCheck(
  state: SourceCheckResultInput,
): Promise<boolean> {
  state.readView?.assertCurrent();
  recordGovernanceDurations('source', state.checkItems);
  currentProfile()?.metric(
    'governance.source.checks',
    ['invocation'],
    'items',
    state.checks.value,
  );
  currentProfile()?.metric(
    'governance.source.projects',
    ['invocation'],
    'items',
    state.projectCount,
  );
  const issues = collectStructuredIssues(state);

  publishStructuredIssues(state, issues);
  state.readView?.assertCurrent();
  await persistIssues(state, issues);
  state.readView?.assertCurrent();
  if (issues.length === 0) {
    return isReportSuccess(state);
  }

  reportFailureStats(state);
  logFailure(state, issues);
  return false;
}
