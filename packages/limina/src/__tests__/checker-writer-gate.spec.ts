import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type CheckerHostSpawnSpec,
  spawnAndMeasure,
} from '../typecheck/host-protocol';
import {
  resolveCheckerHostEntryForTesting,
  runCheckerHostProtocolProbeForTesting,
} from '../typecheck/process-host';
import { withCheckerWriter } from '../utils/mutation/checker-writers';
import { withTemporaryDirectory } from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

function writer(cwd: string, beforeDispatch: (pid: number) => void) {
  return {
    args: [
      '-e',
      "require('node:fs').appendFileSync('output', String(process.pid))",
    ],
    beforeDispatch,
    command: process.execPath,
    cwd,
    env: process.env,
    shell: false,
    stdio: 'ignore',
  } satisfies CheckerHostSpawnSpec;
}

describe('checker writer registration', () => {
  it('excludes nested output roots and shared build info before dispatch', async () => {
    await withTemporaryDirectory('limina-writer-', async (cwd) => {
      const file = createFixturePathResolver(cwd);
      const outputRoot = file('dist/esm');
      const buildInfo = file('cache/build.tsbuildinfo');
      const reserve = (directory: string, info?: string) =>
        withCheckerWriter((other) =>
          other.reserve(
            [
              {
                outputRoot: file(directory),
                buildInfo: info,
                producer: directory,
              },
            ],
            [cwd],
          ),
        );
      await withCheckerWriter(async (owner) => {
        await owner.reserve(
          [{ outputRoot, buildInfo, producer: 'main' }],
          [cwd],
        );
        for (const directory of ['dist', 'dist/esm', 'dist/esm/lib']) {
          await expect(reserve(directory)).rejects.toThrow('A Checker writer');
        }
        await expect(reserve('types', buildInfo)).rejects.toThrow(
          'A Checker writer',
        );
        await reserve('dist/esm-tools');
      });
      await reserve('dist');
    });
  });

  it.each(
    process.platform === 'win32'
      ? ['direct']
      : ['direct', 'supervisor', 'fallback'],
  )('refuses %s execution if registration fails', async (mode) => {
    await withTemporaryDirectory('limina-writer-', async (cwd) => {
      const denied = new Error('cannot record writer');
      const register = vi.fn(() => {
        throw denied;
      });
      const spec = writer(cwd, register);
      const result =
        mode === 'direct'
          ? await spawnAndMeasure(spec)
          : await runCheckerHostProtocolProbeForTesting({
              entry:
                mode === 'supervisor'
                  ? resolveCheckerHostEntryForTesting()!
                  : {
                      command: process.execPath,
                      args: ['-e', 'process.exit(1)'],
                    },
              spec,
            });
      expect(result.status).toBe(1);
      expect(result.error).toBe(denied);
      expect(register).toHaveBeenCalledTimes(1);
      expect(existsSync(path.join(cwd, 'output'))).toBe(false);
    });
  });

  it('cancels a direct writer during registration without granting execution', async () => {
    await withTemporaryDirectory('limina-writer-', async (cwd) => {
      const controller = new AbortController();
      const result = await spawnAndMeasure(
        writer(cwd, () => controller.abort(new Error('cancelled'))),
        { signal: controller.signal },
      );
      expect(result.status).toBe(1);
      expect(result.error).toBe(controller.signal.reason);
      expect(existsSync(path.join(cwd, 'output'))).toBe(false);
    });
  });

  it.skipIf(process.platform === 'win32')(
    'registers the supervisor that owns the executing writer',
    async () => {
      await withTemporaryDirectory('limina-writer-', async (cwd) => {
        const register = vi.fn<(pid: number) => void>();
        const result = await runCheckerHostProtocolProbeForTesting({
          entry: resolveCheckerHostEntryForTesting()!,
          spec: {
            ...writer(cwd, register),
            args: [
              '-e',
              "require('node:fs').writeFileSync('owner', String(process.ppid))",
            ],
          },
        });
        expect(result.status).toBe(0);
        const supervisor = Number(readFileSync(path.join(cwd, 'owner')));
        expect(register).toHaveBeenCalledWith(supervisor);
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not treat an invalid command name as an exec option',
    async () => {
      const result = await spawnAndMeasure({
        ...writer(process.cwd(), vi.fn()),
        command: '-c',
        args: [],
      });
      expect(result.status).not.toBe(0);
    },
  );

  it('rejects a null byte in an executable name before registration', async () => {
    const register = vi.fn();
    const spec = writer(process.cwd(), register);
    const result = spawnAndMeasure({
      ...spec,
      command: 'invalid\0command',
      args: [],
    });
    await expect(result).rejects.toThrow(TypeError);
    expect(register).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'forwards a multiline executable name literally through the registration gate',
    async () => {
      await withTemporaryDirectory('limina-writer-', async (cwd) => {
        const command = path.join(cwd, "node ' $ \\ \nrun\n+");
        symlinkSync(process.execPath, command);
        const register = vi.fn();
        const result = await spawnAndMeasure({
          ...writer(cwd, register),
          command,
        });
        expect(result.status).toBe(0);
        const pid = Number(readFileSync(path.join(cwd, 'output'), 'utf8'));
        expect(register).toHaveBeenCalledWith(pid);
      });
    },
  );

  it('keeps the registered PID, argv, stdin, environment and watch handshake', async () => {
    await withTemporaryDirectory('limina-writer-', async (cwd) => {
      const expectedArguments = ['two words', 'a;exit 1', "x'!$", ''];
      const onWatchReady = vi.fn();
      const result = await spawnAndMeasure(
        {
          ...writer(cwd, (pid) =>
            writeFileSync(path.join(cwd, 'pid'), String(pid)),
          ),
          args: [
            '-e',
            `const fs = require('node:fs');
             fs.writeFileSync('output', JSON.stringify({
               pid: process.pid, registered: Number(fs.readFileSync('pid')),
               args: process.argv.slice(1), input: fs.readFileSync(0, 'utf8'),
               token: process.env.WRITER_TOKEN,
             }));
             process.send('tsc-watch-ready');`,
            ...expectedArguments,
          ],
          env: { ...process.env, WRITER_TOKEN: 'preserved' },
          stdio: 'pipe',
        },
        { onChild: (child) => child.stdin!.end('input\n'), onWatchReady },
      );
      expect(result.status).toBe(0);
      expect(onWatchReady).toHaveBeenCalledTimes(1);
      const pid = Number(readFileSync(path.join(cwd, 'pid')));
      const output = readFileSync(path.join(cwd, 'output'), 'utf8');
      expect(JSON.parse(output)).toEqual({
        pid,
        registered: pid,
        args: expectedArguments,
        input: 'input\n',
        token: 'preserved',
      });
    });
  });

  it('gates shell commands without consuming their output', async () => {
    const register = vi.fn();
    let output = '';
    const result = await spawnAndMeasure(
      {
        ...writer(process.cwd(), register),
        command: 'echo',
        args: ['accepted'],
        shell: true,
        stdio: 'pipe',
      },
      {
        onChild(child) {
          child.stdout!.setEncoding('utf8').on('data', (data: string) => {
            output += data;
          });
        },
      },
    );
    expect(result.status).toBe(0);
    expect(register).toHaveBeenCalledTimes(1);
    expect(output.trim()).toBe('accepted');
  });
});
