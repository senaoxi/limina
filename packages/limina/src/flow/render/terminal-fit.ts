import {
  advanceTerminalPosition,
  clampTerminalLine,
} from '../terminal-position';
import type { FlowTerminalDimensions } from './types';

export interface FitRenderedLinesOptions {
  omissionSummary?: (visibleBodyLineCount: number) => string;
  omittedLines?: boolean;
}

const DEFAULT_TERMINAL_COLUMNS = 80;
const TERMINAL_FRAME_MARGIN_LINES = 1;
const TERMINAL_FRAME_CONTEXT_LINES = 6;
const OMITTED_LINES_MARKER = '│  ...';

function getTerminalColumns(dimensions: FlowTerminalDimensions): number {
  return Math.max(1, dimensions.columns ?? DEFAULT_TERMINAL_COLUMNS);
}

function getSingleRowLimit(columns: number): number {
  return Math.max(1, columns - 1);
}

function clampSingleRowLine(line: string, columns: number): string {
  return clampTerminalLine(line, getSingleRowLimit(columns));
}

function clampFooterLineInList(
  lines: readonly string[],
  columns: number,
): string[] {
  const lastLine = lines.at(-1);
  if (!isOutroLine(lastLine)) return [...lines];
  const clamped = clampSingleRowLine(lastLine!, columns);
  return clamped === lastLine ? [...lines] : [...lines.slice(0, -1), clamped];
}

function getTerminalRows(dimensions: FlowTerminalDimensions): number {
  return dimensions.rows ?? 0;
}

function countRenderedTerminalRows(line: string, columns: number): number {
  return advanceTerminalPosition(line, columns).rowsAdvanced + 1;
}

function countRenderedRows(
  lines: readonly string[],
  columns: number,
  limit = Infinity,
): number {
  let sum = 0;
  for (const line of lines) {
    sum += countRenderedTerminalRows(line, columns);
    if (sum > limit) {
      return sum;
    }
  }
  return sum;
}

function getReservedContextLines(options: {
  dimensions: FlowTerminalDimensions;
  reserveContext: boolean;
}): number {
  return !options.reserveContext ||
    getTerminalRows(options.dimensions) <= TERMINAL_FRAME_CONTEXT_LINES * 2
    ? 0
    : TERMINAL_FRAME_CONTEXT_LINES;
}

export function getRenderedLineLimit(
  dimensions: FlowTerminalDimensions,
  options: { reserveContext?: boolean } = {},
): number | undefined {
  if (dimensions.rows === undefined) {
    return undefined;
  }
  const contextLines = getReservedContextLines({
    dimensions,
    reserveContext: options.reserveContext === true,
  });
  return Math.max(
    1,
    dimensions.rows - TERMINAL_FRAME_MARGIN_LINES - contextLines,
  );
}

export function isFitsRenderedLines(
  lines: readonly string[],
  dimensions: FlowTerminalDimensions,
  options: { reserveContext?: boolean } = {},
): boolean {
  const lineLimit = getRenderedLineLimit(dimensions, options);
  return (
    lineLimit === undefined ||
    (lines.length <= lineLimit &&
      countRenderedRows(lines, getTerminalColumns(dimensions), lineLimit) <=
        lineLimit)
  );
}

function isOutroLine(line: string | undefined): boolean {
  return line !== undefined && line.startsWith('└  ');
}

function formatOmissionMarker(options: {
  columns: number;
  fitOptions: FitRenderedLinesOptions;
  visibleBodyLineCount: number;
}): string {
  const raw =
    options.fitOptions.omissionSummary?.(options.visibleBodyLineCount) ??
    OMITTED_LINES_MARKER;
  return clampSingleRowLine(raw, options.columns);
}

function addOmittedLinesMarker(
  lines: string[],
  columns: number,
  fitOptions: FitRenderedLinesOptions,
): string[] {
  const lastLine = lines.at(-1);
  const bodyCount = lines.length - Number(isOutroLine(lastLine));
  const marker = formatOmissionMarker({
    columns,
    fitOptions,
    visibleBodyLineCount: bodyCount,
  });
  if (lines.includes(marker)) {
    return lines;
  }

  return isOutroLine(lastLine)
    ? [...lines.slice(0, -1), marker, lastLine!]
    : [...lines, marker];
}

function fitWithoutRowLimit(
  lines: string[],
  columns: number,
  options: FitRenderedLinesOptions,
): string[] {
  return options.omittedLines === true
    ? addOmittedLinesMarker(lines, columns, options)
    : lines;
}

function fitWithRowLimit(options: {
  columns: number;
  dimensions: FlowTerminalDimensions;
  fitOptions: FitRenderedLinesOptions;
  lines: string[];
}): string[] {
  const lineLimit = Math.max(
    1,
    getTerminalRows(options.dimensions) - TERMINAL_FRAME_MARGIN_LINES,
  );
  const columns = options.columns;
  const lines = options.lines;
  const lastLine = lines.at(-1);
  const isPreserveOutro = isOutroLine(lastLine);
  const bodyLineCount = lines.length - Number(isPreserveOutro);
  const reservedRows =
    isPreserveOutro && lastLine !== undefined
      ? countRenderedTerminalRows(lastLine, columns)
      : 0;
  const availableBodyRows = Math.max(0, lineLimit - reservedRows);

  const prefixRowCounts: number[] = [];
  let measuredBodyRows = 0;
  let isBodyOverflowed = false;

  for (let index = 0; index < bodyLineCount; index += 1) {
    const rowCount = countRenderedTerminalRows(lines[index]!, columns);
    if (measuredBodyRows + rowCount > availableBodyRows) {
      isBodyOverflowed = true;
      break;
    }
    measuredBodyRows += rowCount;
    prefixRowCounts.push(rowCount);
  }

  const isOmittedLines = options.fitOptions.omittedLines === true;
  if (
    !isBodyOverflowed &&
    !isOmittedLines &&
    measuredBodyRows + reservedRows <= lineLimit
  ) {
    return lines;
  }

  // Clamped single-row omission markers always occupy one physical row.
  const ellipsisRows = 1;
  const isShowOmissionMarker =
    (isOmittedLines || isBodyOverflowed) && availableBodyRows >= ellipsisRows;
  let remainingRows = isShowOmissionMarker
    ? availableBodyRows - ellipsisRows
    : availableBodyRows;

  const fittedLines: string[] = [];
  for (const [index, rowCount] of prefixRowCounts.entries()) {
    if (rowCount > remainingRows) {
      break;
    }
    fittedLines.push(lines[index]!);
    remainingRows -= rowCount;
  }

  if (isShowOmissionMarker) {
    fittedLines.push(
      formatOmissionMarker({
        columns,
        fitOptions: options.fitOptions,
        visibleBodyLineCount: fittedLines.length,
      }),
    );
  }

  if (isPreserveOutro && lastLine !== undefined && reservedRows <= lineLimit) {
    fittedLines.push(lastLine);
  }

  return fittedLines.length > 0 ? fittedLines : lines.slice(0, 1);
}

export function fitRenderedLinesToTerminal(
  lines: string[],
  dimensions: FlowTerminalDimensions,
  options: FitRenderedLinesOptions = {},
): string[] {
  const columns = getTerminalColumns(dimensions);
  const clampedLines = clampFooterLineInList(lines, columns);

  if (dimensions.rows === undefined) {
    return fitWithoutRowLimit(clampedLines, columns, options);
  }

  return fitWithRowLimit({
    columns,
    dimensions,
    fitOptions: options,
    lines: clampedLines,
  });
}
