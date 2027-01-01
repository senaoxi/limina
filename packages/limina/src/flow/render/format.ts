import { formatSubsecondDuration } from '#utils/reporting';
import type { FlowLiveFooter, FlowStatus, FlowTreeNodeStatus } from './types';

const ANSI_RESET = '\u{1B}[0m';
const ANSI_GREEN = '\u{1B}[32m';
const ANSI_RED = '\u{1B}[31m';
const ANSI_YELLOW = '\u{1B}[33m';

export const SPINNER_FRAMES = [
  '⠋',
  '⠙',
  '⠹',
  '⠸',
  '⠼',
  '⠴',
  '⠦',
  '⠧',
  '⠇',
  '⠏',
] as const;
export const SPINNER_INTERVAL_MS = 80;

const FLOW_SYMBOL_BY_STATUS: Record<FlowStatus, string> = {
  block: '⊘',
  fail: '✕',
  info: '│',
  pass: '◆',
  planned: '◇',
  skip: '◇',
  start: '◇',
  warn: '▲',
};

const ANSI_COLOR_BY_STATUS: Partial<Record<FlowStatus, string>> = {
  block: ANSI_YELLOW,
  fail: ANSI_RED,
  pass: ANSI_GREEN,
  warn: ANSI_YELLOW,
};

const TREE_FLOW_STATUS: Record<FlowTreeNodeStatus, FlowStatus> = {
  blocked: 'block',
  failed: 'fail',
  passed: 'pass',
  planned: 'planned',
  running: 'start',
  skipped: 'skip',
};

function colorInteractiveSymbol(status: FlowStatus, symbol: string): string {
  const color = ANSI_COLOR_BY_STATUS[status];
  return color === undefined ? symbol : `${color}${symbol}${ANSI_RESET}`;
}

export function formatElapsedTime(
  milliseconds: number,
  isCacheHit = false,
): string {
  return milliseconds < 1000
    ? formatSubsecondDuration(milliseconds, isCacheHit)
    : `${(milliseconds / 1000).toFixed(2)}s`;
}

export function formatMessageWithElapsed(
  message: string,
  elapsedTimeMs: number | null | undefined,
  elapsedTimeLabel?: 'total',
  isCacheHit = false,
): string {
  if (
    typeof elapsedTimeMs !== 'number' ||
    !Number.isFinite(elapsedTimeMs) ||
    elapsedTimeMs < 0
  ) {
    return message;
  }

  const label = elapsedTimeLabel === undefined ? '' : ` ${elapsedTimeLabel}`;
  return `${message} (${formatElapsedTime(elapsedTimeMs, isCacheHit)}${label})`;
}

export function indentMessage(message: string, depth: number): string {
  return depth <= 0 ? message : `${'  '.repeat(depth)}${message}`;
}

type FormatInteractiveLineArguments = [
  status: FlowStatus,
  message: string,
  depth: number,
  spinnerFrameIndex: number,
];

function getInteractiveSymbol(
  status: FlowStatus,
  spinnerFrameIndex: number,
): string {
  return status === 'start'
    ? SPINNER_FRAMES[spinnerFrameIndex % SPINNER_FRAMES.length]!
    : FLOW_SYMBOL_BY_STATUS[status];
}

export function formatInteractiveLine(
  ...arguments_: FormatInteractiveLineArguments
): string {
  const [status, message, depth, spinnerFrameIndex] = arguments_;
  const renderedMessage = indentMessage(message, depth);
  const symbol = getInteractiveSymbol(status, spinnerFrameIndex);
  return `${colorInteractiveSymbol(status, symbol)}    ${renderedMessage}`;
}

export function formatLiveFooterLine(
  footer: FlowLiveFooter,
  spinnerFrameIndex: number,
): string {
  const spinner = SPINNER_FRAMES[spinnerFrameIndex % SPINNER_FRAMES.length]!;
  const detail =
    footer.detail === undefined || footer.detail.length === 0
      ? ''
      : ` · ${footer.detail}`;
  return `└  ${spinner} ${footer.command} ${footer.phase}${detail}`;
}

export function toTreeFlowStatus(status: FlowTreeNodeStatus): FlowStatus {
  return TREE_FLOW_STATUS[status];
}
