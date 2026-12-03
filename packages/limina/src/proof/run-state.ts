import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { collectGeneratedSourceConfigPaths } from '#core/build-graph/runner';
import {
  type CheckerGraphProjectRoute,
  isDtsConfigPath,
} from '#core/tsconfig/actions';
import { uniqueCodeUnitSortedStrings as uniqueSortedStrings } from '#utils/collections';
import {
  appendCheckIssues,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import type { WorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { ProofLogger } from '../logger';
import { resolvePreflight } from '../preflight';
import type {
  CaptureTaskReadView,
  TaskReadView,
} from '../preflight/task-read-view';
import { createProofCheckerRouteFinding } from './checker-targets';
import {
  collectProofReportIssues,
  formatProofFindingReport,
} from './finding-utilities';
import type { ProofFinding } from './findings';
import {
  type CheckerCoverageTarget,
  PROOF_PROGRESS_ITEM_NAMES,
  type RunProofCheckImplOptions,
} from './runner-types';

export interface ProofRunState {
  checkerTargets: CheckerCoverageTarget[];
  checks: ReturnType<typeof createCheckCounter>;
  checkItems: ReturnType<typeof createCheckItemAccumulator>;
  config: ResolvedLiminaConfig;
  dtsConfigPaths: string[];
  entryProjectPaths: string[];
  entryRoutes: CheckerGraphProjectRoute[];
  findings: ProofFinding[];
  generatedGraph: GeneratedTsconfigGraphResult;
  graphRoutes: CheckerGraphProjectRoute[];
  options: RunProofCheckImplOptions;
  ordinaryConfigPaths: string[];
  preflight: ReturnType<typeof resolvePreflight>;
  readView: TaskReadView | undefined;
  workspaceLookup: WorkspaceLookupIndex;
}

export type ProofPhase = (state: ProofRunState) => Promise<boolean>;

function pushOptional<T>(target: T[] | undefined, values: readonly T[]): void {
  target?.push(...values);
}

async function collectFindings(
  state: ProofRunState,
): Promise<LiminaCheckIssue[]> {
  pushOptional(state.options.findingSink, state.findings);
  const issues = collectProofReportIssues({
    config: state.config,
    findings: state.findings,
  });

  pushOptional(state.options.issues, issues);
  if (state.options.deferSnapshot !== true) {
    await appendCheckIssues({
      artifactNamespace: state.preflight.artifactNamespace,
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

export async function isFinishProofPhase(
  state: ProofRunState,
): Promise<boolean> {
  if (state.findings.length === 0) {
    return true;
  }

  state.readView?.compare();
  state.options.onStats?.({
    items: state.checkItems.getItems(),
    passed: 0,
    total: state.checks.value,
  });
  logFailure(state, await collectFindings(state));
  return false;
}

export async function createProofRunState(
  config: ResolvedLiminaConfig,
  options: RunProofCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<ProofRunState> {
  const findings: ProofFinding[] = [];
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => findings.length,
    () => checks.value,
    { plannedItems: PROOF_PROGRESS_ITEM_NAMES, progress: options.progress },
  );
  const preflight = resolvePreflight(config, options);
  const readView = capture?.(preflight);
  const generatedGraph = await preflight.ensureGeneratedGraph();
  const graphCollection = await preflight.ensureGraphProjectRoutes();
  const entryCollection = await preflight.ensureCheckerEntryProjectRoutes();
  const entryRoutes = entryCollection.routes;
  const entryProjectPaths = uniqueSortedStrings(
    entryRoutes.flatMap((route) => route.projectPaths),
  );
  const ordinaryConfigPaths = collectGeneratedSourceConfigPaths(generatedGraph);
  const workspaceLookup = await preflight.ensureWorkspaceLookupIndex();
  readView?.observe('generatedGraph', generatedGraph);
  readView?.observe('graphProjectRoutes', graphCollection);
  readView?.observe('checkerEntryProjectRoutes', entryCollection);
  readView?.observe('workspaceLookup', workspaceLookup);

  findings.push(
    ...graphCollection.diagnostics.map((diagnostic) =>
      createProofCheckerRouteFinding({
        checkerName: diagnostic.checkerName,
        diagnostic,
        projection: 'graph',
        workspaceLookup,
      }),
    ),
    ...entryCollection.diagnostics.map((diagnostic) =>
      createProofCheckerRouteFinding({
        checkerName: diagnostic.checkerName,
        diagnostic,
        projection: 'checker-entry',
        workspaceLookup,
      }),
    ),
  );

  return {
    checkerTargets: [],
    checks,
    checkItems,
    config,
    dtsConfigPaths: entryProjectPaths.filter(isDtsConfigPath),
    entryProjectPaths,
    entryRoutes,
    findings,
    generatedGraph,
    graphRoutes: graphCollection.routes,
    options,
    ordinaryConfigPaths,
    preflight,
    readView,
    workspaceLookup,
  };
}
