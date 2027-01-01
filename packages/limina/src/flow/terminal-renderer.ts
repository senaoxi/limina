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

const SNAPSHOT_INTERVAL_MS = 16;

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
  #pendingRender?: NodeJS.Timeout;
  #hasSnapshot = false;
  #isClosed = false;
  #isSuspended = false;
  readonly #handleResize = (): void => {
    if (!this.#hasSnapshot || this.#isSuspended || this.#isClosed) return;
    this.#scheduleRender();
  };

  constructor(reservedTopRows = 0) {
    this.#reservedTopRows = reservedTopRows;
    if (typeof process.stdout.on === 'function') {
      process.stdout.on('resize', this.#handleResize);
    }
  }

  #detachResize(): void {
    if (typeof process.stdout.off === 'function') {
      process.stdout.off('resize', this.#handleResize);
    }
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
    const physicalRows =
      readPositiveInteger(process.env.LIMINA_FLOW_RENDERER_TEST_ROWS) ??
      process.stdout.rows;
    return physicalRows === undefined
      ? this.#snapshot.terminalDimensions?.rows
      : Math.max(1, physicalRows - this.#reservedTopRows);
  }

  #clear(): void {
    const lines = this.#frame.lineCount;
    if (lines > 0) process.stdout.write(`\r\u{1B}[${lines}A\u{1B}[J`);
    this.#frame.reset();
  }

  #cancelRender(): void {
    clearTimeout(this.#pendingRender);
    this.#pendingRender = undefined;
  }

  #render(): void {
    this.#cancelRender();
    if (this.#isSuspended) return;
    const rows = this.#rows();
    const lines = renderSnapshotLinesForTerminal(
      this.#snapshot,
      this.#spinnerFrameIndex,
      { columns: this.#columns(), rows },
    );
    this.#frame.redraw(lines, (text) => process.stdout.write(text), rows);
  }

  #scheduleRender(isDeferred = false): void {
    if (
      this.#isSuspended ||
      this.#isClosed ||
      this.#pendingRender !== undefined
    )
      return;
    if (!isDeferred && this.#frame.lineCount === 0) {
      this.#render();
      return;
    }
    this.#pendingRender = setTimeout(
      () => this.#render(),
      SNAPSHOT_INTERVAL_MS,
    );
  }

  #stopSpinner(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #syncSpinner(): void {
    if (
      this.#isClosed ||
      this.#isSuspended ||
      !hasRunningSnapshotWork(this.#snapshot)
    ) {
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
    if (this.#frame.lineCount > 0) {
      this.#clear();
    }
    process[stream].write(output);
    if (this.#hasSnapshot) {
      this.#scheduleRender(true);
    }
  }

  update(message: FlowRendererProcessMessage): void {
    if (this.#isClosed) return;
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
        this.#hasSnapshot = true;
        this.#snapshot = message.snapshot;
        if (message.type !== 'snapshot') this.#isSuspended = false;
        if (message.type === 'close') {
          this.#isClosed = true;
          this.#detachResize();
          this.#stopSpinner();
          this.#render();
          return;
        }
        this.#syncSpinner();
        if (message.type === 'snapshot') this.#scheduleRender();
        else this.#render();
      }
    }
  }

  suspend(): void {
    this.#isSuspended = true;
    this.#cancelRender();
    this.#stopSpinner();
    this.#clear();
  }

  dispose(): void {
    this.#isClosed = true;
    this.#detachResize();
    this.#cancelRender();
    this.#stopSpinner();
  }
}
