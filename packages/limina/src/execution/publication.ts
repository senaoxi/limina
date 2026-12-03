import {
  createSourceCheckIssue,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import { type CollectedTaskIssues, sortCollectedIssues } from './issues';
import type {
  CompletedRunOutcome,
  ExecutionTask,
  ExecutionTaskOutcome,
  StartedTaskResult,
  TaskId,
  TaskReference,
} from './tasks';

interface Publication {
  readonly completedOutcome: CompletedRunOutcome;
  readonly issues: LiminaCheckIssue[];
  readonly source: {
    readonly sourceTask: ExecutionTask | undefined;
    readonly sourceOutcome: StartedTaskResult | undefined;
  };
}

export function projectPublication(input: {
  orderedTasks: readonly ExecutionTask[];
  outcomes: ReadonlyMap<TaskId, ExecutionTaskOutcome>;
  diagnostics: readonly LiminaCheckIssue[];
  rootDir: string;
}): Publication {
  const collected: CollectedTaskIssues[] = [];
  let sourceTask: ExecutionTask | undefined;
  let sourceOutcome: StartedTaskResult | undefined;
  let skippedBy: TaskReference | undefined;
  let blockedBy: TaskReference | undefined;
  let hasFailure = false;
  for (const task of input.orderedTasks) {
    const outcome = input.outcomes.get(task.id);
    if (outcome === undefined)
      throw new Error(`Missing terminal outcome for ${task.id}.`);
    if (task.issueTask === 'source:check') {
      sourceTask = task;
      sourceOutcome = 'issues' in outcome ? outcome : undefined;
    }
    if (outcome.status === 'skipped') skippedBy ??= outcome.causedBy;
    else if (outcome.status === 'blocked') blockedBy ??= outcome.blockedBy;
    else {
      hasFailure ||= outcome.status === 'failed';
      const issues = [...outcome.issues];
      const sourceIssues = outcome.sourceSnapshot?.issues ?? [];
      for (const issue of sourceIssues)
        issues.push(createSourceCheckIssue({ issue, rootDir: input.rootDir }));
      collected.push({ taskId: task.id, taskOrder: task.order, issues });
    }
  }
  collected.push({
    taskId: 'graph:prepare',
    taskOrder: Number.MAX_SAFE_INTEGER,
    issues: input.diagnostics,
  });
  const blocker = skippedBy ?? blockedBy;
  return {
    completedOutcome:
      blocker === undefined
        ? { state: hasFailure ? 'failed' : 'passed' }
        : { blocker, state: 'blocked' },
    issues: sortCollectedIssues(collected),
    source: { sourceTask, sourceOutcome },
  };
}
