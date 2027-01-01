import {
  formatInteractiveLine,
  formatLiveFooterLine,
  formatMessageWithElapsed,
  toTreeFlowStatus,
} from './format';
import type {
  FlowRenderFlowLine,
  FlowRenderHistoryEntry,
  FlowRenderSnapshot,
  FlowRenderTreeNode,
  FlowWritableChunk,
} from './types';

export interface RenderedSnapshotLine {
  isRoot?: boolean;
  line: string;
  rootIndex?: number;
}

export interface RenderedSnapshotParts {
  bodyEntries: RenderedSnapshotLine[];
  footerLine?: string;
  overflowRootIndices?: number[];
  totalBodyEntryCount?: number;
}

const terminalTreeStatuses = new Set([
  'blocked',
  'failed',
  'passed',
  'skipped',
]);

function isTreeNodeTerminal(node: FlowRenderTreeNode): boolean {
  return terminalTreeStatuses.has(node.status);
}

function areTreeNodeDescendantsTerminal(node: FlowRenderTreeNode): boolean {
  return node.children.every(isTerminalTreeBranch);
}

function isTerminalTreeBranch(node: FlowRenderTreeNode): boolean {
  return isTreeNodeTerminal(node) && areTreeNodeDescendantsTerminal(node);
}

function getTreeNodeElapsedTime(node: FlowRenderTreeNode): number | undefined {
  return isTerminalTreeBranch(node) ? node.elapsedTimeMs : undefined;
}

function shouldRenderTreeChildren(node: FlowRenderTreeNode): boolean {
  return (
    node.collapseChildrenOnPass !== true ||
    node.status === 'running' ||
    node.status === 'failed'
  );
}

function renderTreeNodeLine(
  node: FlowRenderTreeNode,
  spinnerFrameIndex: number,
): string {
  return formatInteractiveLine(
    toTreeFlowStatus(node.status),
    formatMessageWithElapsed(
      node.message,
      getTreeNodeElapsedTime(node),
      node.children.length > 0 ? 'total' : undefined,
      node.isCacheHit,
    ),
    node.depth,
    spinnerFrameIndex,
  );
}

function renderTreeNodeEntries(options: {
  compact: boolean;
  isRoot: boolean;
  node: FlowRenderTreeNode;
  rootIndex: number;
  spinnerFrameIndex: number;
}): RenderedSnapshotLine[] {
  const self: RenderedSnapshotLine = {
    ...(options.isRoot && { isRoot: true }),
    line: renderTreeNodeLine(options.node, options.spinnerFrameIndex),
    rootIndex: options.rootIndex,
  };
  if (!shouldRenderTreeChildren(options.node)) {
    return [self];
  }
  if (options.compact) {
    return [
      self,
      ...options.node.children.map((child) => ({
        line: renderTreeNodeLine(child, options.spinnerFrameIndex),
        rootIndex: options.rootIndex,
      })),
    ];
  }
  return [
    self,
    ...options.node.children.flatMap((child) =>
      renderTreeNodeEntries({
        compact: false,
        isRoot: false,
        node: child,
        rootIndex: options.rootIndex,
        spinnerFrameIndex: options.spinnerFrameIndex,
      }),
    ),
  ];
}

function renderFlowLine(
  entry: FlowRenderFlowLine,
  spinnerFrameIndex: number,
): string {
  return formatInteractiveLine(
    entry.status,
    formatMessageWithElapsed(entry.message, entry.elapsedTimeMs),
    entry.depth,
    spinnerFrameIndex,
  );
}

function getMaxCompactFlowLineDepth(
  entries: readonly FlowRenderHistoryEntry[],
): number {
  const depths = entries
    .filter((entry): entry is FlowRenderFlowLine => entry.kind === 'flow-line')
    .map((entry) => entry.depth);

  return depths.length === 0 ? Infinity : Math.min(...depths) + 1;
}

function renderHistoryEntry(options: {
  compact: boolean;
  entry: FlowRenderHistoryEntry;
  maxDepth: number;
  snapshot: FlowRenderSnapshot;
  spinnerFrameIndex: number;
}): RenderedSnapshotLine[] {
  if (options.entry.kind === 'line') {
    return [{ line: options.entry.line }];
  }

  if (options.entry.kind === 'flow-line') {
    return options.compact && options.entry.depth > options.maxDepth
      ? []
      : [{ line: renderFlowLine(options.entry, options.spinnerFrameIndex) }];
  }

  return options.snapshot.treeRoots.flatMap((root, rootIndex) =>
    renderTreeNodeEntries({
      compact: options.compact,
      isRoot: true,
      node: root,
      rootIndex,
      spinnerFrameIndex: options.spinnerFrameIndex,
    }),
  );
}

function findDeepestRunningChild(
  node: FlowRenderTreeNode,
): FlowRenderTreeNode | undefined {
  for (const child of node.children) {
    if (child.status === 'running') {
      return findDeepestRunningChild(child) ?? child;
    }
  }
  return undefined;
}

