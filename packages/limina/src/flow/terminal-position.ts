import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

const TAB_STOP_COLUMNS = 8;
const ANSI_RESET = '\u{1B}[0m';
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

export interface TerminalPosition {
  // A full row keeps column === columns until the next printable character.
  column: number;
  rowsAdvanced: number;
}

function advanceColumns(
  position: TerminalPosition,
  width: number,
  columns: number,
): void {
  if (width <= 0) {
    return;
  }

  if (position.column > 0 && position.column + width > columns) {
    position.rowsAdvanced += 1;
    position.column = 0;
  }

  position.column += width;

  if (position.column <= columns) {
    return;
  }

  const wraps = Math.ceil(position.column / columns) - 1;
  position.rowsAdvanced += wraps;
  position.column -= wraps * columns;
}

export function stripTerminalControlSequences(text: string): string {
  return stripVTControlCharacters(text).replaceAll('\r', '');
}

const ESC_CODE = 0x1b;
const BEL_CODE = 0x07;
const CSI_OPEN_CODE = 0x5b;
const LF_CODE = 0x0a;
const CR_CODE = 0x0d;

function isFastSingleWidthCodeUnit(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code >= 0x28_00 && code <= 0x28_ff) return true;
  if (code >= 0x25_00 && code <= 0x25_7f) return true;
  switch (code) {
    case 0xb7:
    case 0x20_26:
    case 0x20_3a:
    case 0x22_98:
    case 0x25_b2:
    case 0x25_c6:
    case 0x25_c7:
    case 0x25_cb:
    case 0x25_cf:
    case 0x27_15: {
      return true;
    }
    default: {
      return false;
    }
  }
}

function readFastCsiSequenceLength(text: string, startIndex: number): number {
  if (text.codePointAt(startIndex + 1) !== CSI_OPEN_CODE) return 0;
  let index = startIndex + 2;
  const length = text.length;
  while (index < length) {
    const code = text.codePointAt(index)!;
    if (code >= 0x40 && code <= 0x7e) return index - startIndex + 1;
    if (code < 0x20 || code > 0x3f) return 0;
    index += 1;
  }
  return 0;
}

function advanceSingleWidthRun(
  position: TerminalPosition,
  runWidth: number,
  columns: number,
): void {
  if (runWidth <= 0) return;
  const total = position.column + runWidth;
  const wraps = Math.floor((total - 1) / columns);
  position.rowsAdvanced += wraps;
  position.column = total - wraps * columns;
}

function tryFastAdvanceTerminalPosition(
  text: string,
  normalizedColumns: number,
  initialColumn: number,
): TerminalPosition | null {
  const length = text.length;
  const position: TerminalPosition = { column: 0, rowsAdvanced: 0 };
  if (initialColumn > 0) {
    advanceColumns(position, initialColumn, normalizedColumns);
  }
  let runWidth = 0;

  for (let index = 0; index < length; index += 1) {
    const code = text.codePointAt(index)!;
    if (isFastSingleWidthCodeUnit(code)) {
      runWidth += 1;
      continue;
    }
    if (code === ESC_CODE) {
      const csiLength = readFastCsiSequenceLength(text, index);
      if (csiLength === 0) return null;
      index += csiLength - 1;
      continue;
    }
    if (code === LF_CODE) {
      if (runWidth > 0) {
        advanceSingleWidthRun(position, runWidth, normalizedColumns);
        runWidth = 0;
      }
      position.rowsAdvanced += 1;
      position.column = 0;
      continue;
    }
    if (code === CR_CODE) {
      continue;
    }
    return null;
  }

  if (runWidth > 0) {
    advanceSingleWidthRun(position, runWidth, normalizedColumns);
  }
  return position;
}

function tryFastClampTerminalLine(text: string, limit: number): string | null {
  const length = text.length;
  const targetWidth = limit - 1;
  let visibleWidth = 0;
  let hasAnsi = false;
  let overflowStartIndex = -1;
  let hasAnsiBeforeOverflow = false;
  let hasLineControlBeforeOverflow = false;

  for (let index = 0; index < length; index += 1) {
    const code = text.codePointAt(index)!;
    if (isFastSingleWidthCodeUnit(code)) {
      if (overflowStartIndex === -1 && visibleWidth === targetWidth) {
        overflowStartIndex = index;
        hasAnsiBeforeOverflow = hasAnsi;
      }
      visibleWidth += 1;
      continue;
    }
    if (code === ESC_CODE) {
      const csiLength = readFastCsiSequenceLength(text, index);
      if (csiLength === 0) return null;
      hasAnsi = true;
      index += csiLength - 1;
      continue;
    }
    if (code === LF_CODE) {
      if (overflowStartIndex === -1) {
        if (visibleWidth === targetWidth) {
          overflowStartIndex = index;
          hasAnsiBeforeOverflow = hasAnsi;
        } else {
          hasLineControlBeforeOverflow = true;
        }
      }
      visibleWidth += 1;
      continue;
    }
    if (code === CR_CODE) {
      if (overflowStartIndex === -1) {
        hasLineControlBeforeOverflow = true;
      }
      continue;
    }
    return null;
  }

  if (visibleWidth <= limit) return text;
  if (limit === 1) return '…';

  const prefix = hasLineControlBeforeOverflow
    ? text
        .slice(0, overflowStartIndex)
        .replaceAll('\r', '')
        .replaceAll('\n', ' ')
    : text.slice(0, overflowStartIndex);
  return `${prefix}…${hasAnsiBeforeOverflow ? ANSI_RESET : ''}`;
}

