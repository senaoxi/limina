import {
  colorText,
  getReportBlockContentWidth,
  getReportBlockWidth,
  wrapReportLine,
} from '#utils/reporting';
import boxen from 'boxen';
import { getLabelColor, getSeverityColor } from './groups';

const LABEL_PREFIX_PATTERN = /^(\s*(?:-\s+|\d+\.\s+)?)([A-Za-z][A-Za-z ]*):/u;

function getRequiredListLineWidth(lines: readonly string[]): number {
  return lines.reduce(
    (width, line) =>
      /^\s+-\s+\S/u.test(line) ? Math.max(width, line.length) : width,
    0,
  );
}

function parseIssueCountSuffix(line: string): {
  suffix: string;
  title: string;
} | null {
  const suffixStart = line.lastIndexOf('  ');
  if (suffixStart <= 0) return null;
  const suffix = line.slice(suffixStart);
  const parts = suffix.trim().split(/\s+/u);
  return parts.length === 2 &&
    /^\d+$/u.test(parts[0] ?? '') &&
    (parts[1] === 'issue' || parts[1] === 'issues')
    ? { suffix, title: line.slice(0, suffixStart) }
    : null;
}

function colorIssueTitleLine(
  line: string,
  severity: string | undefined,
): string {
  const parsed = parseIssueCountSuffix(line);
  const color = getSeverityColor(severity);
  return parsed === null
    ? colorText(color, line)
    : `${colorText(color, parsed.title)}${parsed.suffix}`;
}

function colorIssueLabelLine(line: string): string {
  const match = LABEL_PREFIX_PATTERN.exec(line);
  if (match === null) return line;
  const prefix = match[1] ?? '';
  const label = match[2] ?? '';
  const labelText = `${label}:`;
  const labelEnd = prefix.length + labelText.length;
  return `${prefix}${colorText(getLabelColor(label), labelText)}${line.slice(labelEnd)}`;
}

function colorIssueBlockLines(
  lines: readonly string[],
  severity: string | undefined,
): string[] {
  return lines.map((line, index) =>
    index === 0
      ? colorIssueTitleLine(line, severity)
      : colorIssueLabelLine(line),
  );
}

export function formatIssueBlock(
  lines: readonly string[],
  options: { color: boolean; severity?: string },
): string[] {
  const width = getReportBlockWidth(getRequiredListLineWidth(lines));
  const contentWidth = getReportBlockContentWidth(width);
  const wrappedLines = lines.flatMap((line) =>
    wrapReportLine(line, contentWidth),
  );
  const renderedLines = options.color
    ? colorIssueBlockLines(wrappedLines, options.severity)
    : wrappedLines;
  return boxen(renderedLines.join('\n'), {
    borderStyle: 'single',
    padding: { left: 1, right: 1 },
    width,
  }).split('\n');
}
