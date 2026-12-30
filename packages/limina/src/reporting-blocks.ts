import {
  getReportBlockContentWidth,
  getReportBlockWidth,
  plural,
  wrapReportLine,
} from '#utils/reporting';
import boxen from 'boxen';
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
  return boxen(options.lines.join('\n'), {
    borderStyle: options.borderStyle,
    padding: { left: 1, right: 1 },
    title: options.title,
    width: options.width,
  }).split('\n');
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
