import type { LiminaFlowReporter, LiminaFlowTreeNode } from '../flow';
import type {
  ExecutionTask,
  TaskId,
  TaskLifecycleEvent,
  TaskReference,
} from './tasks';

export function formatFlowTaskName(task: ExecutionTask): string {
  if (task.issueTask === 'graph:materialize') {
    return 'prepare reference graph';
  }
  return task.kind === 'command'
    ? `command: ${task.label}`
    : task.label.replaceAll(':', ' ');
}

export interface ExecutionFlowProjection {
  readonly flowNodes: Map<TaskId, LiminaFlowTreeNode>;
  projectEvent?(task: ExecutionTask, event: TaskLifecycleEvent): void;
}

export interface CreateExecutionFlowProjectionOptions {
  command: string;
  daemonBacked: boolean;
  flow: LiminaFlowReporter | undefined;
  orderedTasks: readonly ExecutionTask[];
  preplannedFlowNodes?: ReadonlyMap<string, LiminaFlowTreeNode>;
  verbose: boolean;
}

type MemberSettlement =
  | { status: 'pending' | 'running' }
  | { durationMs?: number; executionStarted?: boolean; status: 'failed' }
  | { durationMs?: number; status: 'disabled' | 'passed' }
  | { blockedBy: TaskReference; status: 'blocked' }
  | { reason: string; status: 'skipped' };

interface CompositeGroupController {
  readonly label: string;
  readonly node: LiminaFlowTreeNode;
  project(task: ExecutionTask, event: TaskLifecycleEvent): void;
}

function projectSingleFlowEvent(
  flowNode: LiminaFlowTreeNode | undefined,
  task: ExecutionTask,
  event: TaskLifecycleEvent,
): void {
  if (flowNode === undefined) return;
  switch (event.type) {
    case 'start': {
      flowNode.start();
      return;
    }
    case 'pass': {
      flowNode.pass(undefined, { elapsedTimeMs: event.durationMs });
      return;
    }
    case 'fail': {
      flowNode.fail(undefined, {
        elapsedTimeMs:
          event.executionStarted === false ? null : event.durationMs,
      });
      return;
    }
    case 'disable': {
      const detail =
        task.kind === 'task' && task.label === 'checker:typecheck'
          ? 'disabled: no framework targets'
          : 'disabled';
      flowNode.skip(`${formatFlowTaskName(task)} (${detail})`);
      return;
    }
    case 'block': {
      flowNode.block(
        `${formatFlowTaskName(task)} (blocked by ${event.blockedBy.label})`,
      );
      return;
    }
    case 'skip': {
      flowNode.skip(`${formatFlowTaskName(task)} (${event.reason})`);
    }
  }
}

function toMemberSettlement(event: TaskLifecycleEvent): MemberSettlement {
  switch (event.type) {
    case 'start': {
      return { status: 'running' };
    }
    case 'pass': {
      return { durationMs: event.durationMs, status: 'passed' };
    }
    case 'fail': {
      return {
        durationMs: event.durationMs,
        executionStarted: event.executionStarted,
        status: 'failed',
      };
    }
    case 'disable': {
      return { durationMs: event.durationMs, status: 'disabled' };
    }
    case 'block': {
      return { blockedBy: event.blockedBy, status: 'blocked' };
    }
    default: {
      return { reason: event.reason, status: 'skipped' };
    }
  }
}

function sumExecutedDuration(
  settlements: readonly MemberSettlement[],
): number | null | undefined {
  let total = 0;
  let hasDuration = false;
  let hasUnstartedFailure = false;
  for (const item of settlements) {
    if (item.status === 'failed' && item.executionStarted === false) {
      hasUnstartedFailure = true;
      continue;
    }
    if (
      (item.status !== 'passed' && item.status !== 'failed') ||
      item.durationMs === undefined
    ) {
      continue;
    }
    total += item.durationMs;
    hasDuration = true;
  }
  if (hasDuration) return total;
  return hasUnstartedFailure ? null : undefined;
}

function settleCompositeNode(
  label: string,
  node: LiminaFlowTreeNode,
  settlements: readonly MemberSettlement[],
): void {
  const elapsedTimeMs = sumExecutedDuration(settlements);
  const failed = settlements.find((item) => item.status === 'failed');
  if (failed !== undefined) {
    node.fail(undefined, { elapsedTimeMs });
    return;
  }
  const blocked = settlements.find(
    (item): item is Extract<MemberSettlement, { status: 'blocked' }> =>
      item.status === 'blocked',
  );
  if (blocked !== undefined) {
    node.block(`${label} (blocked by ${blocked.blockedBy.label})`);
    return;
  }
  const passed = settlements.find((item) => item.status === 'passed');
  if (passed !== undefined) {
    node.pass(undefined, { elapsedTimeMs });
    return;
  }
  const skipped = settlements.find(
    (item): item is Extract<MemberSettlement, { status: 'skipped' }> =>
      item.status === 'skipped',
  );
  if (skipped !== undefined) {
    node.skip(`${label} (${skipped.reason})`);
    return;
  }
  node.skip(`${label} (disabled)`);
}

