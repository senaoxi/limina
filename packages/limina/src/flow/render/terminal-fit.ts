import {
  advanceTerminalPosition,
  clampTerminalLine,
} from '../terminal-position';
import type { FlowTerminalDimensions } from './types';

export interface FitRenderedLinesOptions {
  omissionSummary?: (visibleBodyLineCount: number) => string;
  omittedLines?: boolean;
}

interface TerminalFitPlan {
  availableBodyRows: number;
  bodyLineCount: number;
  columns: number;
  ellipsisRows: number;
  lastLine: string | undefined;
  lineLimit: number;
  preserveOutro: boolean;
  reservedRows: number;
  showOmissionMarker: boolean;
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
  dimensions: FlowTerminalDimensions,
): number {
  const columns = getTerminalColumns(dimensions);
  return lines.reduce(
    (sum, line) => sum + countRenderedTerminalRows(line, columns),
    0,
  );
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

export function isFitsRenderedLines(
  lines: readonly string[],
  dimensions: FlowTerminalDimensions,
  options: { reserveContext?: boolean } = {},
): boolean {
  if (dimensions.rows === undefined) {
    return true;
  }

  const contextLines = getReservedContextLines({
    dimensions,
    reserveContext: options.reserveContext === true,
  });
  const lineLimit = Math.max(
    1,
    dimensions.rows - TERMINAL_FRAME_MARGIN_LINES - contextLines,
  );
  return countRenderedRows(lines, dimensions) <= lineLimit;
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

function shouldReturnOriginal(options: {
  dimensions: FlowTerminalDimensions;
  fitOptions: FitRenderedLinesOptions;
  lines: readonly string[];
}): boolean {
  return (
    isFitsRenderedLines(options.lines, options.dimensions) &&
    options.fitOptions.omittedLines !== true
  );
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

function getReservedOutroRows(options: {
  columns: number;
  lastLine: string | undefined;
  preserveOutro: boolean;
}): number {
  return !options.preserveOutro || options.lastLine === undefined
    ? 0
    : countRenderedTerminalRows(options.lastLine, options.columns);
}

function shouldShowOmissionMarker(options: {
  availableBodyRows: number;
  bodyRows: number;
  ellipsisRows: number;
  omittedLines: boolean;
}): boolean {
  const isNeedsMarker =
    options.omittedLines || options.bodyRows > options.availableBodyRows;
  return isNeedsMarker && options.availableBodyRows >= options.ellipsisRows;
}

function createTerminalFitPlan(options: {
  dimensions: FlowTerminalDimensions;
  fitOptions: FitRenderedLinesOptions;
  lines: readonly string[];
}): TerminalFitPlan {
  const lineLimit = Math.max(
    1,
    getTerminalRows(options.dimensions) - TERMINAL_FRAME_MARGIN_LINES,
  );
  const columns = getTerminalColumns(options.dimensions);
  const lastLine = options.lines.at(-1);
  const isPreserveOutro = isOutroLine(lastLine);
  const bodyLineCount = options.lines.length - Number(isPreserveOutro);
  const bodyLines = options.lines.slice(0, bodyLineCount);
  // Clamped single-row omission markers always occupy one physical row.
  const ellipsisRows = 1;
  const reservedRows = getReservedOutroRows({
    columns,
    lastLine,
    preserveOutro: isPreserveOutro,
  });
  const availableBodyRows = Math.max(0, lineLimit - reservedRows);
  const bodyRows = countRenderedRows(bodyLines, { columns });
  const isShowOmissionMarker = shouldShowOmissionMarker({
    availableBodyRows,
    bodyRows,
    ellipsisRows,
    omittedLines: options.fitOptions.omittedLines === true,
  });
  return {
    availableBodyRows,
    bodyLineCount,
    columns,
    ellipsisRows,
    lastLine,
    lineLimit,
    preserveOutro: isPreserveOutro,
    reservedRows,
    showOmissionMarker: isShowOmissionMarker,
  };
}

function getInitialBodyRows(plan: TerminalFitPlan): number {
  return plan.showOmissionMarker
    ? plan.availableBodyRows - plan.ellipsisRows
    : plan.availableBodyRows;
}

function appendBodyLine(options: {
  fittedLines: string[];
  line: string;
  plan: TerminalFitPlan;
  remainingRows: number;
}): number | null {
  const rowCount = countRenderedTerminalRows(
    options.line,
    options.plan.columns,
  );

  if (rowCount > options.remainingRows) {
    return null;
  }

  options.fittedLines.push(options.line);
  return options.remainingRows - rowCount;
}

function collectFittedBodyLines(options: {
  lines: readonly string[];
  plan: TerminalFitPlan;
}): string[] {
  const fittedLines: string[] = [];
  let remainingRows = getInitialBodyRows(options.plan);

  for (let index = 0; index < options.plan.bodyLineCount; index += 1) {
    const nextRemainingRows = appendBodyLine({
      fittedLines,
      line: options.lines[index]!,
      plan: options.plan,
      remainingRows,
    });

    if (nextRemainingRows === null) {
      break;
    }

    remainingRows = nextRemainingRows;
  }

  return fittedLines;
}

function appendOmissionMarker(
  lines: string[],
  plan: TerminalFitPlan,
  fitOptions: FitRenderedLinesOptions,
): void {
  if (plan.showOmissionMarker) {
    lines.push(
      formatOmissionMarker({
        columns: plan.columns,
        fitOptions,
        visibleBodyLineCount: lines.length,
      }),
    );
  }
}

function canAppendOutro(plan: TerminalFitPlan): boolean {
  return (
    plan.preserveOutro &&
    plan.lastLine !== undefined &&
    plan.reservedRows <= plan.lineLimit
  );
}

function appendPreservedOutro(lines: string[], plan: TerminalFitPlan): void {
  if (canAppendOutro(plan)) {
    lines.push(plan.lastLine!);
  }
}

function finalizeFittedLines(
  fittedLines: string[],
  sourceLines: readonly string[],
): string[] {
  return fittedLines.length > 0 ? fittedLines : sourceLines.slice(0, 1);
}

function getImmediateFitResult(options: {
  columns: number;
  dimensions: FlowTerminalDimensions;
  fitOptions: FitRenderedLinesOptions;
  lines: string[];
}): string[] | null {
  if (shouldReturnOriginal(options)) {
    return options.lines;
  }

  return options.dimensions.rows === undefined
    ? fitWithoutRowLimit(options.lines, options.columns, options.fitOptions)
    : null;
}

function fitWithRowLimit(options: {
  dimensions: FlowTerminalDimensions;
  fitOptions: FitRenderedLinesOptions;
  lines: string[];
}): string[] {
  const plan = createTerminalFitPlan(options);
  const fittedLines = collectFittedBodyLines({ lines: options.lines, plan });
  appendOmissionMarker(fittedLines, plan, options.fitOptions);
  appendPreservedOutro(fittedLines, plan);
  return finalizeFittedLines(fittedLines, options.lines);
}

export function fitRenderedLinesToTerminal(
  lines: string[],
  dimensions: FlowTerminalDimensions,
  options: FitRenderedLinesOptions = {},
): string[] {
  const columns = getTerminalColumns(dimensions);
  const clampedLines = clampFooterLineInList(lines, columns);
  const immediate = getImmediateFitResult({
    columns,
    dimensions,
    fitOptions: options,
    lines: clampedLines,
  });

  return immediate === null
    ? fitWithRowLimit({
        dimensions,
        fitOptions: options,
        lines: clampedLines,
      })
    : immediate;
}
