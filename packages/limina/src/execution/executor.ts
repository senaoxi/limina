import { requestSignal } from '#utils/request-signal';
import { shadowComparison, workflowMode } from '#utils/workflow-mode';
import { isDeepStrictEqual } from 'node:util';
import {
  currentProfile,
  observeAsyncWork,
} from '../application/analysis/observability';
import { collectFrameworkInferenceIssues } from '../check-reporting/framework-inference';
import {
  abortCheckAttempt,
  publishCheckAttempt,
} from '../check-reporting/snapshot/check-attempt-io';
import {
  beginDaemonFinish,
  currentDaemonSession,
} from '../preflight/daemon-bridge';
import { createPreflightGenerationController } from '../preflight/generation';
import { resolveTaskConcurrency } from './config';
import {
  collectExecutionIssues,
  createCompletedRunOutcome,
  createExecutionResult,
  selectSourceOutcome,
} from './execution-results';
import { writeSnapshotsPreservingFailure } from './execution-snapshots';
import type {
  RunExecutionPlanOptions,
  RunExecutionResult,
  RunExecutionTasksOptions,
} from './executor-types';
import { createExecutionFlowProjection } from './flow-projection';
import { validateExecutionPlan } from './plan-validation';
import { projectPublication } from './publication';
import { ResourceLockSet } from './resources';
import { runScheduler } from './scheduler-loop';
import type { SchedulerContext } from './scheduler-types';
import { ExecutionStateStore } from './state-store';
import type { CompletedRunOutcome, ExecutionPlan } from './tasks';

export {
  createCompletedRunOutcome,
  resolveRootBlocker,
} from './execution-results';
export type * from './executor-types';
export { validateExecutionPlan } from './plan-validation';

export function runExecutionPlan(
  plan: ExecutionPlan,
  options: RunExecutionPlanOptions,
): Promise<RunExecutionResult> {
  const controller = createPreflightGenerationController(options.preflight);
  return runExecutionPlanWithController(plan, options, controller);
}

export function runExecutionTasks(
  options: RunExecutionTasksOptions,
): ReturnType<typeof runExecutionPlan> {
  return runExecutionPlan(
    { tasks: options.tasks, userTaskCount: options.tasks.length },
    options,
  );
}

function resolveConcurrency(options: {
  execution: RunExecutionPlanOptions;
  taskCount: number;
}): number {
  return Math.max(
    1,
    resolveTaskConcurrency({
      config: options.execution.preflight.config,
      itemCount: options.taskCount,
    }),
  );
}

function createSchedulerContext(
  plan: ExecutionPlan,
  execution: RunExecutionPlanOptions,
  controller: SchedulerContext['controller'],
): SchedulerContext {
  const orderedTasks = [...plan.tasks].sort(
    (left, right) => left.order - right.order,
  );
  const flowProjection = createExecutionFlowProjection({
    command: execution.command,
    daemonBacked: execution.daemonBacked === true,
    flow: execution.flow,
    orderedTasks,
    preplannedFlowNodes: execution.preplannedFlowNodes,
    verbose: execution.verbose === true,
  });
  return {
    concurrency: resolveConcurrency({
      execution,
      taskCount: orderedTasks.length,
    }),
    controller,
    flowNodes: flowProjection.flowNodes,
    flowProjection,
    infrastructureError: undefined,
    locks: new ResourceLockSet(),
    options: execution,
    orderedTasks,
    outcomes: new Map(),
    pending: new Map(orderedTasks.map((task) => [task.id, task])),
    pendingGenerationAdvance: false,
    running: new Map(),
    state: new ExecutionStateStore(orderedTasks),
  };
}

function ignoreError(error: unknown): void {
  String(error);
}

function finishCheckRecording(
  recorder: RunExecutionPlanOptions['checkRunRecorder'],
  outcome: CompletedRunOutcome,
): void {
  recorder?.finish(outcome);
}

