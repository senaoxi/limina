import { resolveRootBlocker } from './execution-results';
import { joinRunning, settleOneRunning } from './scheduler-settlement';
import { finishSynthetic, startTask } from './scheduler-tasks';
import type { SchedulerContext } from './scheduler-types';
import { assertActiveGeneration } from './task-execution';
import type { ExecutionTask } from './tasks';

function isDependenciesSettled(
  task: ExecutionTask,
  context: SchedulerContext,
): boolean {
  const after = task.after ?? [];
  const required = task.requiresSuccessOf ?? [];
  for (const id of after) {
    if (!context.outcomes.has(id)) return false;
  }
  for (const id of required) {
    if (!context.outcomes.has(id)) return false;
  }
  const conditional = task.requiresSuccessOfWhen;
  const isBypassedConditional =
    conditional?.waitOnlyWhenMatched === true &&
    !conditional.test(context.options.preflight);
  if (
    conditional !== undefined &&
    !isBypassedConditional &&
    conditional.tasks.some((id) => !context.outcomes.has(id))
  ) {
    return false;
  }
  context.options.checkRunRecorder?.trace?.dependenciesSettled(
    task,
    conditional !== undefined && !isBypassedConditional,
  );
  return true;
}

type RootBlocker = ReturnType<typeof resolveRootBlocker>;
const missingBlocker = new Map<string, RootBlocker>().get('missing');

function getDependencyBlocker(options: {
  context: SchedulerContext;
  dependencyTask: ExecutionTask;
}): RootBlocker {
  const outcome = options.context.outcomes.get(options.dependencyTask.id);
  return outcome === undefined
    ? missingBlocker
    : resolveRootBlocker(options.dependencyTask, outcome);
}

function findBlockedDependency(options: {
  context: SchedulerContext;
  task: ExecutionTask;
}): RootBlocker {
  const required = options.task.requiresSuccessOf ?? [];
  const conditional = options.task.requiresSuccessOfWhen;
  for (const dependencyTask of options.context.orderedTasks) {
    const id = dependencyTask.id;
    if (!required.includes(id) && !conditional?.tasks.includes(id)) continue;
    const blocker = getDependencyBlocker({
      context: options.context,
      dependencyTask,
    });
    if (
      blocker !== undefined &&
      (required.includes(id) ||
        conditional?.test(options.context.options.preflight))
    ) {
      if (
        dependencyTask.issueTask === 'graph:materialize' &&
        options.task.continueOnCycleDiagnosticGraph === true &&
        options.context.options.preflight.getCycleDiagnosticGraph() !==
          undefined
      ) {
        continue;
      }
      return blocker;
    }
  }
  return missingBlocker;
}

function canStartTask(options: {
  context: SchedulerContext;
  task: ExecutionTask;
}): boolean {
  return (
    !(options.context.running.size >= options.context.concurrency) &&
    options.context.locks.canAcquire(options.task.resources)
  );
}

type TaskAction =
  | 'blocked'
  | 'start'
  | 'wait-dependencies'
  | 'wait-generation'
  | 'wait-resources';

interface TaskActionContext {
  blocker?: ReturnType<typeof findBlockedDependency>;
  context: SchedulerContext;
  task: ExecutionTask;
}

interface TaskActionMatcher {
  action: TaskAction;
  matches(options: TaskActionContext): boolean;
}

const taskActionMatchers: readonly TaskActionMatcher[] = [
  {
    action: 'wait-generation',
    matches: ({ context, task }) =>
      task.generation > context.controller.generation,
  },
  {
    action: 'wait-dependencies',
    matches: ({ context, task }) => !isDependenciesSettled(task, context),
  },
  {
    action: 'blocked',
    matches: ({ blocker }) => blocker !== undefined,
  },
  {
    action: 'wait-resources',
    matches: ({ context, task }) => !canStartTask({ context, task }),
  },
];

function getTaskAction(options: TaskActionContext): TaskAction {
  const match = taskActionMatchers.find((entry) => entry.matches(options));
  return match === undefined ? 'start' : match.action;
}

async function isHandleBlocked(options: TaskActionContext): Promise<boolean> {
  await finishSynthetic({
    context: options.context,
    outcome: { blockedBy: options.blocker!, status: 'blocked' },
    task: options.task,
  });
  return true;
}

