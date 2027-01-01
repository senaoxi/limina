import {
  getReportBlockContentWidth,
  getReportBlockWidth,
  plural,
  wrapReportLine,
} from '#utils/reporting';
import boxen from 'boxen';
import stringWidth from 'string-width';
import {
  type CheckSummaryBlockColor,
  colorSummaryBlockBorder,
  colorSummaryLabel,
} from './reporting-colors';

interface CheckSummaryBlockOptions {
  borderColor?: CheckSummaryBlockColor;
  color: boolean;
  colorLine?: (line: string) => string;
  lines: readonly string[];
  title: string;
}

const BOX_BORDER_CHARS = {
  round: {
    bottom: '─',
    bottomLeft: '╰',
    bottomRight: '╯',
    left: '│',
    right: '│',
    top: '─',
    topLeft: '╭',
    topRight: '╮',
  },
  single: {
    bottom: '─',
    bottomLeft: '└',
    bottomRight: '┘',
    left: '│',
    right: '│',
    top: '─',
    topLeft: '┌',
    topRight: '┐',
  },
} as const;

const ESC_CODE = 0x1b;
const CSI_BRACKET = 0x5b;
const SGR_FINAL = 0x6d;

function readSgrEscapeLength(text: string, startIndex: number): number {
  if (text.codePointAt(startIndex + 1) !== CSI_BRACKET) return 0;
  let index = startIndex + 2;
  const length = text.length;
  while (index < length) {
    const code = text.codePointAt(index)!;
    if (code === SGR_FINAL) return index - startIndex + 1;
    if (code < 0x30 || code > 0x3b) return 0;
    index += 1;
  }
  return 0;
}

function measureBoxLineWidth(text: string): number | null {
  const length = text.length;
  let asciiWidth = 0;
  let hasNonAscii = false;

  for (let index = 0; index < length; index += 1) {
    const code = text.codePointAt(index)!;
    if (code >= 0x20 && code <= 0x7e) {
      asciiWidth += 1;
      continue;
    }
    if (code === ESC_CODE) {
      const escapeLength = readSgrEscapeLength(text, index);
      if (escapeLength === 0) return null;
      index += escapeLength - 1;
      continue;
    }
    if (code === 0x7f || code < 0x20 || (code >= 0x80 && code <= 0x9f)) {
      return null;
    }
    if (code > 0xff_ff) {
      hasNonAscii = true;
      index += 1;
      continue;
    }
    if (code >= 0xd8_00 && code <= 0xdf_ff) {
      return null;
    }
    hasNonAscii = true;
  }

  return hasNonAscii ? stringWidth(text) : asciiWidth;
}

export function renderTextBox(options: {
  borderStyle: 'round' | 'single';
  lines: readonly string[];
  title?: string;
  width: number;
}): string[] {
  const width = options.width;
  const innerWidth = width - 2;
  const maxTextWidth = innerWidth - 2;
  if (
    !Number.isSafeInteger(width) ||
    maxTextWidth < 1 ||
    options.lines.length === 0
  ) {
    return boxen(options.lines.join('\n'), {
      borderStyle: options.borderStyle,
      padding: { left: 1, right: 1 },
      title: options.title,
      width,
    }).split('\n');
  }

  const title = options.title;
  let titleWidth = 0;
  if (title !== undefined && title.length > 0) {
    const measuredTitle = measureBoxLineWidth(title);
    if (measuredTitle === null || measuredTitle > innerWidth - 2) {
      return boxen(options.lines.join('\n'), {
        borderStyle: options.borderStyle,
        padding: { left: 1, right: 1 },
        title,
        width,
      }).split('\n');
    }
    titleWidth = measuredTitle;
  }

  const sourceLines = options.lines;
  const lineWidths: number[] = [];
  for (const sourceLine of sourceLines) {
    const measured = measureBoxLineWidth(sourceLine);
    if (measured === null || measured > maxTextWidth) {
      return boxen(sourceLines.join('\n'), {
        borderStyle: options.borderStyle,
        padding: { left: 1, right: 1 },
        title,
        width,
      }).split('\n');
    }
    lineWidths.push(measured);
  }

  const chars = BOX_BORDER_CHARS[options.borderStyle];
  const horizontal = chars.top.repeat(innerWidth);
  const topRow =
    title !== undefined && title.length > 0
      ? `${chars.topLeft} ${title} ${chars.top.repeat(innerWidth - titleWidth - 2)}${chars.topRight}`
      : `${chars.topLeft}${horizontal}${chars.topRight}`;
  const bottomRow = `${chars.bottomLeft}${horizontal}${chars.bottomRight}`;

  const rows: string[] = [topRow];
  for (const [index, sourceLine] of sourceLines.entries()) {
    const trailingSpaces = maxTextWidth - lineWidths[index]! + 1;
    rows.push(
      `${chars.left} ${sourceLine}${' '.repeat(trailingSpaces)}${chars.right}`,
    );
  }
  rows.push(bottomRow);
  return rows;
}

