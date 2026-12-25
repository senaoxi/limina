import type { AnalysisObserver } from '../application/analysis/observability';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import type { ExecutionFlowProjection } from './flow-projection';
import type { CheckRunRecorder } from './run-recorder';
import type { ExecutionTask, TaskLifecycleEvent } from './tasks';

export { formatFlowTaskName } from './flow-projection';

export function nowIso(): string {
  return new Date(performance.timeOrigin + performance.now()).toISOString();
}

function collectProjectionFailures(
  settled: readonly PromiseSettledResult<void>[],
): unknown[] {
  return settled.flatMap((result) => {
    return result.status === 'fulfilled' ? [] : [result.reason];
  });
}

function attachSecondaryProjectionErrors(options: {
  failures: readonly unknown[];
  primary: Error;
}): void {
  if (options.failures.length <= 1) return;
  Object.defineProperty(options.primary, 'secondaryProjectionErrors', {
    configurable: true,
    value: options.failures.slice(1),
  });
}

function throwProjectionFailures(failures: readonly unknown[]): void {
  if (failures.length === 0) return;
  const primary = failures[0];
  if (primary instanceof Error) {
    attachSecondaryProjectionErrors({ failures, primary });
  }
  throw primary;
}

export async function projectRecorderAndFlow(options: {
  event: TaskLifecycleEvent;
  flowProjection: ExecutionFlowProjection;
  recorder: CheckRunRecorder | undefined;
  task: ExecutionTask;
}): Promise<void> {
  const settled = await Promise.allSettled([
    Promise.resolve(options.recorder?.project(options.task, options.event)),
    Promise.resolve(
      options.flowProjection.projectEvent?.(options.task, options.event),
    ),
  ]);
  throwProjectionFailures(collectProjectionFailures(settled));
}

export function ignoreError(error: unknown): void {
  String(error);
}
export function firstIssueDetail(
  issues: readonly LiminaCheckIssue[] | undefined,
): string | undefined {
  const issue = issues?.[0];
  return issue?.detailLines?.join('\n') || issue?.reason || issue?.code;
}

export async function runObservedTask<T>(options: {
  observer: AnalysisObserver;
  operation: 'execution.standalone-action' | 'execution.task-runner';
  taskId: string;
  execute: () => Promise<T>;
  isPassed: (value: T) => boolean;
  failureDetail?: (value: T) => unknown;
}): Promise<T> {
  const { observer, execute } = options;
  let work: string;
  try {
    work = observer.start(options.operation, ['task', options.taskId]);
  } catch {
    return execute();
  }
  let hasEnteredRunner = false;
  let outcome: 'performed' | 'failed' | 'cancelled' = 'failed';
  let observedResult: T | undefined;
  let runnerError: unknown;
  try {
    const result = await observer.inWork(work, () => {
      hasEnteredRunner = true;
      return execute();
    });
    outcome = options.isPassed(result) ? 'performed' : 'failed';
    observedResult = result;
    return result;
  } catch (error) {
    if (hasEnteredRunner) {
      runnerError = error;
      throw error;
    }
    outcome = 'cancelled';
    return execute();
  } finally {
    try {
      if (outcome === 'failed') {
        const detail =
          runnerError ??
          (observedResult === undefined
            ? undefined
            : options.failureDetail?.(observedResult));
        observer.fail(work, detail);
      } else {
        observer.finish(
          work,
          outcome,
          outcome === 'cancelled' ? 'profile-scope-unavailable' : undefined,
        );
      }
    } catch {
      // Profiling does not own the task outcome.
    }
  }
}
