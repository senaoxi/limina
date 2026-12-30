import { formatErrorMessage } from 'logaria/helper';
import {
  type FlowRenderFlowLine,
  type FlowRenderHistoryEntry,
  type FlowStatus,
  formatInteractiveLine,
  formatMessageWithElapsed,
  renderSnapshotLinesForTerminal,
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
} from '../render-model';
import type { FlowTreeNodeInternal } from '../tree-state';
import {
  cancelPendingProcessSnapshot,
  createInlineRenderSnapshotView,
  createRenderSnapshot,
  getTerminalDimensions,
  isSendProcessSnapshot,
  writeRenderSnapshotInline,
} from './state';
import type {
  FlowEmitInput,
  FlowReporterState,
  InteractiveEntryReference,
  LiminaFlowFailureOptions,
  LiminaFlowMessageOptions,
} from './types';

function normalizeErrorDetail(error: unknown): string {
  return formatErrorMessage(error).replaceAll(/\s+/gu, ' ').trim();
}

export function formatFailureMessage(message: string, error: unknown): string {
  if (error === undefined) return message;
  const detail = normalizeErrorDetail(error);
  return detail.length === 0 ? message : `${message}: ${detail}`;
}

export function formatReporterFailure(options: {
  message: string;
  options: LiminaFlowFailureOptions | undefined;
  state: FlowReporterState;
}): string {
  return options.state.statusOnly
    ? options.message
    : formatFailureMessage(options.message, options.options?.error);
}

export function writeControl(state: FlowReporterState, message: string): void {
  state.output.write(message);
}

export function writeTracked(options: {
  forceRecord?: boolean;
  message: string;
  state: FlowReporterState;
}): void {
  if (options.forceRecord === true || !options.state.tracksProcessWrites) {
    options.state.terminalFrame.record(options.message);
  }
  options.state.output.write(options.message);
}

function writeRenderedLine(state: FlowReporterState, line: string): void {
  writeTracked({
    forceRecord: state.restoreWriteStreams === undefined,
    message: `${line}\n`,
    state,
  });
}

function createFlowHistoryEntry(options: {
  depth: number;
  input: FlowEmitInput;
}): FlowRenderFlowLine {
  return {
    depth: options.depth,
    elapsedTimeMs: options.input.options.elapsedTimeMs ?? undefined,
    kind: 'flow-line',
    message: options.input.rawMessage,
    status: options.input.status,
  };
}

function persistHistoryEntry(options: {
  entry: FlowRenderFlowLine;
  input: FlowEmitInput;
  state: FlowReporterState;
}): InteractiveEntryReference | undefined {
  if (options.input.meta?.persistInteractive !== true) return undefined;
  const reference: InteractiveEntryReference = {
    collection: 'history',
    index: options.state.interactiveHistory.length,
  };
  options.state.interactiveHistory.push(options.entry);
  return reference;
}

function persistTransientEntry(options: {
  entry: FlowRenderFlowLine;
  input: FlowEmitInput;
  state: FlowReporterState;
}): InteractiveEntryReference {
  const id = options.state.nextProcessTransientEntryId;
  options.state.nextProcessTransientEntryId += 1;
  options.state.processTransientHistory.push({
    entry: options.entry,
    id,
    taskId: options.input.meta?.transientTaskId,
  });
  return { collection: 'transient', id };
}

function emitProcessRenderedEntry(options: {
  entry: FlowRenderFlowLine;
  input: FlowEmitInput;
  reference: InteractiveEntryReference | undefined;
  state: FlowReporterState;
}): InteractiveEntryReference | undefined {
  let reference = options.reference;
  if (reference === undefined) {
    reference = persistTransientEntry(options);
  }
  isSendProcessSnapshot(options.state);
  return reference;
}

function emitInteractive(options: {
  depth: number;
  input: FlowEmitInput;
  message: string;
  state: FlowReporterState;
}): InteractiveEntryReference | undefined {
  const entry = createFlowHistoryEntry({
    depth: options.depth,
    input: options.input,
  });
  const reference = persistHistoryEntry({
    entry,
    input: options.input,
    state: options.state,
  });
  if (options.state.processRenderer?.active === true) {
    return emitProcessRenderedEntry({
      entry,
      input: options.input,
      reference,
      state: options.state,
    });
  }
  if (options.input.meta?.redrawHistory || options.state.statusOnly) {
    redrawInteractiveHistory(options.state);
  } else
    writeRenderedLine(
      options.state,
      formatInteractiveLine(
        options.input.status,
        options.message,
        options.depth,
        options.state.spinnerFrameIndex,
      ),
    );
  syncSpinnerTimer(options.state);
  return reference;
}

function shouldSuppressStatus(
  state: FlowReporterState,
  status: FlowStatus,
): boolean {
  return state.statusOnly && (status === 'info' || status === 'warn');
}

function getMessageDepth(options: LiminaFlowMessageOptions): number {
  return options.depth === undefined ? 0 : options.depth;
}

export function emitFlow(
  state: FlowReporterState,
  input: FlowEmitInput,
): InteractiveEntryReference | undefined {
  if (shouldSuppressStatus(state, input.status)) return undefined;
  const message = formatMessageWithElapsed(
    input.rawMessage,
    input.options.elapsedTimeMs,
  );
  const depth = getMessageDepth(input.options);
  if (state.interactive) {
    return emitInteractive({ depth, input, message, state });
  }
  state.output.write(`${'  '.repeat(depth)}[${input.status}] ${message}\n`);
  return undefined;
}