async function isHandleStart(options: TaskActionContext): Promise<boolean> {
  assertActiveGeneration(options.task, options.context.controller.generation);
  await startTask({ context: options.context, task: options.task });
  return true;
}

async function isHandleWait(): Promise<boolean> {
  return false;
}

const taskActionHandlers: Record<
  TaskAction,
  (options: TaskActionContext) => Promise<boolean>
> = {
  blocked: isHandleBlocked,
  start: isHandleStart,
  'wait-dependencies': isHandleWait,
  'wait-generation': isHandleWait,
  'wait-resources': isHandleWait,
};

async function isProcessTaskCandidate(options: {
  context: SchedulerContext;
  task: ExecutionTask;
}): Promise<boolean> {
  const actionContext: TaskActionContext = options;
  if (isDependenciesSettled(options.task, options.context))
    actionContext.blocker = findBlockedDependency(options);
  return taskActionHandlers[getTaskAction(actionContext)](actionContext);
}

function getPendingTasks(context: SchedulerContext): ExecutionTask[] {
  return context.pending
    .values()
    .toArray()
    .sort((left, right) => left.order - right.order);
}

async function isProcessPendingTasks(
  context: SchedulerContext,
): Promise<boolean> {
  let isProgressed = false;
  for (const task of getPendingTasks(context)) {
    const isTaskProgressed = await isProcessTaskCandidate({ context, task });
    isProgressed = isTaskProgressed || isProgressed;
  }
  return isProgressed;
}

function shouldSettleRunning(options: {
  context: SchedulerContext;
  progressed: boolean;
}): boolean {
  return (
    options.context.running.size > 0 &&
    (!options.progressed ||
      options.context.running.size >= options.context.concurrency)
  );
}

function assertResolvedState(options: {
  context: SchedulerContext;
  progressed: boolean;
}): void {
  const isUnresolved = [
    !options.progressed,
    options.context.running.size === 0,
    options.context.pending.size > 0,
  ].every(Boolean);
  if (isUnresolved) {
    throw new Error('Execution scheduler reached an unresolved plan state.');
  }
}

function openNextGeneration(context: SchedulerContext): void {
  context.controller.startNextGeneration();
  context.options.checkRunRecorder?.trace?.generationStarted(
    context.controller.generation,
  );
  context.pendingGenerationAdvance = false;
}

async function advanceGeneration(context: SchedulerContext): Promise<void> {
  await joinRunning(context);
  if (context.infrastructureError !== undefined) return;
  openNextGeneration(context);
}

async function runSchedulerIteration(context: SchedulerContext): Promise<void> {
  if (context.pendingGenerationAdvance) {
    await advanceGeneration(context);
    return;
  }
  const isProgressed = await isProcessPendingTasks(context);
  if (shouldSettleRunning({ context, progressed: isProgressed })) {
    await settleOneRunning(context);
    return;
  }
  assertResolvedState({ context, progressed: isProgressed });
}

function hasSchedulerWork(context: SchedulerContext): boolean {
  return context.pending.size > 0 || context.running.size > 0;
}

async function runSchedulerLoop(context: SchedulerContext): Promise<void> {
  while (hasSchedulerWork(context)) {
    if (context.infrastructureError !== undefined) return;
    await runSchedulerIteration(context);
  }
}

function setInfrastructureError(
  context: SchedulerContext,
  error: unknown,
): void {
  if (context.infrastructureError === undefined) {
    context.infrastructureError = error;
  }
}

async function finishInfrastructureFailure(
  context: SchedulerContext,
): Promise<void> {
  await joinRunning(context);
  if (context.pendingGenerationAdvance) openNextGeneration(context);
  throw context.infrastructureError;
}

async function finishGenerationAdvance(
  context: SchedulerContext,
): Promise<void> {
  if (!context.pendingGenerationAdvance) return;
  await joinRunning(context);
  openNextGeneration(context);
}

export async function runScheduler(context: SchedulerContext): Promise<void> {
  const trace = context.options.checkRunRecorder?.trace;
  trace?.beginScheduler(context.orderedTasks, context.controller.generation);
  try {
    await runSchedulerLoop(context);
  } catch (error) {
    setInfrastructureError(context, error);
  }
  try {
    if (context.infrastructureError !== undefined) {
      await finishInfrastructureFailure(context);
    }
    await finishGenerationAdvance(context);
  } finally {
    trace?.endScheduler();
  }
}
