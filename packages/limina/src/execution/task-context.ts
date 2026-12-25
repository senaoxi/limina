import { AsyncLocalStorage } from 'node:async_hooks';
import type { TaskId } from './tasks';

const activeTaskStorage = new AsyncLocalStorage<TaskId>();

export function withExecutionTaskContext<T>(taskId: TaskId, run: () => T): T {
  return activeTaskStorage.run(taskId, run);
}

export function currentExecutionTaskId(): TaskId | undefined {
  return activeTaskStorage.getStore();
}
