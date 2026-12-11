import {
  colorText,
  getReportBlockContentWidth,
  getReportBlockWidth,
  wrapReportLine,
} from '#utils/reporting';
import boxen from 'boxen';

const ANSI_BLUE = '\u{1B}[34m';
const ANSI_CYAN = '\u{1B}[36m';
const ANSI_GREEN = '\u{1B}[32m';
const ANSI_MAGENTA = '\u{1B}[35m';
const ANSI_RED = '\u{1B}[31m';
const ANSI_YELLOW = '\u{1B}[33m';
const LABEL_PREFIX_PATTERN = /^(\s*(?:-\s+|\d+\.\s+)?)([A-Za-z][A-Za-z ]*):/u;

const LABEL_COLORS = new Map<string, string>([
  ['fix', ANSI_GREEN],
  ['fix steps', ANSI_GREEN],
  ['suggested fix', ANSI_GREEN],
  ['suggested fixes', ANSI_GREEN],
  ['reason', ANSI_YELLOW],
  ['details', ANSI_MAGENTA],
  ['evidence', ANSI_MAGENTA],
  ['rule', ANSI_BLUE],
]);

function colorIssueLabelLine(line: string): string {
  const match = LABEL_PREFIX_PATTERN.exec(line);
  if (match === null) return line;
  const prefix = match[1] ?? '';
  const label = match[2] ?? '';
  const color = LABEL_COLORS.get(label.toLowerCase()) ?? ANSI_CYAN;
  return `${prefix}${colorText(color, line.slice(prefix.length))}`;
}

function colorIssueBlockLines(lines: readonly string[]): string[] {
  return lines.map((line, index) =>
    index === 0 ? colorText(ANSI_RED, line) : colorIssueLabelLine(line),
  );
}

function getRequiredFilesLineWidth(lines: readonly string[]): number {
  let isInFilesSection = false;
  let requiredWidth = 0;
  for (const line of lines) {
    if (line === 'files:' || line === 'files by scope:') {
      isInFilesSection = true;
      continue;
    }
    if (isInFilesSection && /^\s+-\s+\S/u.test(line)) {
      requiredWidth = Math.max(requiredWidth, line.length);
    }
  }
  return requiredWidth;
}

export function formatSourceIssueBlock(options: {
  color: boolean;
  lines: readonly string[];
}): string[] {
  const width = getReportBlockWidth(getRequiredFilesLineWidth(options.lines));
  const contentWidth = getReportBlockContentWidth(width);
  const wrappedLines = options.lines.flatMap((line) =>
    wrapReportLine(line, contentWidth),
  );
  const renderedLines = options.color
    ? colorIssueBlockLines(wrappedLines)
    : wrappedLines;
  return boxen(renderedLines.join('\n'), {
    borderStyle: 'single',
    padding: { left: 1, right: 1 },
    width,
  }).split('\n');
}
