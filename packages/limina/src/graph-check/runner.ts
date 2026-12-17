import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { workflowMode } from '#utils/workflow-mode';
import { writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'pathe';
import { currentProfile } from '../application/analysis/observability';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import {
  collectDependencyGraph,
  type DependencyGraphDocument,
  stringifyDependencyGraph,
} from '../dependency-graph/runner';
import { measureGraphMaterialization } from '../execution/graph-materialization-progress';
import {
  measureTaskProgress,
  reportGovernanceWork,
} from '../execution/progress';
import {
  createCheckCounter,
  createCheckItemAccumulator,
} from '../execution/stats';
import { canUseVerdictCache } from '../governance/verdict-cache';
import { GraphLogger } from '../logger';
import {
  assertGovernanceInputsStable,
  currentDaemonSession,
  DaemonComputeDisconnectedError,
  getHydratedGraphBinding,
  governancePublication,
  type GovernanceTaskSummary,
  runGovernanceTaskThroughDaemon,
} from '../preflight/daemon-bridge';
import { withPreflight } from '../preflight/resolve';
import {
  type CaptureTaskReadView,
  type TaskReadView,
  withTaskReadView,
} from '../preflight/task-read-view';
import {
  runGraphRoutePhase,
  runProjectReferencePhase,
  runReferenceCompletenessPhase,
} from './phases';
import {
  isFinishGraphCheck,
  isReportGraphPreparationFailure,
} from './result-reporting';
import { createGraphCheckState, recordGraphCheckProjects } from './run-state';
import {
  GRAPH_CHECK_ITEM_NAMES,
  type RunGraphCheckImplOptions,
  type RunGraphExportOptions,
  type RunGraphPrepareOptions,
} from './runner-types';

export type {
  RunGraphCheckOptions,
  RunGraphExportOptions,
  RunGraphPrepareOptions,
} from './runner-types';

const GRAPH_CHECK_TASK_ID = 'builtin:graph-check';

interface GraphCheckPhaseSummary {
  readonly checks: number;
  readonly completeness: number;
  readonly projects: number;
  readonly references: number;
  readonly routes: number;
}

interface GraphCheckExecutionResult {
  readonly canReportOk: boolean;
  readonly passed: boolean;
  readonly snapshotId: string | undefined;
  readonly summary: GovernanceTaskSummary | undefined;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseGraphCheckSummary(
  summary: GovernanceTaskSummary | undefined,
): GraphCheckPhaseSummary | undefined {
  const phases = summary?.phaseChecks;
  if (
    !isNonNegativeInteger(summary?.projects) ||
    !isNonNegativeInteger(phases?.routes) ||
    !isNonNegativeInteger(phases?.references) ||
    !isNonNegativeInteger(phases?.completeness)
  ) {
    return undefined;
  }
  const checks = phases.routes + phases.references + phases.completeness;
  if (summary.checks !== undefined && summary.checks !== checks) {
    return undefined;
  }
  return {
    checks,
    completeness: phases.completeness,
    projects: summary.projects,
    references: phases.references,
    routes: phases.routes,
  };
}

function isUsingCustomGraphProviders(
  options: RunGraphCheckImplOptions,
): boolean {
  const preflight = options.preflight;
  return (
    preflight === undefined ||
    preflight.isUsingCustomProviders ||
    (options.providers !== undefined &&
      options.providers !== preflight.providers)
  );
}

function isReportSkippedGraphCheck(
  options: RunGraphCheckImplOptions,
  summary: GraphCheckPhaseSummary,
  readView: TaskReadView | undefined,
): true {
  readView?.assertCurrent();
  const checks = createCheckCounter();
  const checkItems = createCheckItemAccumulator(
    () => 0,
    () => checks.value,
    { plannedItems: GRAPH_CHECK_ITEM_NAMES, progress: options.progress },
  );
  checkItems.start('source graph routes');
  checks.add(summary.routes);
  checkItems.record('source graph routes', { unit: 'projects' });
  checkItems.start('project references');
  checks.add(summary.references);
  checkItems.record('project references', { unit: 'checks' });
  checkItems.start('reference completeness');
  checks.add(summary.completeness);
  checkItems.record('reference completeness', { unit: 'references' });
  recordGraphCheckProjects(summary.projects, summary.projects, 0);
  reportGovernanceWork(options, {
    unit: 'project',
    reused: summary.projects,
    checked: 0,
  });
  if (options.logSuccess !== false) {
    GraphLogger.success(
      `Checked ${summary.projects} graph projects; references are valid.`,
    );
  }
  options.onStats?.({
    items: checkItems.getItems(),
    passed: checks.value,
    total: checks.value,
  });
  readView?.assertCurrent();
  return true;
}

async function executeGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<GraphCheckExecutionResult> {
  let state;
  let preparePhase: ExecutionPhaseItemSnapshot | undefined;
  try {
    state = await measureTaskProgress(
      options.progress,
      'prepare graph check inputs',
      () => createGraphCheckState(config, options, capture),
      undefined,
      (phase) => {
        preparePhase = phase;
      },
    );
  } catch (error) {
    if (
      error instanceof LiminaStructuredError &&
      error.issues.some(
        (issue) => issue.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle,
      )
    ) {
      isReportGraphPreparationFailure(options, error.issues);
      return {
        canReportOk: false,
        passed: false,
        snapshotId: undefined,
        summary: undefined,
      };
    }
    throw error;
  }

  if (preparePhase !== undefined) state.checkItems.recordPhase(preparePhase);

  state.readView?.assertCurrent();
  let routes: number;
  let references: number;
  let completeness: number;
  try {
    const routeBefore = state.checks.value;
    runGraphRoutePhase(state);
    routes = state.checks.value - routeBefore;
    const referenceBefore = state.checks.value;
    const shouldCoordinateB1 =
      !('reused' in state) &&
      !isUsingCustomGraphProviders(options) &&
      options.preflight?.getCycleDiagnosticGraph() === undefined &&
      currentDaemonSession()?.config.configPath === config.configPath;
    if (shouldCoordinateB1) {
      const hasGraphConfigInvalid = state.findings.some(
        (finding) =>
          finding.code === LIMINA_CHECK_ISSUE_CODES.graphConfigInvalid,
      );
      const outcome = await runGovernanceTaskThroughDaemon<unknown, void>({
        cache:
          !hasGraphConfigInvalid &&
          options.preflight?.isForcedAnalysis !== true,
        configPath: config.configPath,
        dataKind: 'derived-reference-graph',
        run: () => {
          const beforeFindings = state.findings.length;
          const beforeChecks = state.checks.value;
          runProjectReferencePhase(state);
          const newFindings = state.findings.slice(beforeFindings);
          const hasDerivedFailure =
            hasGraphConfigInvalid ||
            newFindings.some(
              (finding) =>
                (finding.code === LIMINA_CHECK_ISSUE_CODES.graphAccessDenied &&
                  finding.facts.kind === 'project-reference') ||
                finding.code === LIMINA_CHECK_ISSUE_CODES.graphReferenceCycle ||
                finding.code === LIMINA_CHECK_ISSUE_CODES.graphConfigInvalid,
            );
          return {
            status: hasDerivedFailure ? 'error' : 'ok',
            summary: {
              checks: state.checks.value - beforeChecks,
              projects: state.projectPaths.length,
            },
            value: undefined,
          };
        },
        taskId: 'builtin:b1-derived-graph',
      });
      if (outcome?.kind === 'skip') {
        runProjectReferencePhase(state, { skipDerivedReferenceChecks: true });
      } else if (outcome === undefined) {
        runProjectReferencePhase(state);
      }
    } else {
      runProjectReferencePhase(state);
    }
    references = state.checks.value - referenceBefore;
    const completenessBefore = state.checks.value;
    runReferenceCompletenessPhase(state);
    completeness = state.checks.value - completenessBefore;
  } catch (error) {
    return state.checkItems.failActive(error);
  }
  await state.readView?.commitInputs();
  const binding = getHydratedGraphBinding(state.generatedGraph);
  if (binding !== undefined) {
    await assertGovernanceInputsStable(state.generatedGraph, 'graph');
  }
  state.readView?.compare();
  state.readView?.assertCurrent();
  if (state.findings.length === 0) await state.incremental?.publish();
  const total = state.projectPaths.length;
  const reused =
    'reused' in state ? total : (state.incremental?.hits.size ?? 0);
  reportGovernanceWork(options, {
    unit: 'project',
    reused,
    checked: total - reused,
  });
  const isPassed = isFinishGraphCheck(state);
  const canPublish =
    binding !== undefined &&
    governancePublication(state.generatedGraph, 'graph').canPublish?.() !==
      false;
  return {
    canReportOk:
      isPassed &&
      canPublish &&
      state.graphRoute.diagnostics.length === 0 &&
      options.preflight?.getCycleDiagnosticGraph() === undefined,
    passed: isPassed,
    snapshotId: binding?.snapshotId,
    summary: isPassed
      ? {
          checks: routes + references + completeness,
          phaseChecks: { completeness, references, routes },
          projects: total,
        }
      : undefined,
  };
}

async function isRunGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  const preflight = options.preflight;
  const session = currentDaemonSession();
  const isDaemonEligible =
    preflight !== undefined &&
    session !== undefined &&
    !session.client.isClosed &&
    session.config.configPath === config.configPath &&
    !isUsingCustomGraphProviders(options) &&
    preflight.getCycleDiagnosticGraph() === undefined;
  const canCache =
    isDaemonEligible &&
    canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis || session.force,
      hasCustomMocks: false,
    });
  if (canCache) {
    const outcome = await runGovernanceTaskThroughDaemon<
      unknown,
      GraphCheckExecutionResult
    >({
      cache: true,
      configPath: config.configPath,
      dataKind: 'graph-check',
      run: async () => {
        const result = await executeGraphCheck(config, options, capture);
        return {
          shouldReport: !result.passed || result.canReportOk,
          snapshotId: result.snapshotId,
          status: result.canReportOk ? 'ok' : 'error',
          summary: result.summary,
          value: result,
        };
      },
      snapshotId: preflight.daemonSnapshotId,
      taskId: GRAPH_CHECK_TASK_ID,
    });
    if (outcome?.kind === 'skip') {
      const summary = parseGraphCheckSummary(outcome.summary);
      if (summary !== undefined) {
        return isReportSkippedGraphCheck(
          options,
          summary,
          capture?.(preflight),
        );
      }
    } else if (outcome !== undefined) {
      return outcome.value.passed;
    }
  }
  const result = await executeGraphCheck(config, options, capture);
  if (isDaemonEligible && !result.passed && !session.client.isClosed) {
    try {
      await session.client.reportGovernanceTask({
        dataKind: 'graph-check',
        dataVersion: 'graph-check:error',
        status: 'error',
        taskId: GRAPH_CHECK_TASK_ID,
      });
    } catch (error) {
      if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
      error.reportFallback();
    }
  }
  return result.passed;
}