function readAnsiSequenceLength(text: string, startIndex: number): number {
  if (text.codePointAt(startIndex) !== ESC_CODE) return 0;
  const next = text.codePointAt(startIndex + 1);
  if (next === undefined) return 0;
  // CSI: ESC [ <params 0x30-0x3F>* <intermediates 0x20-0x2F>* <final 0x40-0x7E>
  if (next === 0x5b) {
    let index = startIndex + 2;
    while (index < text.length) {
      const code = text.codePointAt(index)!;
      if (code >= 0x40 && code <= 0x7e) return index - startIndex + 1;
      index += 1;
    }
    return text.length - startIndex;
  }
  // OSC: ESC ] ... (BEL | ESC \)
  if (next === 0x5d) {
    let index = startIndex + 2;
    while (index < text.length) {
      const code = text.codePointAt(index)!;
      if (code === BEL_CODE) return index - startIndex + 1;
      if (code === ESC_CODE && text.codePointAt(index + 1) === 0x5c) {
        return index - startIndex + 2;
      }
      index += 1;
    }
    return text.length - startIndex;
  }
  // 2-byte ESC sequence (0x40-0x5F)
  return next >= 0x40 && next <= 0x5f ? 2 : 0;
}

export function clampTerminalLine(text: string, maxColumns: number): string {
  const limit = Math.max(0, Math.floor(maxColumns));
  if (limit === 0) return '';
  const fastResult = tryFastClampTerminalLine(text, limit);
  if (fastResult !== null) return fastResult;

  const visible = stripTerminalControlSequences(text).replaceAll('\n', ' ');
  if (stringWidth(visible) <= limit) return text;
  if (limit === 1) return '…';

  const targetWidth = limit - 1;
  let width = 0;
  let output = '';
  let hasAnsi = false;
  let cursor = 0;

  const canAppendPlain = (segmentText: string): boolean => {
    for (const { segment } of graphemeSegmenter.segment(segmentText)) {
      const normalized = segment === '\n' ? ' ' : segment;
      if (normalized === '\r') continue;
      const cellWidth = normalized === '\t' ? 1 : stringWidth(normalized);
      if (width + cellWidth > targetWidth) return false;
      output += normalized;
      width += cellWidth;
    }
    return true;
  };

  while (cursor < text.length) {
    const escIndex = text.indexOf('\u{1B}', cursor);
    if (escIndex === -1) {
      canAppendPlain(text.slice(cursor));
      break;
    }
    if (escIndex > cursor && !canAppendPlain(text.slice(cursor, escIndex))) {
      return `${output}…${hasAnsi ? ANSI_RESET : ''}`;
    }
    const sequenceLength = readAnsiSequenceLength(text, escIndex);
    if (sequenceLength > 0) {
      output += text.slice(escIndex, escIndex + sequenceLength);
      hasAnsi = true;
      cursor = escIndex + sequenceLength;
    } else {
      if (!canAppendPlain(text.slice(escIndex, escIndex + 1))) {
        return `${output}…${hasAnsi ? ANSI_RESET : ''}`;
      }
      cursor = escIndex + 1;
    }
  }
  return `${output}…${hasAnsi ? ANSI_RESET : ''}`;
}

export function advanceTerminalPosition(
  text: string,
  columns: number,
  initialColumn = 0,
): TerminalPosition {
  const normalizedColumns = Math.max(1, columns);
  const fastResult = tryFastAdvanceTerminalPosition(
    text,
    normalizedColumns,
    initialColumn,
  );
  if (fastResult !== null) return fastResult;

  const position: TerminalPosition = { column: 0, rowsAdvanced: 0 };
  advanceColumns(position, initialColumn, normalizedColumns);
  const visibleText = stripTerminalControlSequences(text);

  for (const { segment } of graphemeSegmenter.segment(visibleText)) {
    if (segment === '\n') {
      position.rowsAdvanced += 1;
      position.column = 0;
      continue;
    }

    if (segment === '\t') {
      advanceColumns(
        position,
        TAB_STOP_COLUMNS - (position.column % TAB_STOP_COLUMNS),
        normalizedColumns,
      );
      continue;
    }

    advanceColumns(position, stringWidth(segment), normalizedColumns);
  }

  return position;
}

type TerminalControlSequenceState =
  | 'control-string'
  | 'control-string-escape'
  | 'csi'
  | 'escape'
  | 'text';

export class TerminalTextStream {
  #decoder = new TextDecoder();
  #state: TerminalControlSequenceState = 'text';

  #readCharacter(character: string): string {
    switch (this.#state) {
      case 'control-string': {
        if (character === '\u{7}') {
          this.#state = 'text';
        } else if (character === '\u{1B}') {
          this.#state = 'control-string-escape';
        }
        break;
      }
      case 'control-string-escape': {
        this.#state = character === '\\' ? 'text' : 'control-string';
        break;
      }
      case 'csi': {
        if (/^[\u{40}-\u{7E}]$/u.test(character)) {
          this.#state = 'text';
        }
        break;
      }
      case 'escape': {
        if (character === '[') {
          this.#state = 'csi';
        } else if ([']', 'P', 'X', '^', '_'].includes(character)) {
          this.#state = 'control-string';
        } else {
          this.#state = 'text';
        }
        break;
      }
      case 'text': {
        if (character === '\u{1B}') {
          this.#state = 'escape';
        } else if (character !== '\r') {
          return character;
        }
        break;
      }
    }
    return '';
  }

  decode(chunk: string | Uint8Array): string {
    const text =
      typeof chunk === 'string'
        ? `${this.#decoder.decode()}${chunk}`
        : this.#decoder.decode(chunk, { stream: true });
    let visibleText = '';

    for (const character of text) {
      visibleText += this.#readCharacter(character);
    }

    return visibleText;
  }

  reset(): void {
    this.#decoder = new TextDecoder();
    this.#state = 'text';
  }
}
