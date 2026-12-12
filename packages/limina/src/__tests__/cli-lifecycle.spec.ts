import type { cac } from 'cac';
import readline from 'node:readline';
import { describe, expect, it, vi } from 'vitest';
import { executeCli } from '../cli';
import * as cliFactory from '../cli/factory';
import { createCliFlow } from '../cli/flow';
import {
  setTerminal,
  spyOnTerminal,
  useTestTerminal,
} from './helpers/terminal';

function createFakeCli(options: {
  command: string;
  run: () => Promise<void>;
}): ReturnType<typeof cac> {
  return {
    args: [options.command],
    matchedCommand: {},
    globalCommand: {},
    parse: vi.fn(),
    runMatchedCommand: vi.fn(options.run),
  } as unknown as ReturnType<typeof cac>;
}

describe('CLI lifecycle screen clearing', () => {
  useTestTerminal();

  it.each(['graph export'])(
    'clears once before the %s command action',
    async (command) => {
      const action = vi.fn().mockImplementation(async () => {});
      const cli = createFakeCli({ command, run: action });
      const createCli = vi
        .spyOn(cliFactory, 'createLiminaCli')
        .mockReturnValue(cli);
      const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

      await executeCli(['node', 'limina', ...command.split(' ')]);

      expect(createCli).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
      expect(cursorTo).toHaveBeenCalledOnce();
      expect(clearScreenDown).toHaveBeenCalledOnce();
      expect(cursorTo.mock.invocationCallOrder[0]).toBeLessThan(
        action.mock.invocationCallOrder[0],
      );
    },
  );

  it('clears before issue filter help without creating a CLI action', async () => {
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli([
      'node',
      'limina',
      'check',
      '--issues',
      '--rule',
      '--help',
    ]);

    expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).toHaveBeenCalledOnce();
    expect(clearScreenDown).toHaveBeenCalledOnce();
    expect(stdoutWrite.mock.calls.at(-1)?.[0]).toContain(
      'Supported check issue rules:',
    );
  });

  it('clears before argument validation errors', async () => {
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await expect(
      executeCli(['node', 'limina', 'check', '--issues', '--limit', '0']),
    ).rejects.toThrow();

    expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).toHaveBeenCalledOnce();
    expect(clearScreenDown).toHaveBeenCalledOnce();
  });

  it('does not add terminal control output to non-TTY machine output', async () => {
    setTerminal({ isTTY: false, rows: 24 });
    const action = vi.fn(async () => {
      process.stdout.write('{"ok":true}\n');
    });
    const cli = createFakeCli({ command: 'graph', run: action });
    vi.spyOn(cliFactory, 'createLiminaCli').mockReturnValue(cli);
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli(['node', 'limina', 'graph']);

    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
    expect(stdoutWrite).toHaveBeenCalledWith('{"ok":true}\n');
    expect(
      stdoutWrite.mock.calls.some(([value]) => value === '\n'.repeat(22)),
    ).toBe(false);
  });

  it('does not clear a Codex-captured TTY before the command action', async () => {
    process.env.CODEX_CI = '1';
    const action = vi.fn().mockImplementation(async () => {});
    const cli = createFakeCli({ command: 'graph', run: action });
    vi.spyOn(cliFactory, 'createLiminaCli').mockReturnValue(cli);
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli(['node', 'limina', 'graph']);

    expect(action).toHaveBeenCalledOnce();
    expect(stdoutWrite).not.toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });

  it('does not clear when only creating a Flow reporter', () => {
    const cursorTo = vi
      .spyOn(readline, 'cursorTo')
      .mockImplementation(() => true);
    const clearScreenDown = vi
      .spyOn(readline, 'clearScreenDown')
      .mockImplementation(() => true);

    createCliFlow();

    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });
});