function createCompositeGroupController(options: {
  label: string;
  memberIds: readonly TaskId[];
  node: LiminaFlowTreeNode;
}): CompositeGroupController {
  const states = new Map<TaskId, MemberSettlement>(
    options.memberIds.map((id) => [id, { status: 'pending' }]),
  );
  let isNodeStarted = false;
  let isNodeSettled = false;

  return {
    label: options.label,
    node: options.node,
    project(task, event) {
      states.set(task.id, toMemberSettlement(event));
      if (event.type === 'start') {
        if (!isNodeStarted) {
          isNodeStarted = true;
          options.node.start();
        }
        return;
      }
      if (isNodeSettled) return;
      const all = states.values().toArray();
      if (
        all.some(
          (item) => item.status === 'pending' || item.status === 'running',
        )
      ) {
        return;
      }
      isNodeSettled = true;
      settleCompositeNode(options.label, options.node, all);
    },
  };
}

function takePreplannedNode(options: {
  consumed: Set<string>;
  label: string;
  preplanned?: ReadonlyMap<string, LiminaFlowTreeNode>;
}): LiminaFlowTreeNode | undefined {
  if (options.preplanned === undefined || options.consumed.has(options.label)) {
    return undefined;
  }
  const existing = options.preplanned.get(options.label);
  if (existing !== undefined) options.consumed.add(options.label);
  return existing;
}

export function createExecutionFlowProjection(
  options: CreateExecutionFlowProjectionOptions,
): ExecutionFlowProjection {
  const flowNodes = new Map<TaskId, LiminaFlowTreeNode>();
  const { flow } = options;
  if (flow === undefined) {
    return { flowNodes };
  }

  if (!flow.interactive) {
    for (const task of options.orderedTasks) {
      flowNodes.set(task.id, flow.tree(formatFlowTaskName(task)));
    }
    return {
      flowNodes,
      projectEvent(task, event) {
        projectSingleFlowEvent(flowNodes.get(task.id), task, event);
      },
    };
  }

  const isHidePreparation = options.daemonBacked && !options.verbose;
  const shouldCollapseChildrenOnPass = !options.verbose;
  const consumedPreplanned = new Set<string>();
  const hasPreplannedNodes =
    options.preplannedFlowNodes !== undefined &&
    options.preplannedFlowNodes.size > 0;
  const groupMembersById = new Map<string, TaskId[]>();
  for (const task of options.orderedTasks) {
    if (task.flowGroup === undefined) continue;
    const list = groupMembersById.get(task.flowGroup.id) ?? [];
    list.push(task.id);
    groupMembersById.set(task.flowGroup.id, list);
  }

  const groupsByTaskId = new Map<TaskId, CompositeGroupController>();
  const groupsById = new Map<string, CompositeGroupController>();
  const deferredPrepPrepend: ExecutionTask[] = [];

  for (const task of options.orderedTasks) {
    if (isHidePreparation && task.kind === 'preparation') {
      continue;
    }
    if (hasPreplannedNodes && task.kind === 'preparation') {
      deferredPrepPrepend.push(task);
      continue;
    }
    if (task.flowGroup !== undefined) {
      let controller = groupsById.get(task.flowGroup.id);
      if (controller === undefined) {
        const label = task.flowGroup.label;
        const node =
          takePreplannedNode({
            consumed: consumedPreplanned,
            label,
            preplanned: options.preplannedFlowNodes,
          }) ??
          flow.tree(label, {
            collapseChildrenOnPass: shouldCollapseChildrenOnPass,
          });
        controller = createCompositeGroupController({
          label,
          memberIds: groupMembersById.get(task.flowGroup.id) ?? [task.id],
          node,
        });
        groupsById.set(task.flowGroup.id, controller);
      }
      groupsByTaskId.set(task.id, controller);
      flowNodes.set(task.id, controller.node);
      continue;
    }
    const label = formatFlowTaskName(task);
    const node =
      takePreplannedNode({
        consumed: consumedPreplanned,
        label,
        preplanned: options.preplannedFlowNodes,
      }) ??
      flow.tree(label, {
        collapseChildrenOnPass:
          task.kind !== 'preparation' && shouldCollapseChildrenOnPass,
      });
    flowNodes.set(task.id, node);
  }

  for (const task of deferredPrepPrepend.toReversed()) {
    const node = flow.tree(formatFlowTaskName(task), {
      collapseChildrenOnPass: false,
      position: 'start',
    });
    flowNodes.set(task.id, node);
  }

  return {
    flowNodes,
    projectEvent(task, event) {
      if (task.kind === 'preparation') {
        if (event.type === 'start') {
          flow.setLiveFooter({
            command: options.command,
            detail: formatFlowTaskName(task),
            phase: options.daemonBacked ? 'syncing' : 'preparing',
          });
        }
        if (isHidePreparation) {
          if (event.type === 'fail') {
            const failedNode = flow.tree(formatFlowTaskName(task), {
              collapseChildrenOnPass: false,
              position: 'start',
            });
            failedNode.fail(undefined, {
              elapsedTimeMs:
                event.executionStarted === false ? null : event.durationMs,
            });
            flowNodes.set(task.id, failedNode);
          }
          return;
        }
        projectSingleFlowEvent(flowNodes.get(task.id), task, event);
        return;
      }

      if (event.type === 'start') {
        flow.setLiveFooter({ command: options.command, phase: 'running' });
      }
      const group = groupsByTaskId.get(task.id);
      if (group !== undefined) {
        group.project(task, event);
        return;
      }
      projectSingleFlowEvent(flowNodes.get(task.id), task, event);
    },
  };
}