export async function isRunGraphCheckImpl(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions = {},
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  return withPreflight(config, options, 'graph:check', (preflight) => {
    const scoped = { ...options, preflight };
    return capture === undefined
      ? withTaskReadView('graph', (borrow) =>
          isRunGraphCheck(config, scoped, borrow),
        )
      : isRunGraphCheck(config, scoped, capture);
  });
}

export async function runGraphPrepareImpl(
  config: ResolvedLiminaConfig,
  options: RunGraphPrepareOptions = {},
): Promise<GeneratedTsconfigGraphResult> {
  return withPreflight(config, options, undefined, async (preflight) => {
    const receipt = await measureGraphMaterialization({
      materialize: (onAccess) =>
        preflight.ensureGeneratedArtifactsMaterialized(onAccess),
      progress: options.progress,
      purpose: 'complete',
    });
    return receipt.graph;
  });
}

export async function runGraphExportImpl(
  config: ResolvedLiminaConfig,
  options: RunGraphExportOptions = {},
): Promise<DependencyGraphDocument> {
  const daemonSession =
    options.providers === undefined ? currentDaemonSession() : undefined;
  if (
    daemonSession !== undefined &&
    daemonSession.config.configPath === config.configPath
  ) {
    try {
      const response = await daemonSession.client.prepare({
        canPublish: false,
        config: daemonSession.configPayload,
        force: false,
        needGraphExport: { view: options.view ?? 'all' },
        profile: daemonSession.profile || currentProfile() !== undefined,
        purpose: 'complete',
        subscriptionCapabilities: ['dependency-graph'],
      });
      daemonSession.replayProfileTelemetry(
        currentProfile(),
        response.telemetry,
      );
      if (response.dependencyGraph !== undefined) {
        if (options.outputPath) {
          await mkdir(path.dirname(options.outputPath), { recursive: true });
          writeFileSync(
            options.outputPath,
            stringifyDependencyGraph(response.dependencyGraph),
          );
        }
        return response.dependencyGraph;
      }
    } catch (error) {
      if (!(error instanceof DaemonComputeDisconnectedError)) throw error;
      error.reportFallback();
    }
  }
  return withPreflight(
    config,
    options,
    'dependency-graph',
    async (preflight) => {
      const readView =
        workflowMode() === 'active'
          ? preflight.captureTaskReadView('graph')
          : undefined;
      try {
        const reads = readView?.queries ?? preflight;
        await reads.ensureWorkspaceValidated();
        readView?.assertCurrent();
        const graph = await collectDependencyGraph(config, {
          providers: reads.providers,
          view: options.view,
        });
        readView?.assertCurrent();

        if (options.outputPath) {
          await mkdir(path.dirname(options.outputPath), { recursive: true });
          readView?.assertCurrent();
          const output = stringifyDependencyGraph(graph);
          if (readView === undefined)
            await writeFile(options.outputPath, output);
          else writeFileSync(options.outputPath, output);
        }

        return graph;
      } finally {
        readView?.release();
      }
    },
  );
}
