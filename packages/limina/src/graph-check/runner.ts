import type { ResolvedLiminaConfig } from '#config/runner';
import type { GeneratedTsconfigGraphResult } from '#core/build-graph/runner';
import { workflowMode } from '#utils/workflow-mode';
import { writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'pathe';
import { LIMINA_CHECK_ISSUE_CODES } from '../check-reporting/codes';
import { LiminaStructuredError } from '../check-reporting/errors';
import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import {
  collectDependencyGraph,
  type DependencyGraphDocument,
  stringifyDependencyGraph,
} from '../dependency-graph/runner';
import { measureGraphMaterialization } from '../execution/graph-materialization-progress';
import { measureTaskProgress } from '../execution/progress';
import { withPreflight } from '../preflight/resolve';
import {
  type CaptureTaskReadView,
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

async function isRunGraphCheck(
  config: ResolvedLiminaConfig,
  options: RunGraphCheckImplOptions,
  capture?: CaptureTaskReadView,
): Promise<boolean> {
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
    )
      return isReportGraphPreparationFailure(options, error.issues);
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
  state.readView?.compare();
  return isFinishGraphCheck(state);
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
