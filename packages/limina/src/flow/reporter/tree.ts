import {
  type FlowTreeNodeStatus,
  formatMessageWithElapsed,
  toTreeFlowStatus,
} from '../render-model';
import {
  appendFlowTreeChild,
  createFlowTreeNode,
  type FlowTreeNodeInternal,
  getElapsedOutsideChildNodes,
  skipPlannedTreeDescendants,
} from '../tree-state';
import { emitFlow, formatReporterFailure, renderTreeChange } from './rendering';
import type {
  FlowReporterState,
  FlowTreeFinishInput,
  LiminaFlowFailureOptions,
  LiminaFlowMessageOptions,
  LiminaFlowTreeNode,
} from './types';

function addChild(options: {
  message: string;
  node: FlowTreeNodeInternal;
  state: FlowReporterState;
  treeOptions: LiminaFlowMessageOptions;
}): FlowTreeNodeInternal {
  const child = appendFlowTreeChild(
    options.node,
    options.message,
    options.treeOptions.depth ?? options.node.depth + 1,
  );
  renderTreeChange(options.state);
  return child;
}

function addChildren(options: {
  messages: readonly string[];
  node: FlowTreeNodeInternal;
  state: FlowReporterState;
  treeOptions: LiminaFlowMessageOptions;
}): FlowTreeNodeInternal[] {
  const children = options.messages.map((message) =>
    appendFlowTreeChild(
      options.node,
      message,
      options.treeOptions.depth ?? options.node.depth + 1,
    ),
  );
  if (children.length > 0) renderTreeChange(options.state);
  return children;
}

function applyStartedMessage(options: {
  message: string | undefined;
  node: FlowTreeNodeInternal;
}): void {
  if (options.message === undefined) return;
  options.node.message = options.message;
}

function applyTreeDepth(options: {
  depth: number | undefined;
  node: FlowTreeNodeInternal;
}): void {
  if (options.depth === undefined) return;
  options.node.depth = options.depth;
}

function updateStartedNode(options: {
  message: string | undefined;
  node: FlowTreeNodeInternal;
  treeOptions: LiminaFlowMessageOptions | undefined;
}): void {
  applyStartedMessage(options);
  applyTreeDepth({ depth: options.treeOptions?.depth, node: options.node });
  options.node.status = 'running';
  options.node.startedAt = performance.now();
  options.node.completedAt = undefined;
  options.node.isCacheHit = undefined;
  options.node.elapsedTimeMs = undefined;
}

function startTreeNode(options: {
  message: string | undefined;
  node: FlowTreeNodeInternal;
  state: FlowReporterState;
  treeOptions: LiminaFlowMessageOptions | undefined;
}): void {
  updateStartedNode(options);
  if (options.state.interactive) {
    renderTreeChange(options.state);
    return;
  }
  emitFlow(options.state, {
    options: {
      ...options.treeOptions,
      depth: options.node.depth,
    },
    rawMessage: options.node.message,
    status: 'start',
  });
}

function getRequestedTreeMessage(input: FlowTreeFinishInput): string {
  return input.message === undefined ? input.node.message : input.message;
}

function getFinishedTreeMessage(
  state: FlowReporterState,
  input: FlowTreeFinishInput,
): string {
  const message = getRequestedTreeMessage(input);
  if (input.status !== 'failed') return message;
  return formatReporterFailure({
    message,
    options: input.options as LiminaFlowFailureOptions | undefined,
    state,
  });
}

function getFinishedElapsedTime(
  input: FlowTreeFinishInput,
  completedAt: number,
): number | undefined {
  if (input.status === 'skipped' || input.status === 'blocked') {
    return undefined;
  }
  const explicit = input.options?.elapsedTimeMs;
  if (explicit !== undefined) return explicit ?? undefined;
  return input.node.startedAt === undefined
    ? undefined
    : completedAt - input.node.startedAt;
}

function updateFinishedNode(
  state: FlowReporterState,
  input: FlowTreeFinishInput,
): void {
  const completedAt = performance.now();
  skipPlannedTreeDescendants(input.node);
  input.node.message = getFinishedTreeMessage(state, input);
  applyTreeDepth({ depth: input.options?.depth, node: input.node });
  input.node.status = input.status;
  input.node.completedAt = completedAt;
  input.node.isCacheHit =
    input.status === 'passed' && input.options?.isCacheHit;
  input.node.elapsedTimeMs = getFinishedElapsedTime(input, completedAt);
}

function finishTreeNode(
  state: FlowReporterState,
  input: FlowTreeFinishInput,
): void {
  updateFinishedNode(state, input);
  if (state.interactive) {
    renderTreeChange(state);
    return;
  }
  emitFlow(state, {
    options: { depth: input.node.depth },
    rawMessage: formatMessageWithElapsed(
      input.node.message,
      input.node.elapsedTimeMs,
      input.node.children.length > 0 ? 'total' : undefined,
      input.node.isCacheHit,
    ),
    status: toTreeFlowStatus(input.status),
  });
}

function createTreeNodeHandle(
  state: FlowReporterState,
  node: FlowTreeNodeInternal,
): LiminaFlowTreeNode {
  const finish = (
    status: Exclude<FlowTreeNodeStatus, 'planned' | 'running'>,
    message: string | undefined,
    options: LiminaFlowFailureOptions | LiminaFlowMessageOptions | undefined,
  ): void => finishTreeNode(state, { message, node, options, status });
  return {
    block: (message, options) => finish('blocked', message, options),
    child: (message, options = {}) =>
      createTreeNodeHandle(
        state,
        addChild({ message, node, state, treeOptions: options }),
      ),
    children: (messages, options = {}) =>
      addChildren({ messages, node, state, treeOptions: options }).map(
        (child) => createTreeNodeHandle(state, child),
      ),
    fail: (message, options) => finish('failed', message, options),
    getElapsedOutsideChildren: (runner) =>
      getElapsedOutsideChildNodes(node, runner),
    interactive: state.interactive,
    pass: (message, options) => finish('passed', message, options),
    resetChildren: () => {
      if (!state.interactive || node.children.length === 0) return;
      node.children.length = 0;
      renderTreeChange(state);
    },
    skip: (message, options) => finish('skipped', message, options),
    start: (message, options) =>
      startTreeNode({ message, node, state, treeOptions: options }),
  };
}

function ensureInteractiveTree(state: FlowReporterState): void {
  if (!state.interactive || state.hasInteractiveTree) return;
  state.interactiveHistory.push({ kind: 'tree' });
  state.hasInteractiveTree = true;
}

export function createReporterTree(options: {
  message: string;
  state: FlowReporterState;
  treeOptions: LiminaFlowMessageOptions;
}): LiminaFlowTreeNode {
  const depth = options.treeOptions.depth ?? 0;
  const shouldCollapseChildrenOnPass =
    options.treeOptions.collapseChildrenOnPass ??
    (depth === 0 && options.state.statusOnly);
  const node = createFlowTreeNode(
    options.message,
    depth,
    shouldCollapseChildrenOnPass,
  );
  if (options.treeOptions.position === 'start') {
    options.state.treeRoots.unshift(node);
  } else {
    options.state.treeRoots.push(node);
  }
  ensureInteractiveTree(options.state);
  renderTreeChange(options.state);
  return createTreeNodeHandle(options.state, node);
}