function countTreeBranchLinesUpTo(
  node: FlowRenderTreeNode,
  currentCount: number,
  limit: number,
): number {
  let count = currentCount + 1;
  if (count > limit || !shouldRenderTreeChildren(node)) return count;
  for (const child of node.children) {
    count = countTreeBranchLinesUpTo(child, count, limit);
    if (count > limit) return count;
  }
  return count;
}

export function isFullSnapshotExceedingLogicalLines(
  snapshot: FlowRenderSnapshot,
  limit: number,
): boolean {
  let count =
    snapshot.outroMessage !== undefined || snapshot.liveFooter !== undefined
      ? 1
      : 0;
  if (count > limit) return true;
  for (const entry of snapshot.entries) {
    if (entry.kind === 'tree') {
      for (const root of snapshot.treeRoots) {
        count = countTreeBranchLinesUpTo(root, count, limit);
        if (count > limit) return true;
      }
    } else {
      count += 1;
      if (count > limit) return true;
    }
  }
  return false;
}

function deriveRunningFooterDetail(
  treeRoots: readonly FlowRenderTreeNode[],
): string | undefined {
  if (treeRoots.length === 0) return undefined;
  let settledCount = 0;
  let runningCount = 0;
  let primary: FlowRenderTreeNode | undefined;
  for (const root of treeRoots) {
    if (root.status === 'running') {
      if (primary === undefined) primary = root;
      runningCount += 1;
    } else if (root.status !== 'planned') {
      settledCount += 1;
    }
  }
  if (primary === undefined) {
    return `${settledCount}/${treeRoots.length}`;
  }
  const activeChild = findDeepestRunningChild(primary);
  const focus =
    activeChild === undefined
      ? primary.message
      : `${primary.message} › ${activeChild.message}`;
  const extra = runningCount > 1 ? ` (+${runningCount - 1} running)` : '';
  return `${focus}${extra} (${settledCount}/${treeRoots.length})`;
}

function renderFooterLine(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
): string | undefined {
  if (snapshot.outroMessage !== undefined) {
    return `└  ${snapshot.outroMessage}`;
  }
  if (snapshot.liveFooter !== undefined) {
    const detail =
      snapshot.liveFooter.detail ??
      (snapshot.liveFooter.phase === 'running'
        ? deriveRunningFooterDetail(snapshot.treeRoots)
        : undefined);
    return formatLiveFooterLine(
      { ...snapshot.liveFooter, detail },
      spinnerFrameIndex,
    );
  }
  return undefined;
}

function renderCompactSnapshotEntriesWithLimit(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
  maxFormattedBodyLines: number,
): RenderedSnapshotParts {
  const maxDepth = getMaxCompactFlowLineDepth(snapshot.entries);
  const bodyEntries: RenderedSnapshotLine[] = [];
  const overflowRootIndices: number[] = [];
  let totalBodyEntryCount = 0;

  for (const entry of snapshot.entries) {
    if (entry.kind === 'line') {
      if (totalBodyEntryCount < maxFormattedBodyLines) {
        bodyEntries.push({ line: entry.line });
      }
      totalBodyEntryCount += 1;
      continue;
    }
    if (entry.kind === 'flow-line') {
      if (entry.depth > maxDepth) continue;
      if (totalBodyEntryCount < maxFormattedBodyLines) {
        bodyEntries.push({
          line: renderFlowLine(entry, spinnerFrameIndex),
        });
      }
      totalBodyEntryCount += 1;
      continue;
    }
    for (const [rootIndex, root] of snapshot.treeRoots.entries()) {
      if (totalBodyEntryCount < maxFormattedBodyLines) {
        bodyEntries.push({
          isRoot: true,
          line: renderTreeNodeLine(root, spinnerFrameIndex),
          rootIndex,
        });
      } else {
        overflowRootIndices.push(rootIndex);
      }
      totalBodyEntryCount += 1;

      if (!shouldRenderTreeChildren(root)) continue;
      const children = root.children;
      if (totalBodyEntryCount >= maxFormattedBodyLines) {
        totalBodyEntryCount += children.length;
        continue;
      }
      for (const child of children) {
        if (totalBodyEntryCount < maxFormattedBodyLines) {
          bodyEntries.push({
            line: renderTreeNodeLine(child, spinnerFrameIndex),
            rootIndex,
          });
        }
        totalBodyEntryCount += 1;
      }
    }
  }

  const footerLine = renderFooterLine(snapshot, spinnerFrameIndex);
  return {
    bodyEntries,
    ...(footerLine !== undefined && { footerLine }),
    overflowRootIndices,
    totalBodyEntryCount,
  };
}

