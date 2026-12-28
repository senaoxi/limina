import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { workflowMode } from '#utils/workflow-mode';
import { writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import nativePath from 'node:path';
import path from 'pathe';
import { currentIncrementalTrace } from '../application/analysis/incremental-trace';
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
import { canUseVerdictCache } from '../governance/verdict-cache';
import {
  assertGovernanceInputsStable,
  beginDaemonFinish,
  currentDaemonSession,
  DaemonComputeDisconnectedError,
  getHydratedGraphBinding,
} from '../preflight/daemon-bridge';
import { withPreflight } from '../preflight/resolve';
import {
  type CaptureTaskReadView,
  withTaskReadView,
} from '../preflight/task-read-view';
import { runDerivedGraphCheck } from './derived-graph-check';
import {
  runGraphRoutePhase,
  runProjectReferencePhase,
  runReferenceCompletenessPhase,
} from './phases';
import {
  isFinishGraphCheck,
  isReportGraphPreparationFailure,
} from './result-reporting';
import { createGraphCheckState } from './run-state';
import type {
  RunGraphCheckImplOptions,
  RunGraphExportOptions,
  RunGraphPrepareOptions,
} from './runner-types';

export type {
  RunGraphCheckOptions,
  RunGraphExportOptions,
  RunGraphPrepareOptions,
} from './runner-types';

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

async function isRunLocalGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<boolean> {
  const trace = currentIncrementalTrace();
  const started = trace?.now();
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
      return isReportGraphPreparationFailure(options, error.issues);
    }
    throw error;
  }

  if (preparePhase !== undefined) state.checkItems.recordPhase(preparePhase);

  state.readView?.assertCurrent();
  try {
    runGraphRoutePhase(state);
    runProjectReferencePhase(state);
    runReferenceCompletenessPhase(state);
  } catch (error) {
    return state.checkItems.failActive(error);
  }
  await state.readView?.commitInputs();
  if (getHydratedGraphBinding(state.generatedGraph) !== undefined) {
    await assertGovernanceInputsStable(state.generatedGraph, 'graph');
  }
  state.readView?.compare();
  state.readView?.assertCurrent();
  if (state.findings.length === 0) await state.incremental?.publish();
  const total = state.projectPaths.length;
  const reused =
    'reused' in state ? total : (state.incremental?.hits.size ?? 0);
  trace?.emit({
    kind: 'client-graph-pass',
    projects: total,
    reused,
    durationUs: trace.elapsed(started),
  });
  reportGovernanceWork(options, {
    unit: 'project',
    reused,
    checked: total - reused,
  });
  return isFinishGraphCheck(state, total);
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
    !isUsingCustomGraphProviders(options);
  if (isDaemonEligible) {
    const canCache = canUseVerdictCache({
      config,
      force: preflight.isForcedAnalysis || session.force,
      hasCustomMocks: false,
    });
    try {
      const result = await runDerivedGraphCheck(
        config,
        options,
        preflight,
        canCache,
        capture,
      );
      if (result !== undefined) return result;
    } catch (error) {
      if (error instanceof LiminaStructuredError) {
        return isReportGraphPreparationFailure(options, error.issues);
      }
      throw error;
    }
  }
  return isRunLocalGraphCheck(config, options, capture);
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

export function graphExportPaths(output: string, created?: string): string[] {
  if (!created) return [output];
  if (!created.startsWith('\\\\?\\')) return [output, created];
  // Windows mkdir returns a namespaced path. Use the spelling seen by
  // the watcher, but only for the exact ancestor that mkdir created.
  let directory = nativePath.win32.dirname(output);
  while (nativePath.win32.toNamespacedPath(directory) !== created) {
    const parent = nativePath.win32.dirname(directory);
    if (parent === directory) return [output];
    directory = parent;
  }
  return [output, directory];
}

export async function runGraphExportImpl(
  config: ResolvedLiminaConfig,
  options: RunGraphExportOptions = {},
): Promise<DependencyGraphDocument> {
  const daemonSession =
    options.providers === undefined ? currentDaemonSession() : undefined;
  const beginExport = async () => {
    await beginDaemonFinish();
    if (!options.outputPath) return;
    const created = await mkdir(path.dirname(options.outputPath), {
      recursive: true,
    });
    // mkdir returns the first directory it actually created. Never exempt an
    // existing parent or its other children from region change detection.
    if (daemonSession?.completion)
      daemonSession.completion.exportPaths = graphExportPaths(
        options.outputPath,
        created,
      );
  };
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
        await beginExport();
        if (options.outputPath) {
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
        await beginExport();

        if (options.outputPath) {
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
