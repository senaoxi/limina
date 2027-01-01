import type { cac } from 'cac';
import readline from 'node:readline';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { readCheckIssueSnapshot } from '../check-reporting/snapshot';
import { executeCli } from '../cli';
import { runConfiguredCheck } from '../cli/check-run';
import * as commandRuntime from '../cli/command-runtime';
import * as cliFactory from '../cli/factory';
import { createCliFlow } from '../cli/flow';
import { runStandaloneCommand } from '../cli/standalone';
import { createSinglePackageFixture } from './helpers/single-package';
import {
  setTerminal,
  spyOnTerminal,
  stripAnsi,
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

  it.each([
    'graph export',
    '--mode check graph --view all export --output=graph.json',
    'graph --mode=check export --config export',
    'graph export -- --help',
    'check --issues --format json',
    '--config=export check --format=ndjson --issues',
    'daemon status --json',
    'daemon --json stop',
    'daemon restart --json=true',
    'mcp',
  ])('leaves stdout to the action for %s', async (command) => {
    const cli = cliFactory.createLiminaCli();
    vi.spyOn(cliFactory, 'createLiminaCli').mockReturnValue(cli);
    const action = vi
      .spyOn(cli, 'runMatchedCommand')
      .mockImplementation(() => {});
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli(['node', 'limina', ...command.split(' ')]);

    expect(action).toHaveBeenCalledOnce();
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });

  it.each([
    'graph check --mode export',
    '--config export graph check',
    'graph --view export check',
    'graph check -- export',
    'check --issues --format human',
    'daemon status --json=false',
  ])('clears once before the %s command action', async (command) => {
    const cli = cliFactory.createLiminaCli();
    vi.spyOn(cliFactory, 'createLiminaCli').mockReturnValue(cli);
    const action = vi
      .spyOn(cli, 'runMatchedCommand')
      .mockImplementation(() => {});
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli(['node', 'limina', ...command.split(' ')]);

    expect(action).toHaveBeenCalledOnce();
    expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
    expect(cursorTo).toHaveBeenCalledOnce();
    expect(clearScreenDown).toHaveBeenCalledOnce();
    expect(clearScreenDown.mock.invocationCallOrder[0]).toBeLessThan(
      action.mock.invocationCallOrder[0],
    );
  });

  it.each(['--help', 'graph export --help', 'mcp -h'])(
    'clears once before printing human help for %s',
    async (command) => {
      const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();
      const help = vi.spyOn(console, 'info').mockImplementation(() => {});
      await executeCli(['node', 'limina', ...command.split(' ')]);
      expect(stdoutWrite).toHaveBeenCalledWith('\n'.repeat(22));
      expect(cursorTo).toHaveBeenCalledOnce();
      expect(clearScreenDown).toHaveBeenCalledOnce();
      expect(help).toHaveBeenCalled();
      expect(clearScreenDown.mock.invocationCallOrder[0]).toBeLessThan(
        help.mock.invocationCallOrder[0],
      );
    },
  );

  it('leaves stdout empty on invalid structured requests', async () => {
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();
    await expect(
      executeCli(['node', 'limina', 'graph', 'export', '--unknown']),
    ).rejects.toThrow(/Unknown option/u);
    await expect(
      executeCli([
        'node',
        'limina',
        'check',
        '--issues',
        '--format=json',
        '--limit',
        '2',
      ]),
    ).rejects.toThrow(/only available/u);
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });

  it('clears before issue filter help without creating a CLI action', async () => {
    const { stdoutWrite, cursorTo, clearScreenDown } = spyOnTerminal();

    await executeCli([
      'node',
      'limina',
      'check',
      '--issues',
      '--format=json',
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

    const flow = createCliFlow();
    onTestFinished(() => flow.close());

    expect(cursorTo).not.toHaveBeenCalled();
    expect(clearScreenDown).not.toHaveBeenCalled();
  });
});

describe('CLI command timing', () => {
  useTestTerminal();

  it('keeps command overhead out of the recorded pipeline run', async () => {
    const fixture = await createSinglePackageFixture({
      'limina.config.mjs':
        "export default { pipelines: { quick: [{ type: 'command', command: process.execPath, args: ['--version'] }] } };",
    });
    try {
      setTerminal({ isTTY: false, rows: 24 });
      const { stdoutWrite } = spyOnTerminal();
      const config = await fixture.load();
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const cli = createFakeCli({
        command: 'check',
        async run() {
          now += 1200;
          await runConfiguredCheck({ config, flags: {}, pipeline: 'quick' });
          now += 800;
        },
      });
      vi.spyOn(cliFactory, 'createLiminaCli').mockReturnValue(cli);
      await executeCli(['node', 'limina', 'check', 'quick']);

      const output = stripAnsi(
        stdoutWrite.mock.calls.map(([line]) => line).join(''),
      );
      expect(output).toContain('Duration: 2.0s (wall)');
      const snapshot = await readCheckIssueSnapshot(fixture.rootDir);
      expect(snapshot?.run).toMatchObject({ result: 'passed', durationMs: 0 });
    } finally {
      await fixture.cleanup();
    }
  });

  it('includes publication and cleanup in a failed command but stops task timing at runner exit', async () => {
    const fixture = await createSinglePackageFixture();
    try {
      const config = await fixture.load();
      vi.spyOn(commandRuntime, 'loadStandaloneContext').mockResolvedValue({
        config,
        commandContext: {
          configLoader: 'native',
          cliEntryPath: fixture.path('limina.js'),
          configPath: config.configPath,
          mode: 'default',
          nodeExecutablePath: process.execPath,
          workspaceRoot: fixture.rootDir,
        },
      });
      setTerminal({ isTTY: false, rows: 24 });
      const { stdoutWrite } = spyOnTerminal();
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      let now = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const error = new Error('publication failed');
      const cli = createFakeCli({
        command: 'graph',
        async run() {
          now += 100;
          try {
            await runStandaloneCommand({
              domain: 'graph',
              task: 'graph:check',
              title: 'Graph check',
              flags: {},
              async run() {
                now += 300;
                return true;
              },
              async publish() {
                now += 600;
                throw error;
              },
            });
          } finally {
            now += 2500;
          }
        },
      });
      vi.spyOn(cliFactory, 'createLiminaCli').mockImplementation(() => {
        now += 1200;
        return cli;
      });

      await expect(
        executeCli(['node', 'limina', 'graph', 'check']),
      ).rejects.toBe(error);

      const output = stripAnsi(
        stdoutWrite.mock.calls.map(([line]) => line).join(''),
      );
      expect(output).toContain('Duration: 3.5s (wall)');
      expect(output).toMatch(/Checks: +300ms │/u);
      expect(output).toMatch(/✕ graph:check[^\n]*300ms/u);
      expect(output).toMatch(
        /Limina graph check summary.*Standalone issue invocation:/su,
      );
    } finally {
      await fixture.cleanup();
    }
  });
});
