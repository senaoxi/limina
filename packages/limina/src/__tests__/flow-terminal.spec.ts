import headless from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRenderSnapshot } from '../flow/render-model';
import { FlowTerminalRenderer } from '../flow/terminal-renderer';

function snapshot(...lines: string[]): FlowRenderSnapshot {
  return {
    entries: lines.map((line) => ({ kind: 'line', line })),
    treeRoots: [],
  };
}

describe('interactive Flow output', () => {
  let renderer: FlowTerminalRenderer;
  let writes: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', '20');
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '10');
    writes = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    renderer = new FlowTerminalRenderer();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function show(frame: FlowRenderSnapshot): void {
    renderer.update({ type: 'snapshot', snapshot: frame });
    vi.advanceTimersByTime(32);
  }

  it('keeps completed lines on screen while the spinner advances', () => {
    const frame = snapshot('completed');
    frame.entries.push({
      kind: 'flow-line',
      status: 'start',
      depth: 0,
      message: 'running',
    });
    show(frame);
    expect(writes.join('')).toContain('completed');
    writes.length = 0;
    vi.advanceTimersByTime(80);
    expect(writes.join('')).toContain('⠙    running');
    expect(writes.join('')).not.toContain('completed');
    expect(writes.join('')).not.toContain('\u{1B}[J');
    expect(writes).toHaveLength(1);
  });

  it('combines a burst and skips visually identical snapshots', () => {
    show(snapshot('ready'));
    writes.length = 0;
    for (const phase of ['one', 'two', 'three']) {
      renderer.update({ type: 'snapshot', snapshot: snapshot(phase) });
    }
    vi.advanceTimersByTime(32);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('three');
    show(snapshot('three'));
    expect(writes).toHaveLength(1);
  });

  it('does not redraw clipped running work', () => {
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '3');
    const frame = snapshot('visible', 'more');
    frame.entries.push({
      kind: 'flow-line',
      status: 'start',
      depth: 0,
      message: 'hidden',
    });
    show(frame);
    expect(writes.join('')).toContain('visible');
    writes.length = 0;
    vi.advanceTimersByTime(240);
    expect(writes).toEqual([]);
  });

  it.each([20, 40])(
    'keeps the shell and summary intact when the frame shrinks from %i columns',
    async (columns) => {
      vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', String(columns));
      show(snapshot('progress', 'a line longer than twenty cells', 'tail'));
      const initial = writes.join('');
      writes.length = 0;
      vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', '20');
      show(snapshot('progress', 'short', 'tail'));
      renderer.update({ type: 'snapshot', snapshot: snapshot('superseded') });
      renderer.update({
        type: 'close',
        snapshot: snapshot('progress', '12345678901234567890'),
      });
      process.stdout.write('summary\n');
      vi.advanceTimersByTime(180);
      vi.useRealTimers();
      const term = new headless.Terminal({
        cols: columns,
        rows: 10,
        convertEol: true,
        allowProposedApi: true,
      });
      try {
        await new Promise<void>((done) =>
          term.write(`shell\n${initial}`, done),
        );
        term.resize(20, 10);
        await new Promise<void>((done) => term.write(writes.join(''), done));
        const screen = term.buffer.active;
        expect(
          Array.from({ length: 6 }, (_, index) =>
            screen.getLine(index)?.translateToString(true),
          ),
        ).toEqual([
          'shell',
          'progress',
          '12345678901234567890',
          'summary',
          '',
          '',
        ]);
        expect(screen.cursorY).toBe(4);
        expect(screen.cursorX).toBe(0);
      } finally {
        term.dispose();
      }
    },
  );

  it('cancels pending frames when a prompt takes over and redraws on resume', () => {
    show(snapshot('before'));
    renderer.update({ type: 'snapshot', snapshot: snapshot('discard') });
    renderer.suspend();
    writes.length = 0;
    show(snapshot('hidden'));
    vi.advanceTimersByTime(120);
    expect(writes).toEqual([]);
    renderer.update({ type: 'resume', snapshot: snapshot('before') });
    expect(writes.join('')).toContain('before');
    renderer.update({ type: 'snapshot', snapshot: snapshot('current') });
    renderer.write('log\n');
    expect(writes.join('')).toContain('log\ncurrent');
    const end = writes.join('');
    vi.advanceTimersByTime(120);
    expect(writes.join('')).toBe(end);
  });
});
