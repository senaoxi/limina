import type { FlowWritableChunk } from './render-model';
import {
  advanceTerminalPosition,
  TerminalTextStream,
} from './terminal-position';
import {
  layoutFrame,
  type TerminalFrame,
  updateFrame,
} from './terminal-update';

export const DEFAULT_TERMINAL_COLUMNS = 80;

export type FlowWriteCallback = (error?: Error | null) => void;
export interface FlowWrite {
  (chunk: FlowWritableChunk, callback?: FlowWriteCallback): boolean;
  (
    chunk: FlowWritableChunk,
    encoding: BufferEncoding,
    callback?: FlowWriteCallback,
  ): boolean;
}

export type FlowWriteArguments =
  | [chunk: FlowWritableChunk, callback?: FlowWriteCallback]
  | [
      chunk: FlowWritableChunk,
      encoding: BufferEncoding,
      callback?: FlowWriteCallback,
    ];

export interface FlowWriteStream {
  columns?: number;
  isTTY?: boolean;
  off?: (event: 'resize', listener: () => void) => unknown;
  on?: (event: 'resize', listener: () => void) => unknown;
  rows?: number;
  write?: FlowWrite;
}

export class TerminalFrameTracker {
  #completedLineCount = 0;
  #rendered?: TerminalFrame;
  #currentLine = '';
  readonly #textStream = new TerminalTextStream();
  readonly #getColumns: () => number;

  constructor(getColumns: () => number) {
    this.#getColumns = getColumns;
  }

  get lineCount(): number {
    if (this.#rendered) {
      const columns = this.#getColumns();
      return this.#rendered.columns === columns
        ? this.#rendered.height
        : layoutFrame(
            this.#rendered.lines.map((line) => line.text),
            columns,
          ).height;
    }
    return (
      this.#completedLineCount +
      advanceTerminalPosition(
        this.#currentLine,
        Math.max(1, this.#getColumns()),
      ).rowsAdvanced
    );
  }

  redraw(
    lines: readonly string[],
    write: (text: string) => void,
    rows?: number,
  ): void {
    const columns = Math.max(1, this.#getColumns());
    const height = this.lineCount;
    const previousHeight =
      rows === undefined ? height : Math.min(height, Math.max(1, rows - 1));
    const previous =
      previousHeight === height && this.#rendered?.columns === columns
        ? this.#rendered
        : undefined;
    const next = layoutFrame(lines, columns, previous);
    const output = updateFrame(previous, previousHeight, next);
    if (output) write(output);
    this.#rendered = next;
  }

  record(chunk: FlowWritableChunk): void {
    if (this.#rendered) this.setLineCount(this.lineCount);
    const text = this.#textStream.decode(chunk);
    const columns = Math.max(1, this.#getColumns());
    const lines = text.split('\n');

    this.#currentLine += lines.shift() ?? '';

    for (const line of lines) {
      this.#completedLineCount +=
        advanceTerminalPosition(this.#currentLine, columns).rowsAdvanced + 1;
      this.#currentLine = line;
    }
  }

  reset(): void {
    this.setLineCount(0);
  }

  setLineCount(lineCount: number): void {
    this.#rendered = undefined;
    this.#completedLineCount = Math.max(0, lineCount);
    this.#currentLine = '';
    this.#textStream.reset();
  }
}

export function patchWriteStream(
  stream: FlowWriteStream | undefined,
  onWrite: (chunk: FlowWritableChunk) => void,
): (() => void) | undefined {
  if (typeof stream?.write !== 'function') {
    return undefined;
  }

  const originalWrite = stream.write;
  const forwardWrite = originalWrite.bind(stream);

  const isPatchedWrite = (...arguments_: FlowWriteArguments): boolean => {
    onWrite(arguments_[0]);

    return isWriteWithFlowArguments(forwardWrite, arguments_);
  };

  stream.write = isPatchedWrite as FlowWrite;

  return () => {
    stream.write = originalWrite;
  };
}

export function isWriteWithFlowArguments(
  isWrite: FlowWrite,
  arguments_: FlowWriteArguments,
): boolean {
  return typeof arguments_[1] === 'string'
    ? isWrite(arguments_[0], arguments_[1], arguments_[2])
    : isWrite(arguments_[0], arguments_[1]);
}
