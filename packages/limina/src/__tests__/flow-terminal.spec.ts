import headless from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRenderSnapshot } from '../flow/render-model';
import { FlowTerminalRenderer } from '../flow/terminal-renderer';
import { ANSI_ESCAPE } from './helpers/terminal';

const CLEAR_FRAME_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[\d+A${ANSI_ESCAPE}\[J`,
  'gu',
);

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
    renderer.dispose();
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
    vi.advanceTimersByTime(16);
    expect(writes.join('')).toContain('log\ncurrent');
    const end = writes.join('');
    vi.advanceTimersByTime(120);
    expect(writes.join('')).toBe(end);
  });

  it('coalesces output bursts to a single clear and deferred redraw', () => {
    show(snapshot('header', 'running task'));
    writes.length = 0;

    for (let index = 0; index < 10; index += 1) {
      renderer.write(`compiler line ${index}\n`);
    }

    const duringBurst = writes.join('');
    expect(Array.from(duringBurst.matchAll(CLEAR_FRAME_PATTERN))).toHaveLength(
      1,
    );
    expect(duringBurst).not.toContain('running task');
    expect(duringBurst).toContain('compiler line 0\n');
    expect(duringBurst).toContain('compiler line 9\n');

    vi.advanceTimersByTime(16);
    const afterTimer = writes.join('');
    expect(afterTimer).toContain('compiler line 9\nheader\nrunning task');
    expect(afterTimer.indexOf('compiler line 9\n')).toBeLessThan(
      afterTimer.indexOf('running task'),
    );
  });

  it('expands clipped tasks on 16ms-throttled resize and ignores resize after close', () => {
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', '80');
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '5');
    const frame: FlowRenderSnapshot = {
      compactMode: 'check-flow',
      entries: [{ kind: 'line', line: '┌  limina check' }, { kind: 'tree' }],
      liveFooter: { command: 'limina check', phase: 'running' },
      treeRoots: [
        {
          children: [],
          depth: 0,
          elapsedTimeMs: 12,
          message: 'graph check',
          status: 'passed',
        },
        {
          children: [
            {
              children: [],
              depth: 1,
              message: 'knip source usage',
              status: 'running',
            },
          ],
          collapseChildrenOnPass: true,
          depth: 0,
          message: 'source check',
          status: 'running',
        },
        { children: [], depth: 0, message: 'proof check', status: 'planned' },
        { children: [], depth: 0, message: 'checker check', status: 'planned' },
      ],
    };

    show(frame);
    const clippedOutput = writes.join('');
    expect(clippedOutput).toContain(
      '│  ... +3 tasks hidden (1 running, 2 planned)',
    );
    expect(clippedOutput).toContain(
      '└  ⠋ limina check running · source check › knip source usage (1/4)',
    );

    writes.length = 0;
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '15');
    process.stdout.emit('resize');
    process.stdout.emit('resize');
    vi.advanceTimersByTime(16);
    const expandedOutput = writes.join('');
    expect(expandedOutput).toContain('proof check');
    expect(expandedOutput).toContain('checker check');
    expect(expandedOutput).not.toContain('hidden');

    renderer.update({
      snapshot: {
        ...frame,
        liveFooter: undefined,
        outroMessage: 'limina check passed',
      },
      type: 'close',
    });
    process.stdout.write('summary\n');
    writes.length = 0;
    process.stdout.emit('resize');
    vi.advanceTimersByTime(100);
    expect(writes).toEqual([]);
  });

  it('clamps live footer and omission summary to a single row in narrow terminals', async () => {
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', '32');
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '6');
    const frame: FlowRenderSnapshot = {
      compactMode: 'check-flow',
      entries: [{ kind: 'line', line: '┌  limina check' }, { kind: 'tree' }],
      liveFooter: { command: 'limina check', phase: 'running' },
      treeRoots: [
        { children: [], depth: 0, message: 'graph check', status: 'passed' },
        {
          children: [
            {
              children: [],
              depth: 1,
              message:
                'vue-tsc: packages/ecosystem-ci/very-long-nested-config/tsconfig.json',
              status: 'running',
            },
          ],
          collapseChildrenOnPass: true,
          depth: 0,
          message: 'checker check',
          status: 'running',
        },
        { children: [], depth: 0, message: 'proof check', status: 'planned' },
        { children: [], depth: 0, message: 'source check', status: 'planned' },
      ],
    };

    show(frame);
    const rendered = writes.join('');
    vi.useRealTimers();
    const term = new headless.Terminal({
      allowProposedApi: true,
      cols: 32,
      convertEol: true,
      rows: 6,
    });
    try {
      await new Promise<void>((done) => term.write(`shell\n${rendered}`, done));
      const screen = term.buffer.active;
      const lines = Array.from({ length: 6 }, (_, index) =>
        screen.getLine(index)?.translateToString(true),
      );
      expect(lines[0]).toBe('shell');
      expect(lines.some((line) => line?.startsWith('│  ...'))).toBe(true);
      expect(lines.filter((line) => line?.startsWith('└  ')).length).toBe(1);
      for (const line of lines) {
        expect((line ?? '').length).toBeLessThanOrEqual(31);
      }
    } finally {
      term.dispose();
    }
  });

  it('does not subtract reservedTopRows twice when falling back to snapshot dimensions', () => {
    renderer.dispose();
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_ROWS', '');
    vi.stubEnv('LIMINA_FLOW_RENDERER_TEST_COLUMNS', '80');
    const originalRows = Object.getOwnPropertyDescriptor(
      process.stdout,
      'rows',
    );
    Object.defineProperty(process.stdout, 'rows', {
      configurable: true,
      value: undefined,
    });
    try {
      renderer = new FlowTerminalRenderer(1);
      const frame: FlowRenderSnapshot = {
        entries: [
          { kind: 'line', line: '┌  limina check' },
          { kind: 'line', line: '◆    graph check' },
          { kind: 'line', line: '◆    source check' },
        ],
        outroMessage: 'limina check passed',
        terminalDimensions: { columns: 80, rows: 5 },
        treeRoots: [],
      };
      show(frame);
      const output = writes.join('');
      expect(output).toContain('◆    source check');
      expect(output).toContain('└  limina check passed');
      expect(output).not.toContain('│  ...');
    } finally {
      if (originalRows !== undefined) {
        Object.defineProperty(process.stdout, 'rows', originalRows);
      }
    }
  });
});
