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
import type { ProofVerdictCacheData } from '../governance/verdict-cache';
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
import { isBlockingProofFinding, type ProofFinding } from './findings';
import {
  type CheckerCoverageTarget,
  PROOF_PROGRESS_ITEM_NAMES,
  type RunProofCheckImplOptions,
} from './runner-types';

export interface ProofRunState {
  coverageCounts?: Pick<
    ProofVerdictCacheData,
    'checkerCoverageCount' | 'expectedSourceFileCount' | 'graphCoverageCount'
  >;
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
  ensureExpectedSourceFiles: () => Promise<Set<string>>;
}

export type ProofPhase = (state: ProofRunState) => Promise<boolean>;

export type ProofPhaseTarget = Pick<
  ProofRunState,
  | 'checks'
  | 'checkItems'
  | 'config'
  | 'findings'
  | 'options'
  | 'preflight'
  | 'readView'
>;

export type ProofWarningTarget = Pick<
  ProofRunState,
  'config' | 'findings' | 'options' | 'preflight' | 'readView'
>;

function pushOptional<T>(target: T[] | undefined, values: readonly T[]): void {
  target?.push(...values);
}

async function collectFindings(
  state: ProofWarningTarget,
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

function logFailure(
  state: ProofWarningTarget,
  issues: LiminaCheckIssue[],
): void {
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

export function hasBlockingProofFindings(
  state: Pick<ProofRunState, 'findings'>,
): boolean {
  return state.findings.some(isBlockingProofFinding);
}

export async function publishProofWarnings(
  state: ProofWarningTarget,
): Promise<void> {
  if (state.findings.length === 0) {
    return;
  }

  const issues = await collectFindings(state);
  if (state.options.report?.defer === true) {
    return;
  }

  ProofLogger.warn(
    formatProofFindingReport({
      config: state.config,
      findings: state.findings,
      issues,
      report: state.options.report,
    }),
  );
}

export async function isFinishProofPhase(
  state: ProofPhaseTarget,
): Promise<boolean> {
  if (!hasBlockingProofFindings(state)) {
    return true;
  }

  await state.readView?.commitInputs();
  state.readView?.assertCurrent();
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
    () => findings.filter(isBlockingProofFinding).length,
    () => checks.value,
    { plannedItems: PROOF_PROGRESS_ITEM_NAMES, progress: options.progress },
  );
  const preflight = resolvePreflight(config, options);
  const readView = capture?.(preflight);
  const reads = readView?.queries ?? preflight;
  const generatedGraph = await reads.ensureGeneratedGraph();
  readView?.assertCurrent();
  const graphCollection = await reads.ensureGraphProjectRoutes();
  const entryCollection = await reads.ensureCheckerEntryProjectRoutes();
  const entryRoutes = entryCollection.routes;
  const entryProjectPaths = uniqueSortedStrings(
    entryRoutes.flatMap((route) => route.projectPaths),
  );
  const ordinaryConfigPaths = collectGeneratedSourceConfigPaths(generatedGraph);
  const workspaceLookup = await reads.ensureWorkspaceLookupIndex();
  readView?.assertCurrent();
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
    dtsConfigPaths: entryProjectPaths.filter((configPath) =>
      isDtsConfigPath(configPath, config.rootDir),
    ),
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
    ensureExpectedSourceFiles: () => reads.ensureExpectedSourceFiles(),
  };
}
