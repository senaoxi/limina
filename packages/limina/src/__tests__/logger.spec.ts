import { describe, expect, it } from 'vitest';
import { clearCliScreen } from '../logger';
import {
  setTerminal,
  spyOnTerminal,
  useTestTerminal,
} from './helpers/terminal';

describe('clearCliScreen', () => {
  useTestTerminal();

  it('keeps the current shell command on the first row', () => {
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    clearCliScreen();

    expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).toHaveBeenCalledWith(process.stdout, 0, 1);
    expect(clearScreenDown).toHaveBeenCalledWith(process.stdout);
    expect(stdoutWrite.mock.invocationCallOrder[0]).toBeLessThan(
      cursorTo.mock.invocationCallOrder[0],
    );
    expect(cursorTo.mock.invocationCallOrder[0]).toBeLessThan(
      clearScreenDown.mock.invocationCallOrder[0],
    );
  });

  it('does not write padding for a two-row terminal', () => {
    setTerminal({ isTTY: true, rows: 2 });
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    clearCliScreen();

    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(cursorTo).toHaveBeenCalledWith(process.stdout, 0, 1);
    expect(clearScreenDown).toHaveBeenCalledWith(process.stdout);
  });

  it.each([
    { label: 'non-TTY output', isTTY: false, rows: 24 },
    { label: 'CI=1 output', isTTY: true, rows: 24, ci: '1' },
    { label: 'CI=true output', isTTY: true, rows: 24, ci: 'true' },
    {
      label: 'CODEX_CI=1 output',
      isTTY: true,
      rows: 24,
      codexCI: '1',
    },
    {
      label: 'CODEX_CI=true output',
      isTTY: true,
      rows: 24,
      codexCI: 'true',
    },
    { label: 'TERM=dumb output', isTTY: true, rows: 24, term: 'dumb' },
    { label: 'unknown terminal height', isTTY: true, rows: undefined },
    { label: 'zero terminal height', isTTY: true, rows: 0 },
    { label: 'one-row terminal', isTTY: true, rows: 1 },
    { label: 'fractional terminal height', isTTY: true, rows: 2.5 },
    { label: 'NaN terminal height', isTTY: true, rows: NaN },
  ])('skips clearing for $label', ({ ci, codexCI, isTTY, rows, term }) => {
    setTerminal({ isTTY, rows });
    if (ci !== undefined) {
      process.env.CI = ci;
    }
    if (codexCI !== undefined) {
      process.env.CODEX_CI = codexCI;
    }
    if (term !== undefined) {
      process.env.TERM = term;
    }
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    clearCliScreen();

    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'CI=false', ci: 'false' },
    { label: 'CODEX_CI=false', codexCI: 'false' },
  ])('does not treat $label as captured output', ({ ci, codexCI }) => {
    if (ci !== undefined) {
      process.env.CI = ci;
    }
    if (codexCI !== undefined) {
      process.env.CODEX_CI = codexCI;
    }
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    clearCliScreen();

    expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).toHaveBeenCalledWith(process.stdout, 0, 1);
    expect(clearScreenDown).toHaveBeenCalledWith(process.stdout);
  });
});
