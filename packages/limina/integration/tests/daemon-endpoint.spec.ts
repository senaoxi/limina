import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { expect, it } from 'vitest';
import { endpoint, newToken, readOwner } from '../../src/daemon/endpoint';
import { messages, send } from '../../src/daemon/protocol';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import { prepareFixture } from '../helpers/fixture';
import { runLimina } from '../helpers/run-limina';

const environment = { LIMINA_DAEMON: 'true', NODE_OPTIONS: '' };

it('reuses pure exports across PATH differences and keeps different NODE_PATH local', async () => {
  const fixture = await prepareFixture('managed-outputs');
  const { cwd, configPath, fixtureName } = fixture;
  const run = (
    arguments_: string[],
    cwdOverride = cwd,
    patch: NodeJS.ProcessEnv = {},
  ) =>
    runLimina({
      cwd: cwdOverride,
      args: ['--config', configPath, ...arguments_],
      fixtureName,
      env: { ...environment, ...patch },
    });
  const graph = ['graph', 'export', '--view', 'source'];
  const status = async () =>
    JSON.parse((await run(['daemon', 'status', '--json'])).stdout);
  try {
    const first = await run(graph);
    expect(first.code, first.stderr).toBe(0);
    const initial = await status();
    expect(initial).toMatchObject({ running: true, requests: 1 });
    expect(initial.lastBatch).toBeUndefined();
    const subdirectory = fixture.path('repo/packages/library');
    const second = await run(
      [...graph, '--output', 'from-caller.json', '--profile'],
      subdirectory,
      {
        TERM: 'changed-terminal',
        CODEX_TOOL_CALL_ID: 'changed-id',
        PATH: [
          subdirectory,
          path.join(cwd, 'node_modules', '.bin'),
          process.env.PATH,
        ].join(path.delimiter),
      },
    );
    expect(second.code, second.stderr).toBe(0);
    expect(existsSync(fixture.path('repo/from-caller.json'))).toBe(false);
    const outputPath = fixture.path('repo/packages/library/from-caller.json');
    expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual(
      JSON.parse(first.stdout),
    );
    const profile = await readAnalysisProfile(
      fixture.path('repo/.limina/profiles'),
    );
    expect(profileMetric(profile, 'daemon.ipc.prepared.frames')).toBe(1);
    expect(await status()).toMatchObject({ pid: initial.pid, requests: 2 });
    const output = fixture.path('fallback');
    const third = await run([...graph, '--profile-output', output], cwd, {
      NODE_PATH: subdirectory,
    });
    expect(third.code, third.stderr).toBe(0);
    expect(JSON.parse(third.stdout)).toEqual(JSON.parse(first.stdout));
    expect(
      profileMetric(
        await readAnalysisProfile(output),
        'daemon.fallback.handshake.caller-environment',
      ),
    ).toBe(1);
    expect(await status()).toMatchObject({ pid: initial.pid, requests: 2 });
  } finally {
    await run(['daemon', 'stop']);
    rmSync(`${endpoint(cwd).file}.exit`, { force: true });
    await fixture.cleanup();
  }
});

it('reports owner failures privately and lets concurrent analysis clients recover one dead owner', async () => {
  const fixture = await prepareFixture('managed-outputs');
  const { cwd, fixtureName } = fixture;
  const location = endpoint(cwd);
  const token = newToken();
  const action = (name: string) =>
    runLimina({
      args: ['daemon', name, '--json'],
      cwd,
      fixtureName,
      env: environment,
    });
  const server = createServer(async (socket) => {
    for await (const message of messages(socket)) {
      if (message.kind === 'hello')
        send(socket, { kind: 'failed', message: `private ${token}` });
    }
  });
  try {
    server.listen(location.address(token));
    await once(server, 'listening');
    const exited = spawnSync(process.execPath, ['-e', '']);
    expect(exited.status).toBe(0);
    for (const [text, code] of [
      [`${token}-broken`, 'corrupt-record'],
      [
        JSON.stringify({ pid: process.pid, token: newToken() }),
        'address-missing',
      ],
      [JSON.stringify({ pid: process.pid, token }), 'incompatible'],
      [JSON.stringify({ pid: exited.pid, token }), 'process-exited'],
    ] as const) {
      writeFileSync(location.file, text);
      for (const command of ['status', 'stop', 'restart']) {
        const result = await action(command);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe('');
        expect(JSON.parse(result.stderr)).toMatchObject({
          code,
          fallback: false,
          advice: expect.any(String),
        });
        expect(result.stderr).not.toContain(token);
        expect(result.stderr).not.toContain('private ');
        expect(readFileSync(location.file, 'utf8')).toBe(text);
      }
    }
    const analyze = () =>
      runLimina({
        args: ['--config', fixture.configPath, 'graph', 'check'],
        cwd,
        fixtureName,
        env: environment,
      });
    const results = await Promise.all([analyze(), analyze(), analyze()]);
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    const owner = readOwner(location);
    expect(owner?.pid).toEqual(expect.any(Number));
    expect(owner?.pid).not.toBe(exited.pid);
    expect(owner?.token).not.toBe(token);
    const status = await action('status');
    expect(status.code, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      pid: owner?.pid,
      running: true,
      requests: results.length,
      lastBatch: { status: 'committed' },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await action('stop');
    rmSync(location.file, { force: true });
    rmSync(`${location.file}.exit`, { force: true });
    await fixture.cleanup();
  }
});