export function renderSnapshotEntries(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
  options: { compact: boolean; maxFormattedBodyLines?: number },
): RenderedSnapshotParts {
  if (
    options.compact &&
    options.maxFormattedBodyLines !== undefined &&
    Number.isFinite(options.maxFormattedBodyLines)
  ) {
    return renderCompactSnapshotEntriesWithLimit(
      snapshot,
      spinnerFrameIndex,
      Math.max(0, options.maxFormattedBodyLines),
    );
  }
  const maxDepth = options.compact
    ? getMaxCompactFlowLineDepth(snapshot.entries)
    : Infinity;
  const bodyEntries = snapshot.entries.flatMap((entry) =>
    renderHistoryEntry({
      compact: options.compact,
      entry,
      maxDepth,
      snapshot,
      spinnerFrameIndex,
    }),
  );
  const footerLine = renderFooterLine(snapshot, spinnerFrameIndex);
  return footerLine === undefined
    ? { bodyEntries }
    : { bodyEntries, footerLine };
}

function toRenderedLines(parts: RenderedSnapshotParts): string[] {
  const lines = parts.bodyEntries.map((entry) => entry.line);
  return parts.footerLine === undefined ? lines : [...lines, parts.footerLine];
}

export function renderSnapshotLines(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
): string[] {
  return toRenderedLines(
    renderSnapshotEntries(snapshot, spinnerFrameIndex, { compact: false }),
  );
}

export function renderCompactSnapshotLines(
  snapshot: FlowRenderSnapshot,
  spinnerFrameIndex: number,
): string[] {
  return toRenderedLines(
    renderSnapshotEntries(snapshot, spinnerFrameIndex, { compact: true }),
  );
}

function formatHiddenRootSummary(
  hiddenRoots: readonly FlowRenderTreeNode[],
): string {
  const failed = hiddenRoots.filter((node) => node.status === 'failed');
  const running = hiddenRoots.filter((node) => node.status === 'running');
  const blocked = hiddenRoots.filter((node) => node.status === 'blocked');
  const planned = hiddenRoots.filter((node) => node.status === 'planned');
  const passed = hiddenRoots.filter((node) => node.status === 'passed');
  const skipped = hiddenRoots.filter((node) => node.status === 'skipped');
  const parts: string[] = [];
  if (failed.length > 0) {
    parts.push(`${failed.length} failed: ${failed[0]!.message}`);
  }
  if (running.length > 0) parts.push(`${running.length} running`);
  if (blocked.length > 0) parts.push(`${blocked.length} blocked`);
  if (planned.length > 0) parts.push(`${planned.length} planned`);
  if (passed.length > 0) parts.push(`${passed.length} passed`);
  if (skipped.length > 0) parts.push(`${skipped.length} skipped`);
  const count = hiddenRoots.length;
  const unit = count === 1 ? 'task' : 'tasks';
  return parts.length === 0
    ? `│  ... +${count} ${unit} hidden`
    : `│  ... +${count} ${unit} hidden (${parts.join(', ')})`;
}

export function formatClippedOmissionSummary(options: {
  bodyEntries: readonly RenderedSnapshotLine[];
  overflowRootIndices?: readonly number[];
  snapshot: FlowRenderSnapshot;
  totalBodyEntryCount?: number;
  visibleBodyLineCount: number;
}): string {
  const hiddenRootIndices: number[] = [];
  for (
    let index = options.visibleBodyLineCount;
    index < options.bodyEntries.length;
    index += 1
  ) {
    const entry = options.bodyEntries[index];
    if (entry?.isRoot === true && entry.rootIndex !== undefined) {
      hiddenRootIndices.push(entry.rootIndex);
    }
  }
  if (options.overflowRootIndices !== undefined) {
    for (const rootIndex of options.overflowRootIndices) {
      hiddenRootIndices.push(rootIndex);
    }
  }
  if (hiddenRootIndices.length > 0) {
    const hiddenRoots = hiddenRootIndices
      .map((index) => options.snapshot.treeRoots[index])
      .filter((node): node is FlowRenderTreeNode => node !== undefined);
    if (hiddenRoots.length > 0) {
      return formatHiddenRootSummary(hiddenRoots);
    }
  }
  const totalCount = options.totalBodyEntryCount ?? options.bodyEntries.length;
  const hiddenCount = Math.max(0, totalCount - options.visibleBodyLineCount);
  if (hiddenCount === 0) return '│  ...';
  return `│  ... +${hiddenCount} ${hiddenCount === 1 ? 'item' : 'items'} hidden`;
}

function hasRunningTreeNode(node: FlowRenderTreeNode): boolean {
  return node.status === 'running' || node.children.some(hasRunningTreeNode);
}

function hasRunningFlowEntry(entry: FlowRenderHistoryEntry): boolean {
  return entry.kind === 'flow-line' && entry.status === 'start';
}

export function hasRunningSnapshotWork(snapshot: FlowRenderSnapshot): boolean {
  return (
    (snapshot.outroMessage === undefined &&
      snapshot.liveFooter !== undefined) ||
    snapshot.entries.some(hasRunningFlowEntry) ||
    snapshot.treeRoots.some(hasRunningTreeNode)
  );
}

export function toWritableText(chunk: FlowWritableChunk): string {
  return chunk instanceof Uint8Array ? Buffer.from(chunk).toString() : chunk;
}
