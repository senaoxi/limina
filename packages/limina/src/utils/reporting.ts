import process from 'node:process';

const ANSI_RESET = '\u{1B}[0m';
const REPORT_BLOCK_DEFAULT_WIDTH = 88;
const REPORT_BLOCK_HORIZONTAL_PADDING = 2;
const REPORT_BLOCK_BORDER_WIDTH = 2;
const LABEL_WRAP_PREFIX_PATTERN =
  /^\s*(?:-\s+|\d+\.\s+)?[A-Za-z][A-Za-z ]*:\s+/u;
const LIST_WRAP_PREFIX_PATTERN = /^\s*(?:-\s+|\d+\.\s+)?/u;

interface LineWrapPrefix {
  content: string;
  firstPrefix: string;
  nextPrefix: string;
}

export function formatSubsecondDuration(
  durationMs: number,
  isCacheHit = false,
): string {
  if (durationMs < 1) return isCacheHit ? 'cached' : '<1ms';
  return `${Math.round(durationMs)}ms`;
}

export function plural(
  count: number,
  singular: string,
  pluralForm: string,
): string {
  return count === 1 ? singular : pluralForm;
}

export function colorText(color: string, text: string): string {
  return `${color}${text}${ANSI_RESET}`;
}

export function isResolveColorEnabled(options: {
  env: NodeJS.ProcessEnv;
  isTTY: boolean | undefined;
}): boolean {
  const forceColor = options.env.FORCE_COLOR;

  return forceColor === undefined
    ? options.env.NO_COLOR === undefined && options.isTTY === true
    : forceColor !== '0';
}

export function shouldUseColor(): boolean {
  return isResolveColorEnabled({
    env: process.env,
    isTTY: process.stdout.isTTY,
  });
}

export function getReportBlockWidth(requiredContentWidth = 0): number {
  const { columns, isTTY } = process.stdout;
  const width =
    isTTY && columns > 0
      ? Math.min(columns, REPORT_BLOCK_DEFAULT_WIDTH)
      : REPORT_BLOCK_DEFAULT_WIDTH;
  return Math.max(
    width,
    requiredContentWidth +
      REPORT_BLOCK_BORDER_WIDTH +
      REPORT_BLOCK_HORIZONTAL_PADDING,
  );
}

export function getReportBlockContentWidth(
  blockWidth: number = getReportBlockWidth(),
): number {
  return Math.max(
    1,
    blockWidth - REPORT_BLOCK_BORDER_WIDTH - REPORT_BLOCK_HORIZONTAL_PADDING,
  );
}

function getLineWrapPrefix(line: string): LineWrapPrefix {
  const firstPrefix =
    LABEL_WRAP_PREFIX_PATTERN.exec(line)?.[0] ??
    LIST_WRAP_PREFIX_PATTERN.exec(line)?.[0] ??
    '';
  return {
    content: line.slice(firstPrefix.length),
    firstPrefix,
    nextPrefix: ' '.repeat(firstPrefix.length),
  };
}

function splitFixedWidth(value: string, width: number): string[] {
  const chunks: string[] = [];
  for (let index = 0; index < value.length; index += width) {
    chunks.push(value.slice(index, index + width));
  }
  return chunks;
}

function splitPathWord(word: string, width: number): string[] {
  const chunks: string[] = [];
  const parts = word
    .split('/')
    .map((part, index, allParts) =>
      index === allParts.length - 1 ? part : `${part}/`,
    );
  let current = '';
  for (const part of parts) {
    if (part.length > width) {
      if (current.length > 0) chunks.push(current);
      chunks.push(...splitFixedWidth(part, width));
      current = '';
      continue;
    }
    if (current.length > 0 && current.length + part.length > width) {
      chunks.push(current);
      current = part;
    } else {
      current += part;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function splitLongWord(word: string, width: number): string[] {
  return word.includes('/')
    ? splitPathWord(word, width)
    : splitFixedWidth(word, width);
}

function wrapContent(content: string, width: number): string[] {
  const wrapped: string[] = [];
  let current = '';
  for (const word of content.split(/\s+/u)) {
    if (word.length === 0) continue;
    if (current.length > 0 && current.length + 1 + word.length <= width) {
      current += ` ${word}`;
      continue;
    }
    if (current.length > 0) {
      wrapped.push(current);
      current = '';
    }
    if (word.length > width) {
      wrapped.push(...splitLongWord(word, width));
    } else {
      current = word;
    }
  }
  if (current.length > 0) wrapped.push(current);
  return wrapped;
}

export function wrapReportLine(line: string, contentWidth: number): string[] {
  if (line.length === 0) return [line];
  const prefix = getLineWrapPrefix(line);
  const width = Math.max(1, contentWidth - prefix.firstPrefix.length);
  return prefix.content.length <= width
    ? [line]
    : wrapContent(prefix.content, width).map((part, index) =>
        index === 0
          ? `${prefix.firstPrefix}${part}`
          : `${prefix.nextPrefix}${part}`,
      );
}
