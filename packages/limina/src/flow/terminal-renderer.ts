import {
  isIntegerNumber,
  parseIntegerPrefix,
} from '../utils/validation/is-integer';
import {
  type FlowRendererProcessMessage,
  type FlowRenderSnapshot,
  type FlowWritableChunk,
  hasRunningSnapshotWork,
  renderSnapshotLinesForTerminal,
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
} from './render-model';
import {
  DEFAULT_TERMINAL_COLUMNS,
  TerminalFrameTracker,
} from './terminal-frame';

function readPositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseIntegerPrefix(value);
  return isIntegerNumber(parsed) && parsed > 0 ? parsed : undefined;
}

export class FlowTerminalRenderer {
  readonly #frame = new TerminalFrameTracker(() => this.#columns());
  readonly #reservedTopRows: number;
  #snapshot: FlowRenderSnapshot = { entries: [], treeRoots: [] };
  #spinnerFrameIndex = 0;
  #timer?: NodeJS.Timeout;
  #isSuspended = false;

  constructor(reservedTopRows = 0) {
    this.#reservedTopRows = reservedTopRows;
  }

  #columns(): number {
    const columns =
      readPositiveInteger(process.env.LIMINA_FLOW_RENDERER_TEST_COLUMNS) ??
      process.stdout.columns ??
      this.#snapshot.terminalDimensions?.columns ??
      DEFAULT_TERMINAL_COLUMNS;
    return Math.max(1, columns);
  }

  #rows(): number | undefined {
    const dimensions = this.#snapshot.terminalDimensions;
    if (dimensions !== undefined && this.#reservedTopRows === 0)
      return dimensions.rows;
    const rows =
      readPositiveInteger(process.env.LIMINA_FLOW_RENDERER_TEST_ROWS) ??
      process.stdout.rows;
    return rows === undefined
      ? undefined
      : Math.max(1, rows - this.#reservedTopRows);
  }

  #clear(): void {
    const lines = this.#frame.lineCount;
    if (lines > 0) process.stdout.write(`\r\u{1B}[${lines}A\u{1B}[J`);
    this.#frame.reset();
  }

  #render(): void {
    if (this.#isSuspended) return;
    this.#clear();
    const lines = renderSnapshotLinesForTerminal(
      this.#snapshot,
      this.#spinnerFrameIndex,
      { columns: this.#columns(), rows: this.#rows() },
    );
    for (const line of lines) {
      const text = `${line}\n`;
      this.#frame.record(text);
      process.stdout.write(text);
    }
  }

  #stopSpinner(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #syncSpinner(): void {
    if (this.#isSuspended || !hasRunningSnapshotWork(this.#snapshot)) {
      this.#stopSpinner();
    } else if (this.#timer === undefined) {
      this.#timer = setInterval(() => {
        this.#spinnerFrameIndex =
          (this.#spinnerFrameIndex + 1) % SPINNER_FRAMES.length;
        this.#render();
      }, SPINNER_INTERVAL_MS);
    }
  }

  write(
    output: FlowWritableChunk,
    stream: 'stdout' | 'stderr' = 'stdout',
  ): void {
    this.#clear();
    process[stream].write(output);
    this.#render();
  }

  update(message: FlowRendererProcessMessage): void {
    switch (message.type) {
      case 'output': {
        this.write(message.output.text, message.output.stream);
        return;
      }
      case 'suspend': {
        this.suspend();
        return;
      }
      case 'resume':
      case 'snapshot':
      case 'close': {
        this.#snapshot = message.snapshot;
        if (message.type !== 'snapshot') this.#isSuspended = false;
        if (message.type === 'close') this.#stopSpinner();
        else this.#syncSpinner();
        this.#render();
      }
    }
  }

  suspend(): void {
    this.#isSuspended = true;
    this.#stopSpinner();
    this.#clear();
  }
}