async function publishAnalysisCacheObserved(
  options: RunExecutionPlanOptions,
): Promise<void> {
  if (!options.preflight.isAnalysisCacheEnabled) {
    await options.preflight.publishAnalysisCache();
    return;
  }
  const isHideCacheNode =
    options.flow?.interactive === true &&
    options.daemonBacked === true &&
    options.verbose !== true;
  if (options.flow?.interactive === true) {
    options.flow.setLiveFooter({
      command: options.command,
      detail: 'analysis cache',
      phase: 'finalizing',
    });
  }
  const cacheNode = isHideCacheNode
    ? undefined
    : options.flow?.tree('publish analysis cache');
  cacheNode?.start();
  const startedAt = performance.now();
  try {
    await options.preflight.publishAnalysisCache();
  } catch (error) {
    const elapsedTimeMs = Math.max(0, performance.now() - startedAt);
    const failureNode =
      cacheNode ?? options.flow?.tree('publish analysis cache');
    failureNode?.fail(undefined, { elapsedTimeMs });
    throw error;
  }
  const durationMs = Math.max(0, performance.now() - startedAt);
  if (options.preflight.lastAnalysisCacheStorageFailed) {
    cacheNode?.skip('storage write failed');
  } else {
    cacheNode?.pass(undefined, { elapsedTimeMs: durationMs });
    options.checkRunRecorder?.recordCachePublish(durationMs);
  }
}

async function runExecutionPlanWithController(
  plan: ExecutionPlan,
  options: RunExecutionPlanOptions,
  controller: SchedulerContext['controller'],
): Promise<RunExecutionResult> {
  validateExecutionPlan(plan);
  const attempt = await observeAsyncWork(
    currentProfile(),
    'check.publish-attempt',
    () =>
      publishCheckAttempt({
        command: options.command,
        namespace: options.preflight.artifactNamespace,
      }),
  );
  const completion = currentDaemonSession()?.completion;
  if (completion) completion.state = 'attempt-started';
  const execution = await (async () => {
    try {
      const context = createSchedulerContext(plan, options, controller);
      await runScheduler(context);
      requestSignal()?.throwIfAborted();
      await publishAnalysisCacheObserved(options);
      requestSignal()?.throwIfAborted();
      const publicationInputs = {
        diagnostics: collectFrameworkInferenceIssues(options.preflight),
        orderedTasks: context.orderedTasks,
        outcomes: context.outcomes,
        rootDir: options.rootDir,
      };
      const { completedOutcome, issues, source } =
        workflowMode() === 'active'
          ? projectPublication(publicationInputs)
          : {
              completedOutcome: createCompletedRunOutcome(
                context.orderedTasks,
                context.outcomes,
              ),
              issues: collectExecutionIssues(publicationInputs),
              source: selectSourceOutcome(publicationInputs),
            };
      await beginDaemonFinish();
      const daemonTelemetry =
        currentDaemonSession()?.telemetryCollector?.snapshot();
      if (daemonTelemetry !== undefined) {
        options.checkRunRecorder?.recordDaemonTelemetry(daemonTelemetry);
      }
      context.state.finish(completedOutcome);
      finishCheckRecording(options.checkRunRecorder, completedOutcome);
      if (workflowMode() === 'shadow') {
        shadowComparison(
          'check-publication',
          isDeepStrictEqual(projectPublication(publicationInputs), {
            completedOutcome,
            issues,
            source,
          }),
        );
      }
      return { completedOutcome, context, issues, source };
    } catch (error) {
      try {
        await abortCheckAttempt({
          attempt,
          error,
          namespace: options.preflight.artifactNamespace,
        });
      } catch (cleanupError) {
        ignoreError(cleanupError);
      }
      throw error;
    }
  })();
  await observeAsyncWork(currentProfile(), 'check.write-snapshots', () =>
    writeSnapshotsPreservingFailure({
      attempt,
      completedState: execution.completedOutcome.state,
      execution: options,
      finalRepositoryGeneration: execution.context.controller.generation,
      issues: execution.issues,
      sourceOutcome: execution.source.sourceOutcome,
      sourceTask: execution.source.sourceTask,
      tasks: execution.context.orderedTasks,
    }),
  );
  return createExecutionResult({
    issues: execution.issues,
    orderedTasks: execution.context.orderedTasks,
    outcome: execution.completedOutcome,
    outcomes: execution.context.outcomes,
  });
}
