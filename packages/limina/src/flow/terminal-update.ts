import { advanceTerminalPosition } from './terminal-position';

interface RenderedLine {
  text: string;
  top: number;
  height: number;
  column: number;
}

export interface TerminalFrame {
  columns: number;
  lines: RenderedLine[];
  height: number;
}

export function layoutFrame(
  lines: readonly string[],
  columns: number,
  previous?: TerminalFrame,
): TerminalFrame {
  let height = 0;
  const measured = lines.map((text, index) => {
    const old = previous?.lines[index];
    if (old?.text === text && old.top === height) {
      height += old.height;
      return old;
    }
    const { column, rowsAdvanced } = advanceTerminalPosition(text, columns);
    const line = { text, top: height, height: rowsAdvanced + 1, column };
    height += line.height;
    return line;
  });
  return { columns, lines: measured, height };
}

function moveCursor(from: number, to: number): string {
  if (from === to) return '';
  return `\r\u{1B}[${Math.abs(from - to)}${to < from ? 'A' : 'B'}`;
}

export function updateFrame(
  previous: TerminalFrame | undefined,
  previousHeight: number,
  next: TerminalFrame,
): string {
  let cursor = previousHeight;
  let output = '';
  for (const [index, line] of next.lines.entries()) {
    const old = previous?.lines[index];
    if (line === old) continue;
    output += moveCursor(cursor, line.top) + line.text;
    cursor = line.top + line.height;
    const sameEndRow = old && old.top + old.height === cursor;
    if (
      cursor <= previousHeight &&
      line.column < next.columns &&
      (!sameEndRow || old.column > line.column)
    )
      output += '\u{1B}[K';
    output += '\n';
  }
  output += moveCursor(cursor, next.height);
  if (next.height < previousHeight) output += '\u{1B}[J';
  return output;
}