function splitDetailBlocks(
  details: string | readonly string[] | undefined,
): string[][] {
  if (details === undefined || details === '') {
    return [];
  }

  return typeof details === 'string'
    ? details
        .split(/\n{2,}/u)
        .map((block) => block.split('\n'))
        .filter((lines) => lines.some((line) => line.trim().length > 0))
    : [[...details]];
}

function renderBox(options: {
  borderStyle: 'round' | 'single';
  lines: readonly string[];
  title?: string;
  width: number;
}): string[] {
  return renderTextBox({
    borderStyle: options.borderStyle,
    lines: options.lines,
    title: options.title,
    width: options.width,
  });
}

export function formatCheckDetailBlock(lines: readonly string[]): string[] {
  const width = getReportBlockWidth();
  const contentWidth = getReportBlockContentWidth(width);
  const wrappedLines = lines.flatMap((line) =>
    wrapReportLine(line, contentWidth),
  );
  return renderBox({ borderStyle: 'single', lines: wrappedLines, width });
}

function shouldColorLabels(options: CheckSummaryBlockOptions): boolean {
  return options.color && options.borderColor !== undefined;
}

function applyLabelColors(
  lines: readonly string[],
  isEnabled: boolean,
): string[] {
  return isEnabled ? lines.map(colorSummaryLabel) : [...lines];
}

function applyLineColors(
  lines: readonly string[],
  options: CheckSummaryBlockOptions,
): string[] {
  if (!options.color) {
    return [...lines];
  }

  return options.colorLine === undefined
    ? [...lines]
    : lines.map(options.colorLine);
}

function applyBorderColor(
  lines: readonly string[],
  options: CheckSummaryBlockOptions,
): string[] {
  if (!options.color) {
    return [...lines];
  }

  return options.borderColor === undefined
    ? [...lines]
    : colorSummaryBlockBorder(lines, options.borderColor);
}

export function formatCheckSummaryBlock(
  options: CheckSummaryBlockOptions,
): string[] {
  const width = getReportBlockWidth();
  const contentWidth = getReportBlockContentWidth(width);
  const wrappedLines = options.lines.flatMap((line) =>
    wrapReportLine(line, contentWidth),
  );
  const labeledLines = applyLabelColors(
    wrappedLines,
    shouldColorLabels(options),
  );
  const renderedLines = applyLineColors(labeledLines, options);
  const blockLines = renderBox({
    borderStyle: 'round',
    lines: renderedLines,
    title: options.title,
    width,
  });
  return applyBorderColor(blockLines, options);
}

function formatDetailBlocks(
  details: string | readonly string[] | undefined,
): string[] {
  return splitDetailBlocks(details).flatMap((detailLines) => [
    '',
    ...formatCheckDetailBlock(detailLines),
  ]);
}

export function formatCheckSummaryReport(options: {
  color: boolean;
  details?: string | readonly string[];
  lines: readonly string[];
  title: string;
}): string {
  return [
    ...formatCheckSummaryBlock({
      color: options.color,
      lines: options.lines,
      title: options.title,
    }),
    ...formatDetailBlocks(options.details),
  ].join('\n');
}

export function formatCheckIssueSummaryReport(options: {
  color: boolean;
  details?: string | readonly string[];
  issueCount: number;
  pluralIssueLabel: string;
  singularIssueLabel: string;
  title: string;
}): string {
  const issueLabel = plural(
    options.issueCount,
    options.singularIssueLabel,
    options.pluralIssueLabel,
  );
  return formatCheckSummaryReport({
    color: options.color,
    details: options.details,
    lines: [`Found ${options.issueCount} ${issueLabel}.`],
    title: options.title,
  });
}