export function redrawInteractiveHistory(state: FlowReporterState): void {
  if (isSendProcessSnapshot(state)) return;
  const dimensions = getTerminalDimensions(state);
  const lines = renderSnapshotLinesForTerminal(
    createInlineRenderSnapshotView(state),
    state.spinnerFrameIndex,
    dimensions,
  );
  state.terminalFrame.redraw(
    lines,
    (text) => state.output.write(text),
    dimensions.rows,
  );
}

function replaceHistoryEntry(options: {
  entry: FlowRenderFlowLine;
  reference: InteractiveEntryReference;
  state: FlowReporterState;
}): void {
  const reference = options.reference;
  if (reference.collection === 'history') {
    options.state.interactiveHistory[reference.index] = options.entry;
    return;
  }
  const transient = options.state.processTransientHistory.find(
    (candidate) => candidate.id === reference.id,
  );
  if (transient !== undefined) transient.entry = options.entry;
}

export function replaceInteractiveHistoryLine(options: {
  message: string;
  reference: InteractiveEntryReference;
  state: FlowReporterState;
  status: FlowStatus;
  taskOptions: LiminaFlowMessageOptions;
}): void {
  replaceHistoryEntry({
    entry: {
      depth: options.taskOptions.depth ?? 0,
      elapsedTimeMs: options.taskOptions.elapsedTimeMs ?? undefined,
      kind: 'flow-line',
      message: options.message,
      status: options.status,
    },
    reference: options.reference,
    state: options.state,
  });
  if (!options.state.processRenderer?.active) syncSpinnerTimer(options.state);
}

export function stopSpinner(state: FlowReporterState): void {
  if (state.spinnerTimer === undefined) return;
  clearInterval(state.spinnerTimer);
  state.spinnerTimer = undefined;
}

function advanceSpinner(state: FlowReporterState): void {
  state.spinnerFrameIndex =
    (state.spinnerFrameIndex + 1) % SPINNER_FRAMES.length;
  redrawInteractiveHistory(state);
}

function hasRunningTreeNodeInternal(node: FlowTreeNodeInternal): boolean {
  if (node.status === 'running') return true;
  for (const child of node.children) {
    if (hasRunningTreeNodeInternal(child)) return true;
  }
  return false;
}

function hasRunningHistoryEntry(entry: FlowRenderHistoryEntry): boolean {
  return entry.kind === 'flow-line' && entry.status === 'start';
}

function hasRunningReporterWork(state: FlowReporterState): boolean {
  if (state.outroMessage === undefined && state.liveFooter !== undefined) {
    return true;
  }
  for (const entry of state.interactiveHistory) {
    if (hasRunningHistoryEntry(entry)) return true;
  }
  for (const entry of state.processTransientHistory) {
    if (hasRunningHistoryEntry(entry.entry)) return true;
  }
  for (const root of state.treeRoots) {
    if (hasRunningTreeNodeInternal(root)) return true;
  }
  return false;
}

function shouldStopSpinner(state: FlowReporterState): boolean {
  return !state.interactive || !hasRunningReporterWork(state);
}

function startSpinner(state: FlowReporterState): void {
  state.spinnerTimer = setInterval(
    () => advanceSpinner(state),
    SPINNER_INTERVAL_MS,
  );
  state.spinnerTimer.unref?.();
}

export function syncSpinnerTimer(state: FlowReporterState): void {
  if (shouldStopSpinner(state)) {
    stopSpinner(state);
    return;
  }
  if (state.spinnerTimer !== undefined) return;
  startSpinner(state);
}

const INLINE_RESIZE_THROTTLE_MS = 16;

export function stopInlineResize(state: FlowReporterState): void {
  if (state.inlineResizeTimer !== undefined) {
    clearTimeout(state.inlineResizeTimer);
    state.inlineResizeTimer = undefined;
  }
  const restore = state.restoreResizeListener;
  state.restoreResizeListener = undefined;
  restore?.();
}

function ensureInlineResizeListener(state: FlowReporterState): void {
  if (
    !state.interactive ||
    state.processRenderer !== undefined ||
    state.outroMessage !== undefined ||
    state.restoreResizeListener !== undefined ||
    state.stdout === undefined
  ) {
    return;
  }
  const stdout = state.stdout;
  const attach = stdout.on;
  if (typeof attach !== 'function') return;
  const onResize = (): void => {
    if (
      state.outroMessage !== undefined ||
      state.inlineResizeTimer !== undefined
    ) {
      return;
    }
    state.inlineResizeTimer = setTimeout(() => {
      state.inlineResizeTimer = undefined;
      if (state.outroMessage !== undefined) return;
      redrawInteractiveHistory(state);
    }, INLINE_RESIZE_THROTTLE_MS);
    state.inlineResizeTimer.unref?.();
  };
  attach.call(stdout, 'resize', onResize);
  state.restoreResizeListener = () => {
    stdout.off?.('resize', onResize);
  };
}

export function renderTreeChange(state: FlowReporterState): void {
  if (!state.interactive || isSendProcessSnapshot(state)) return;
  ensureInlineResizeListener(state);
  syncSpinnerTimer(state);
  redrawInteractiveHistory(state);
}

export async function closeFlowRenderer(
  state: FlowReporterState,
): Promise<void> {
  stopInlineResize(state);
  cancelPendingProcessSnapshot(state);
  if (state.processRenderer === undefined) {
    stopSpinner(state);
    return;
  }
  const snapshot = createRenderSnapshot(state);
  const isCompleted = await state.processRenderer.close(snapshot);
  state.processRenderer = undefined;
  if (!isCompleted) writeRenderSnapshotInline(state, snapshot);
}
