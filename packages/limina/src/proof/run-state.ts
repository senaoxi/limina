import type { ResolvedLiminaConfig } from '#config/runner';
import {
  appendCheckIssues,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { ProofLogger } from '../logger';
import type { LiminaPreflightManager } from '../preflight';
import type { TaskReadView } from '../preflight/task-read-view';
import {
  collectProofReportIssues,
  formatProofFindingReport,
} from './finding-utilities';
import type { ProofFinding } from './findings';
import {
  PROOF_PROGRESS_ITEM_NAMES,
  type RunProofCheckImplOptions,
} from './runner-types';

export function createProofRunState(
  config: ResolvedLiminaConfig,
  options: RunProofCheckImplOptions,
  preflight: LiminaPreflightManager,
  readView: TaskReadView | undefined,
): ProofRunState {
  const findings: ProofFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length,
    () => checks.value,
    { plannedItems: PROOF_PROGRESS_ITEM_NAMES, progress: options.progress },
  );
  return { config, options, preflight, readView, findings, checks, checkItems };
}

export interface ProofRunState {
  readonly checks: ReturnType<typeof createCheckCounter>;
  readonly checkItems: ReturnType<typeof createCheckItemAccumulator>;
  readonly config: ResolvedLiminaConfig;
  readonly options: RunProofCheckImplOptions;
  readonly preflight: LiminaPreflightManager;
  readonly readView: TaskReadView | undefined;
  readonly findings: ProofFinding[];
}

function pushOptional<T>(target: T[] | undefined, values: readonly T[]): void {
  target?.push(...values);
}

async function collectFindings(
  state: ProofRunState,
): Promise<LiminaCheckIssue[]> {
  state.readView?.assertCurrent();
  pushOptional(state.options.findingSink, state.findings);
  const issues = collectProofReportIssues({
    config: state.config,
    findings: state.findings,
  });

  pushOptional(state.options.issues, issues);
  if (state.options.deferSnapshot !== true) {
    state.readView?.assertCurrent();
    await appendCheckIssues({
      assertCurrent: state.readView?.publicationGuard,
      artifactNamespace:
        (state.readView?.queries === undefined
          ? undefined
          : state.readView.snapshot.namespace) ??
        state.preflight.artifactNamespace,
      issues,
      rootDir: state.config.rootDir,
    });
  }

  return issues;
}

function logFailure(state: ProofRunState, issues: LiminaCheckIssue[]): void {
  if (state.options.report?.defer === true) {
    return;
  }

  ProofLogger.error(
    formatProofFindingReport({
      config: state.config,
      findings: state.findings,
      issues,
      report: state.options.report,
    }),
  );
}

export async function isProofSuccessful(
  state: ProofRunState,
): Promise<boolean> {
  state.readView?.assertCurrent();
  state.readView?.compare();
  const isPassed = state.findings.length === 0;
  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: isPassed ? state.checks.value : 0,
    total: state.checks.value,
  });
  if (!isPassed) logFailure(state, await collectFindings(state));
  return isPassed;
}
