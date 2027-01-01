import type { ExecutionPhaseItemSnapshot } from '../check-reporting/snapshot';
import type {
  LiminaFlowFailureOptions,
  LiminaFlowMessageOptions,
  LiminaFlowTreeNode,
} from '../flow';

export interface TaskProgressItem {
  fail: (message?: string, options?: LiminaFlowFailureOptions) => void;
  pass: (message?: string, options?: LiminaFlowMessageOptions) => void;
  readonly progress?: TaskProgressReporter;
  skip: (message?: string, options?: LiminaFlowMessageOptions) => void;
  start: (message?: string, options?: LiminaFlowMessageOptions) => void;
}

export interface TaskProgressReporter {
  readonly interactive?: boolean;
  planItem: (
    name: string,
    options?: LiminaFlowMessageOptions,
  ) => TaskProgressItem;
  planItems: (
    names: readonly string[],
    options?: LiminaFlowMessageOptions,
  ) => TaskProgressItem[];
  reset?: () => void;
  startItem: (
    name: string,
    options?: LiminaFlowMessageOptions,
  ) => TaskProgressItem;
}

export interface CheckItemTiming {
  // True only when every participating subject reused its verdict.
  isCacheHit?: boolean;
  durationMs?: number;
}

export interface LivePhaseTracker {
  failActive(): void;
  finish(name: string, isPassed: boolean, timing?: CheckItemTiming): void;
  reset(): void;
  skip(name: string, message?: string): void;
  start(name: string): void;
}

export function createInteractiveLivePhaseTracker(
  progress: TaskProgressReporter | undefined,
  plannedNames: readonly string[],
): LivePhaseTracker | undefined {
  if (progress?.interactive !== true) return undefined;
  const items = new Map<string, TaskProgressItem>();
  const planned = progress.planItems(plannedNames);
  for (const [index, name] of plannedNames.entries()) {
    const item = planned[index];
    if (item !== undefined) items.set(name, item);
  }
  const active = new Map<string, number>();

  return {
    failActive() {
      const now = performance.now();
      for (const [name, startedAt] of active) {
        items.get(name)?.fail(undefined, { elapsedTimeMs: now - startedAt });
      }
      active.clear();
    },
    finish(name, isPassed, { durationMs, isCacheHit } = {}) {
      const startedAt = active.get(name);
      active.delete(name);
      const elapsedTimeMs =
        durationMs ??
        (startedAt === undefined ? undefined : performance.now() - startedAt);
      const item = items.get(name);
      if (item === undefined) return;
      if (isPassed) {
        item.pass(undefined, { elapsedTimeMs, isCacheHit });
      } else {
        item.fail(undefined, { elapsedTimeMs });
      }
    },
    reset() {
      active.clear();
      progress.reset?.();
    },
    skip(name, message) {
      active.delete(name);
      items.get(name)?.skip(message);
    },
    start(name) {
      let item = items.get(name);
      if (item === undefined) {
        item = progress.planItem(name);
        items.set(name, item);
      }
      active.set(name, performance.now());
      item.start();
    },
  };
}

export function startTaskProgressTiming(
  item: TaskProgressItem | undefined,
  startedAt?: number,
): ((status: 'pass' | 'fail') => void) | undefined {
  if (item === undefined) return undefined;

  try {
    item.start();
  } catch {
    // Keep the handle for settlement if the renderer failed during start.
  }
  const beganAt = startedAt ?? performance.now();
  return (status) => {
    const elapsedTimeMs = performance.now() - beganAt;
    try {
      item[status](undefined, { elapsedTimeMs });
    } catch {
      // Progress output does not own the operation outcome.
    }
  };
}

export async function measureTaskProgress<T>(
  progress: TaskProgressReporter | undefined,
  name: string,
  operation: () => T | Promise<T>,
  isPassed?: (result: T) => boolean,
  onPhase?: (phase: ExecutionPhaseItemSnapshot) => void,
): Promise<T> {
  let item: TaskProgressItem | undefined;
  try {
    item = progress?.planItem(name);
  } catch {
    // Run the operation even if the renderer could not plan its row.
  }
  const startedAt = performance.now();
  const finish = startTaskProgressTiming(item, startedAt);
  try {
    const pending = operation();
    const result = pending instanceof Promise ? await pending : pending;
    const status = isPassed?.(result) === false ? 'fail' : 'pass';
    finish?.(status);
    onPhase?.({
      durationMs: Math.max(0, performance.now() - startedAt),
      itemKind: 'phase',
      name,
      status: status === 'pass' ? 'passed' : 'failed',
    });
    return result;
  } catch (error) {
    finish?.('fail');
    onPhase?.({
      durationMs: Math.max(0, performance.now() - startedAt),
      itemKind: 'phase',
      name,
      status: 'failed',
    });
    throw error;
  }
}

function toProgressItem(node: LiminaFlowTreeNode): TaskProgressItem {
  return {
    fail: (message, options) => {
      node.fail(message, options);
    },
    pass: (message, options) => {
      node.pass(message, options);
    },
    progress: createTaskProgressReporter(node),
    skip: (message, options) => {
      node.skip(message, options);
    },
    start: (message, options) => {
      node.start(message, options);
    },
  };
}

export function createTaskProgressReporter(
  parent: LiminaFlowTreeNode | undefined,
): TaskProgressReporter | undefined {
  if (!parent) {
    return undefined;
  }

  return {
    interactive: parent.interactive,
    planItem: (name, options) => toProgressItem(parent.child(name, options)),
    planItems: (names, options) =>
      parent.children(names, options).map(toProgressItem),
    reset: () => {
      parent.resetChildren?.();
    },
    startItem: (name, options) => {
      const item = toProgressItem(parent.child(name, options));

      item.start(undefined, options);

      return item;
    },
  };
}

type GovernanceWork =
  | { unit: 'project' | 'import file'; reused: number; checked: number }
  | { unit: 'coverage'; reused: boolean }
  | { unit: 'facts'; collected: number; adopted: number };

function countSubjects(amount: number, unit: string): string {
  return `${amount.toLocaleString('en-US')} ${unit}${amount === 1 ? '' : 's'}`;
}

function describeGovernanceWork(work: GovernanceWork): string {
  if (work.unit === 'coverage')
    return work.reused ? 'Coverage reused' : 'Coverage checked';
  if (work.unit === 'facts') {
    const collected = `Collected facts for ${countSubjects(work.collected, 'project')}`;
    return work.adopted === 0
      ? collected
      : `${collected} · adopted background facts for ${countSubjects(work.adopted, 'project')}`;
  }
  return `${countSubjects(work.reused, work.unit)} reused · ${countSubjects(work.checked, work.unit)} checked`;
}

// These rows describe completed work. They are neither checks nor timed phases.
export function reportGovernanceWork(
  options: { progress?: TaskProgressReporter; report?: { verbose?: boolean } },
  work: GovernanceWork,
): void {
  if (options.report?.verbose !== true || !options.progress) return;
  try {
    options.progress.planItem(describeGovernanceWork(work)).pass();
  } catch {
    // Rendering a detail must not change the outcome of the check.
  }
}
