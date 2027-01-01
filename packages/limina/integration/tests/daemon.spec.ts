import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { beforeEach, expect, it, vi } from 'vitest';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import {
  endpoint,
  hasExited,
  newToken,
  readOwner,
} from '../../src/daemon/endpoint';
import { type Message, messages, send } from '../../src/daemon/protocol';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import {
  environment,
  execute,
  fixture,
  governanceRun,
  interactiveEnvironment,
  terminalEntry,
} from '../helpers/daemon-workspace';
import { liminaBinPath, runLimina } from '../helpers/run-limina';

// The default reporter emits results only when this file completes. Retain the
// last entered case if a real CLI or cleanup wait stalls before that point.
beforeEach(({ task }) => {
  process.stderr.write(`Daemon integration starting: ${task.name}\n`);
});

it.each([
  ['false', '', 'LIMINA_DAEMON=false'],
  ['auto', '', 'CI or CODEX_CI'],
  ['true', '--require=node:path', 'preloads'],
])(
  'explains disabled automatic startup for LIMINA_DAEMON=%s and NODE_OPTIONS=%s',
  async (preference, options, reason) => {
    const { root } = fixture();
    const result = await runLimina({
      args: ['daemon', 'status', '--json'],
      cwd: root,
      env: { ...environment, LIMINA_DAEMON: preference, NODE_OPTIONS: options },
      fixtureName: 'daemon',
    });
    expect(result.code, result.stderr).toBe(0);
    const state = JSON.parse(result.stdout);
    expect(state.running).toBe(false);
    expect(state.guidance).toContain(reason);
    expect(state.guidance).toContain('limina check');
    expect(readOwner(endpoint(root))).toBeUndefined();
  },
);

it('starts from a real client, hands off a valid binding on restart and leaves stopped workspaces alone', async () => {
  const { root, file, run, status } = fixture();
  for (const action of ['status', 'stop', 'restart']) {
    expect(JSON.parse(await run('daemon', action, '--json'))).toMatchObject({
      running: false,
      guidance: expect.stringContaining('limina check'),
    });
    expect(readOwner(endpoint(root))).toBeUndefined();
  }
  await execute(root, ['daemon', 'start'], 1);
  expect((await status()).running).toBe(false);
  await run('graph', 'check');
  const first = await status();
  expect(first.lastBatch).toMatchObject({ status: 'committed', full: 1 });
  const restarted = JSON.parse(await run('daemon', 'restart', '--json'));
  expect(restarted.pid).not.toBe(first.pid);
  expect(restarted.lastBatch).toMatchObject({ status: 'committed', full: 1 });
  expect(readFileSync(file('calls'), 'utf8')).toBe('graph\n');
  writeFileSync(file('limina.config.mjs'), 'export default {};');
  const rejected = await runLimina({
    args: ['daemon', 'restart', '--json'],
    cwd: root,
    env: environment,
    fixtureName: 'daemon',
  });
  expect(rejected.code).toBe(1);
  expect(JSON.parse(rejected.stderr)).toMatchObject({
    code: 'reload-required',
  });
  expect((await status()).pid).toBe(restarted.pid);
});

it('checks proof coverage again after a new unowned source appears in the same session', async () => {
  const { root, file, run, status } = fixture();
  await run('check');
  await run('check');
  const before = await status();
  mkdirSync(file('scripts'));
  writeFileSync(file('scripts', 'extra.ts'), 'export const extra = true;\n');
  const failed = await runLimina({
    cwd: root,
    args: ['proof', 'check'],
    env: environment,
    fixtureName: 'daemon-proof-coverage',
  });
  expect(failed.code).toBe(1);
  expect(failed.stderr + failed.stdout).toMatch(/scripts[\\/]extra\.ts/);
  rmSync(file('scripts', 'extra.ts'));
  await run('proof', 'check');
  const after = await status();
  expect(after.pid).toBe(before.pid);
  expect(after.requests).toBe(before.requests + 2);
});

it.each([
  ['graph', 'export', '--view', 'invalid'],
  ['checker', 'check', '--preset', 'tsc'],
  ['checker', 'check', 'tsconfig.json'],
  ['checker', 'build', '--preset', 'tsc'],
  ['checker', 'build', 'tsconfig.json', '--preset', 'invalid'],
])(
  'reports invalid %s %s arguments before daemon admission',
  async (...arguments_) => {
    const { root, run, status } = fixture();
    const reject = async () => {
      const result = await runLimina({
        args: arguments_,
        cwd: root,
        env: environment,
        fixtureName: 'daemon-arguments',
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(
        /Invalid .*--(view|preset)|does not accept|requires a config/u,
      );
    };
    await reject();
    expect((await status()).running).toBe(false);
    await run('graph', 'check');
    const first = await status();
    await reject();
    expect(await status()).toMatchObject({ pid: first.pid, requests: 1 });
  },
);

it('reserves terminal stdout for graph and management JSON without forcing startup', async () => {
  const { root, file } = fixture();
  const entry = terminalEntry(file('terminal.mjs'));
  const run = async (...arguments_: string[]) => {
    const result = await runLimina({
      cwd: root,
      entry,
      env: interactiveEnvironment,
      args: arguments_,
      fixtureName: 'machine-output',
    });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout;
  };
  const status = async () =>
    JSON.parse(await run('daemon', 'status', '--json'));
  expect(await status()).toMatchObject({ running: false });
  const graph = JSON.parse(await run('--mode', 'export', 'graph', 'export'));
  expect(graph).toHaveProperty('view');
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });
  expect(
    await run('graph', 'export', '--mode=export', '--output', 'graph.json'),
  ).toBe('');
  const exported = readFileSync(file('graph.json'), 'utf8');
  expect(JSON.parse(exported)).toEqual(graph);
  expect(await status()).toMatchObject({ pid: first.pid, requests: 2 });
});

it('renders Flow for the requesting terminal even when a pipe shares the daemon', async () => {
  const { root, file, status } = fixture();
  const terminal = terminalEntry(file('terminal.mjs'));
  const run = async (isTty: boolean, ...arguments_: string[]) => {
    const result = await runLimina({
      cwd: root,
      fixtureName: 'flow',
      args: arguments_,
      entry: isTty ? terminal : undefined,
      env: { ...environment, CI: '0', CODEX_CI: '0', TERM: 'xterm-256color' },
    });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout;
  };
  const graph = await run(true, 'graph', 'check');
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });
  expect(graph).toContain('┌  limina graph check');
  expect(graph).toContain('└  limina graph passed');
  expect(graph).toMatch(/graph check \([^)]+ total\)/u);
  expect(graph).toContain('Limina graph check summary');
  expect(graph).toContain('Daemon:');
  expect(graph).toContain('✓ source graph routes');
  const plain = await run(false, 'graph', 'check');
  expect(plain).toContain('[start] limina graph check');
  expect(plain).toContain('[pass] source graph routes');
  expect(plain).toContain('Limina graph check summary');
  expect(plain).not.toContain('┌');
  const check = await run(true, 'check');
  expect(check).toContain('┌  limina check');
  expect(check).toContain('└  limina check passed');
  expect(check).not.toContain('[start]');
  expect(await status()).toMatchObject({ pid: first.pid, requests: 3 });
});

it.each(['export.json', 'reports/graphs/export.json'])(
  'serializes competing clients and preserves a separate graph export destination %s',
  async (output) => {
    const { run, file, status } = fixture();
    await run('graph', 'prepare');
    const first = await status();
    const clients = [
      run('graph', 'export'),
      run('graph', 'export', '--output', file(output)),
      run('graph', 'check'),
    ] as const;
    let graph: string;
    try {
      [graph] = await Promise.all(clients);
    } catch (error) {
      // Let every CLI release its workspace before fixture teardown.
      await Promise.allSettled(clients);
      throw error;
    }
    const exported = readFileSync(file(output), 'utf8');
    expect(JSON.parse(graph)).toEqual(JSON.parse(exported));
    expect(await status()).toMatchObject({
      pid: first.pid,
      requests: 4,
      queued: 0,
      active: false,
    });
    await run('daemon', 'stop');
    expect(await status()).toMatchObject({
      running: false,
      lastExit: { reason: 'stop', pid: first.pid },
    });
  },
);

it('starts automatically even after a legacy RSS exit and reports memory without enforcing a cap', async () => {
  const { root, file, run, status } = fixture();
  writeFileSync(
    `${endpoint(root).file}.exit`,
    JSON.stringify({
      reason: 'memory',
      pid: process.pid,
      at: Date.now(),
      rss: 12 * 1024 ** 3,
    }),
  );
  await run('graph', 'prepare');
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(true);
  const started = await status();
  expect(started).toMatchObject({
    running: true,
    requests: 1,
    rss: expect.any(Number),
    memory: { heapUsed: expect.any(Number), external: expect.any(Number) },
  });
  expect(started.memory).not.toHaveProperty('hardLimit');
  await run('graph', 'check');
  expect(await status()).toMatchObject({ pid: started.pid, requests: 2 });
  expect(readFileSync(file('calls'), 'utf8')).toBe('graph\ngraph\n');
});

it('serves seven constrained tools over stdio and reuses the CLI workspace service', async () => {
  const { root, run, status } = fixture();
  await run('graph', 'prepare');
  const first = await status();
  const child = spawn(process.execPath, [liminaBinPath, 'mcp'], {
    cwd: root,
    env: { ...process.env, ...environment },
    stdio: 'pipe',
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let sequence = 0;
  const call = async (method: string, parameters: object) => {
    const id = ++sequence;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, params: parameters, id })}\n`,
    );
    const response = JSON.parse((await lines.next()).value);
    expect(response.id).toBe(id);
    return response;
  };
  try {
    await call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'integration', version: '1' },
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })}\n`,
    );
    const tools = (await call('tools/list', {})).result.tools;
    expect(
      tools
        .map((tool: { name: string }) => tool.name)
        .sort((a: string, b: string) => a.localeCompare(b)),
    ).toEqual([
      'limina_check',
      'limina_graph_check',
      'limina_graph_export',
      'limina_graph_prepare',
      'limina_issues',
      'limina_proof_check',
      'limina_source_check',
    ]);
    const rejected = await call('tools/call', {
      name: 'limina_graph_export',
      arguments: { output: 'forbidden.json' },
    });
    expect(Boolean(rejected.error || rejected.result?.isError)).toBe(true);
    const exported = await call('tools/call', {
      name: 'limina_graph_export',
      arguments: { view: 'source' },
    });
    expect(exported.result.structuredContent).toMatchObject({
      status: 'passed',
      graph: { rootDir: '.' },
    });
    expect(await status()).toMatchObject({ pid: first.pid, requests: 2 });
  } finally {
    child.stdin.end();
    await exited;
  }
});

async function runWithTestDaemon(
  root: string,
  arguments_: string[],
  options: { accepted?: boolean; interruptAt?: string },
) {
  const sent: Message[] = [];
  function reply(message: Message): Message | undefined {
    if (message.kind === options.interruptAt) {
      return { kind: 'workspace-changed', files: ['src/index.ts'] };
    }
    switch (message.kind) {
      case 'hello': {
        return options.accepted === false ? undefined : { kind: 'ready' };
      }
      case 'acquire': {
        return { kind: 'admitted', id: message.id };
      }
      case 'bind-workspace': {
        return {
          kind: 'workspace-bound',
          id: message.id,
          response: { configHash: message.request.configHash, reset: false },
        };
      }
      case 'validate-workspace': {
        return { kind: 'workspace-validated', id: message.id };
      }
      case 'end-command': {
        return { kind: 'command-ended', id: message.id };
      }
      default: {
        return undefined;
      }
    }
  }
  const server = createServer(async (socket) => {
    for await (const message of messages(socket)) {
      sent.push(message);
      const response = reply(message);
      if (!response) {
        socket.end();
        return;
      }
      send(socket, response);
    }
  });
  const location = endpoint(root);
  const token = newToken();
  try {
    server.listen(location.address(token));
    await once(server, 'listening');
    writeFileSync(location.file, JSON.stringify({ pid: process.pid, token }), {
      flag: 'wx',
      mode: 0o600,
    });
    const output = await runLimina({
      cwd: root,
      args: arguments_,
      env: environment,
      fixtureName: 'dispatch',
    });
    return { sent, output };
  } finally {
    rmSync(location.file, { force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it('records a rejected handshake even when local governance succeeds', async () => {
  const { root } = fixture();
  const directory = mkdtempSync(path.join(tmpdir(), 'limina-handshake-'));
  try {
    const { sent, output } = await runWithTestDaemon(
      root,
      ['proof', 'check', '--trace-incremental', '--profile-output', directory],
      { accepted: false },
    );
    expect(output.code, output.stderr).toBe(0);
    expect(sent.map((message) => message.kind)).toEqual(['hello']);
    const profile = await readAnalysisProfile(directory);
    expect(
      profileMetric(profile, 'daemon.fallback.handshake.disconnected'),
    ).toBe(1);
    expect(profile.incremental?.daemonStatus).toBe('not-requested');
    expect(
      profile.incremental?.local.events.map((row) => row.event),
    ).toContainEqual({
      kind: 'daemon-fallback',
      stage: 'handshake',
      code: 'disconnected',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  { args: ['check'], interruptAt: 'bind-workspace' },
  { args: ['graph', 'check'], interruptAt: 'request-governance-task' },
])(
  'ends $args without a local retry on a workspace edit at $interruptAt',
  async ({ args, interruptAt }) => {
    const { root, file } = fixture();
    const { sent, output } = await runWithTestDaemon(root, args, {
      interruptAt,
    });
    expect(output.code).toBe(1);
    expect(output.stderr).toContain('Governance aborted');
    expect(output.stderr).toContain('src/index.ts');
    expect(output.stdout).not.toMatch(
      /Standalone issue invocation|references are valid|LIMINA_GRAPH_/u,
    );
    expect(sent.map((message) => message.kind)).toEqual([
      'hello',
      'acquire',
      'bind-workspace',
      ...(args[0] === 'check' ? [] : ['request-governance-task']),
      'end-command',
    ]);
    expect(sent.at(-1)).toMatchObject({
      kind: 'end-command',
      published: false,
    });
    expect(existsSync(file('.limina', 'check', 'last-run.json'))).toBe(false);
    const latest = file('.limina', 'check', 'latest-attempt.json');
    if (args[0] === 'check') {
      const { attemptId } = JSON.parse(readFileSync(latest, 'utf8'));
      const status = file(
        '.limina',
        'check',
        'attempts',
        attemptId,
        'status.json',
      );
      expect(JSON.parse(readFileSync(status, 'utf8'))).toMatchObject({
        status: 'aborted',
        inventoryPublished: false,
        sequence: 1,
      });
    } else {
      expect(existsSync(latest)).toBe(false);
    }
  },
);

it.each([
  { accepted: false, args: ['graph', 'prepare'] },
  { accepted: true, args: ['graph', 'prepare'] },
  { accepted: true, args: ['check', 'compile', '--force'] },
])(
  'falls back safely in foreground when pure-compute daemon disconnects ($args, accepted=$accepted)',
  async ({ accepted, args }) => {
    const { root, file } = fixture();
    if (args[0] === 'check') {
      writeFileSync(
        file('limina.config.mjs'),
        `import { appendFileSync } from 'node:fs';
         export default ({command}) => {
           appendFileSync('calls', command + '\\n');
           return { pipelines: { compile: ['checker:build'] } };
         };`,
      );
    }
    const { sent, output } = await runWithTestDaemon(root, args, { accepted });
    expect(sent.map((message) => message.kind)).toEqual(
      accepted
        ? args[0] === 'check'
          ? [
              'hello',
              'acquire',
              'bind-workspace',
              'validate-workspace',
              'prepare',
            ]
          : ['hello', 'acquire', 'bind-workspace', 'prepare']
        : ['hello'],
    );
    expect(output.code, output.stderr + output.stdout).toBe(0);
    expect(existsSync(file('.limina', 'manifest.json'))).toBe(true);
    expect(readFileSync(file('calls'), 'utf8')).toBe(`${args[0]}\n`);
    if (args[0] !== 'check') {
      return;
    }

    const preparation = sent.find(
      (message) => message.kind === 'prepare',
    )?.request;
    expect(preparation).not.toHaveProperty('command');
    expect(preparation).toMatchObject({
      force: true,
      subscriptionCapabilities: ['checker:build'],
    });
    expect(output.stdout).toContain('limina check compile passed');
  },
);

it.each(['file', 'directory'] as const)(
  'retries a broken %s link after a new directory and then its last missing file arrive',
  async (kind) => {
    const { file, run, status } = fixture();
    const isFile = kind === 'file';
    const link = isFile ? file('src', 'index.ts') : file('src');
    const old = file(isFile ? 'payload.data' : 'previous');
    const type = isFile ? 'file' : 'junction';
    const parent = isFile ? file('next') : file('next', 'sub', 'inner');
    const target = isFile
      ? file('next', 'payload.data')
      : file('next', 'sub', 'inner', 'index.ts');
    renameSync(link, old);
    symlinkSync(old, link, type);
    writeFileSync(
      file('tsconfig.json'),
      JSON.stringify({
        compilerOptions: { module: 'NodeNext', types: [], lib: ['es5'] },
        files: ['src/index.ts'],
      }),
    );
    // A physical .ts in the directory fixture is not owned under that
    // spelling. Run Source alone there so Proof can keep its own semantics.
    if (isFile) await run('check', '--trace-incremental');
    else await run('source', 'check', '--trace-incremental');
    const first = await status();
    const manifest = file('.limina', 'manifest.json');
    const before = isFile ? statSync(manifest).mtimeMs : undefined;
    const until = async (
      previousVersion: number,
      expected: 'committed' | 'failed',
    ) =>
      vi.waitFor(
        async () => {
          const current = await status();
          expect(current.pid).toBe(first.pid);
          expect(current.journal.version).toBeGreaterThan(previousVersion);
          expect(current.prewarm.active).toBe(false);
          expect(current.lastBatch).toMatchObject({
            status: expected,
            version: current.journal.version,
          });
          expect(current.prewarm.consumedThrough).toBe(
            expected === 'failed'
              ? first.prewarm.consumedThrough
              : current.journal.version,
          );
          return current.journal.version as number;
        },
        { timeout: 15_000, interval: 100 },
      );

    rmSync(link);
    symlinkSync(isFile ? target : parent, link, type);
    const broken = await until(first.journal.version, 'failed');
    if (isFile) mkdirSync(parent);
    else {
      // Inotify can cover the arriving tree root but miss its descendants.
      mkdirSync(file('.limina', 'incoming', 'sub', 'inner'), {
        recursive: true,
      });
      renameSync(file('.limina', 'incoming'), file('next'));
    }
    const empty = await until(broken, 'failed');
    writeFileSync(target, 'export const restored = true;');
    const restored = await until(empty, 'committed');
    if (isFile) expect(statSync(manifest).mtimeMs).toBe(before);
    expect(readFileSync(file('calls'), 'utf8').trim()).toBe(
      isFile ? 'check' : 'source',
    );

    const output = file('.limina', 'profiles', 'recovery');
    await run(
      'source',
      'check',
      '--trace-incremental',
      '--profile-output',
      output,
    );
    const profile = await readAnalysisProfile(output);
    const trace = profile.incremental!.daemon!;
    expect(trace.omitted).toBe(0);
    const start = trace.events.find(
      ({ event }) => event.kind === 'batch-start' && event.version === restored,
    );
    expect(start?.event).toMatchObject({
      trigger: 'background',
      files: expect.arrayContaining(['src/index.ts']),
      contentOnly: false,
    });
    const end = trace.events.find(
      ({ batch, event }) =>
        batch === start!.batch && event.kind === 'batch-end',
    );
    expect(end?.event).toMatchObject({
      status: 'committed',
      consumedThrough: restored,
    });
    expect(end!.seq).toBeLessThan(
      trace.events.find(({ event }) => event.kind === 'command-admitted')!.seq,
    );
  },
);

it.each([false, true])(
  'prewarms after edits without writing outputs and reuses the prepared snapshot and facts (trace=%s)',
  async (isTraced) => {
    const { root, file } = fixture();
    const prewarmEnvironment = {
      ...environment,
      LIMINA_DAEMON_PREWARM_DEBOUNCE_MS: '50',
    };
    const runPrewarm = async (...arguments_: string[]) => {
      const result = await runLimina({
        cwd: root,
        args: arguments_,
        env: prewarmEnvironment,
        fixtureName: 'daemon-prewarm',
      });
      expect(result.code, result.stderr + result.stdout).toBe(0);
      return result.stdout;
    };
    const getStatus = async () =>
      JSON.parse(await runPrewarm('daemon', 'status', '--json'));

    const flags = isTraced ? ['--trace-incremental'] : [];
    await runPrewarm('check', ...flags);
    const baseline = await getStatus();
    const manifestPath = file('.limina', 'manifest.json');
    const manifestBefore = readFileSync(manifestPath, 'utf8');
    const mtimeBefore = statSync(manifestPath).mtimeMs;

    // Truncation and writing can arrive as separate watcher updates. This
    // case requires the very first batch for a single edit to commit.
    const source = file('src', 'index.ts');
    const edit = 'export const value: number = 99;';
    expect(statSync(source).size).toBe(Buffer.byteLength(edit));
    writeFileSync(source, edit, { flag: 'r+' });
    expect(readFileSync(source, 'utf8')).toBe(edit);

    let current = await getStatus();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (
        current.prewarm?.completed > baseline.prewarm.completed &&
        !current.prewarm.active
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      current = await getStatus();
    }
    expect(current.prewarm).toMatchObject({
      enabled: true,
    });
    expect(current.prewarm.completed).toBeGreaterThan(
      baseline.prewarm.completed,
    );
    expect(current.activeHandles).toBe(0);
    // Background prewarm must never mutate workspace outputs or re-evaluate user config JS.
    expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
    expect(statSync(manifestPath).mtimeMs).toBe(mtimeBefore);
    expect(readFileSync(file('calls'), 'utf8').trim().split('\n')).toEqual([
      'check',
    ]);

    const output = mkdtempSync(path.join(tmpdir(), 'limina-prewarm-profile-'));
    const report = createFixturePathResolver(output);
    try {
      await runPrewarm(
        'source',
        'check',
        ...flags,
        '--profile-output',
        report('prewarm-hit'),
      );
      const profile = await readAnalysisProfile(report('prewarm-hit'));
      // A full prewarm delivers the already prepared read-only snapshot and its
      // project facts directly, without reopening a session candidate.
      expect(profileMetric(profile, 'daemon.prepare.reused')).toBe(1);
      expect(profileMetric(profile, 'governance.source.facts.adopted')).toBe(1);
      expect(profileMetric(profile, 'governance.source.facts.collected')).toBe(
        0,
      );
      if (isTraced) {
        const stream = profile.incremental?.daemon;
        expect(stream?.omitted).toBe(0);
        const rows = stream!.events;
        const start = rows.find((row) => row.event.kind === 'batch-start');
        expect(start?.event).toMatchObject({
          trigger: 'background',
          files: ['src/index.ts'],
        });
        const end = rows.find(
          (row) => row.batch === start?.batch && row.event.kind === 'batch-end',
        );
        expect(end?.event, JSON.stringify(stream)).toMatchObject({
          status: 'committed',
          summary: { incremental: 1 },
        });
        expect(end!.seq).toBeLessThan(
          rows.find((row) => row.event.kind === 'command-admitted')!.seq,
        );
        expect(
          rows.find((row) => row.event.kind === 'batch-consumed')?.event,
        ).toMatchObject({ producer: start!.batch, batchesRun: 0 });
        expect(
          rows.find((row) => row.event.kind === 'workspace-bound')?.event,
        ).toMatchObject({ mode: 'prewarm' });
        const summary = profile.incremental!.local.events.find(
          (row) => row.event.kind === 'client-summary',
        )?.event;
        if (summary?.kind !== 'client-summary')
          throw new Error('missing transport summary');
        expect(summary.mode).toBe('prewarm');
        expect(summary.ipcBytes).toBeGreaterThan(0);
        const calls = profile.metrics
          .filter(
            (metric) =>
              metric.scope[0] === 'invocation' &&
              metric.key.startsWith('daemon.ipc.') &&
              metric.key.endsWith('.success'),
          )
          .reduce((total, metric) => total + metric.value, 0);
        expect(profileMetric(profile, 'daemon.ipc.end-command.success')).toBe(
          1,
        );
        expect(summary.ipcCalls).toBe(calls - 1);
      } else {
        expect(profile.incremental).toBeUndefined();
      }
      const after = await getStatus();
      expect(after.activeHandles).toBe(0);
      expect(after.cache.hits).toBeGreaterThan(current.cache.hits);
      expect(readFileSync(file('calls'), 'utf8').trim().split('\n')).toEqual([
        'check',
        'source',
      ]);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  },
);

it('starts a new trace after an ordinary profiled command', async () => {
  const { root } = fixture();
  const output = mkdtempSync(path.join(tmpdir(), 'limina-trace-gap-'));
  const capture = async (id: string, isTraced: boolean) => {
    const directory = path.join(output, id);
    await execute(root, [
      'proof',
      'check',
      isTraced ? '--trace-incremental' : '--profile',
      '--profile-output',
      directory,
    ]);
    return (await readAnalysisProfile(directory)).incremental;
  };
  try {
    const before = await capture('first', true);
    expect(before?.daemonStatus).toBe('received');
    expect(await capture('ordinary', false)).toBeUndefined();
    const after = await capture('next', true);
    expect(after?.daemonStatus).toBe('received');
    expect(after?.daemon?.id).not.toBe(before?.daemon?.id);
    expect(after?.daemon?.events[0]).toMatchObject({
      seq: 1,
      event: { kind: 'command-admitted', history: 'start' },
    });
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'retains direct Proof inputs across policy edits and failed coverage (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    function policy(glob: string, reason: string) {
      const proof = {
        requireAncestorEntry: true,
        allowlist: [{ glob, reason }],
      };
      writeFileSync(
        file('limina.config.mjs'),
        `export default ${JSON.stringify({ proof })};`,
      );
    }
    policy('standalone.ts', 'script');
    writeFileSync(file('standalone.ts'), 'export {};');
    const first = await run('cold', 'proof');
    expect(first('required')).toBe(2);
    expect(first('allowlist.checked')).toBe(1);
    expect(first('ancestor-entry.checked')).toBe(1);

    policy('standalone.ts', 'explanation only');
    const reason = await run('reason', 'proof');
    expect(reason('membership.compared')).toBe(0);
    expect(reason('membership.configs')).toBe(0);
    expect(reason('allowlist.checked')).toBe(0);
    expect(reason('ancestor-entry.checked')).toBe(0);
    const profile = await readAnalysisProfile(
      file('.limina', 'profiles', 'reason'),
    );
    expect(profileMetric(profile, 'source-config.live-parse.calls')).toBe(0);
    if (isDaemonEnabled) {
      expect(
        profileMetric(profile, 'workspace.descriptor.source-candidates-reused'),
      ).toBeGreaterThan(0);
    }

    const gap = 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE';
    writeFileSync(file('missing.ts'), 'export {};');
    const extra = await run('extra', 'proof', gap);
    expect(extra('membership.compared')).toBe(1);
    expect(extra('allowlist.checked')).toBe(1);
    const repeated = await run('repeat', 'proof', gap);
    expect(repeated('membership.compared')).toBe(0);
    expect(repeated('allowlist.checked')).toBe(1);
    expect(repeated('ancestor-entry.checked')).toBe(0);

    policy('*.ts', 'root scripts');
    const broader = await run('broader', 'proof');
    expect(broader('membership.compared')).toBe(0);
    expect(broader('allowlist.checked')).toBe(2);
    expect(broader('ancestor-entry.checked')).toBe(0);

    // A concurrent selector edit still has to revive a newly uncovered file.
    policy('*.ts', 'updated');
    writeFileSync(
      file('tsconfig.json'),
      JSON.stringify({
        compilerOptions: { types: [] },
        files: ['standalone.ts'],
      }),
    );
    const selector = await run('selector', 'proof', gap);
    expect(selector('required')).toBe(3);
    expect(selector('covered')).toBe(1);
    expect(selector('membership.compared')).toBe(2);
    expect(selector('allowlist.checked')).toBe(1);
    expect(selector('ancestor-entry.checked')).toBe(1);
  },
);

it.each([false, true])(
  'checks ancestor reachability for extended members without reopening Proof coverage (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    rmSync(file('tsconfig.json'));
    mkdirSync(file('app'));
    writeFileSync(
      file('limina.config.mjs'),
      'export default {proof:{requireAncestorEntry:true}};',
    );
    writeFileSync(
      file('app', 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          allowJs: true,
          types: [],
          strict: true,
          module: 'NodeNext',
        },
        include: ['*.ts', '../src/*.js'],
      }),
    );
    rmSync(file('src', 'index.ts'));
    writeFileSync(file('app', 'index.ts'), 'export const value = 1;');
    const cold = await run('cold', 'proof');
    expect(cold('required')).toBe(1);
    expect(cold('covered')).toBe(1);
    writeFileSync(file('app', 'index.ts'), 'export const value = 42;');
    const body = await run('body', 'proof');
    expect(body('coverage.reused')).toBe(1);
    expect(body('ancestor-entry.checked')).toBe(0);
    const bodyProfile = await readAnalysisProfile(
      file('.limina', 'profiles', 'body'),
    );
    if (isDaemonEnabled) {
      expect(
        profileMetric(bodyProfile, 'workspace.descriptor.directories'),
      ).toBe(0);
      expect(profileMetric(bodyProfile, 'source-config.live-parse.calls')).toBe(
        0,
      );
    }
    const script = file('src', 'tool.js');
    writeFileSync(script, 'export const tool = 2;');
    const extended = await run(
      'extended',
      'proof',
      'LIMINA_PROOF_ANCESTOR_ENTRY_MISSING',
    );
    expect(extended('coverage.reused')).toBe(1);
    expect(extended('ancestor-entry.checked')).toBe(1);
    expect(extended('required')).toBe(1);
    writeFileSync(
      file('tsconfig.json'),
      JSON.stringify({ files: [], references: [{ path: './app' }] }),
    );
    const covered = await run('root-entry', 'proof');
    expect(covered('ancestor-entry.checked')).toBe(1);
    writeFileSync(file('missing.ts'), 'export const missed = 3;');
    const missing = await run(
      'gap',
      'proof',
      'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
    );
    expect(missing('required')).toBe(2);
    expect(missing('ancestor-entry.checked')).toBe(0);
  },
);

it('retires a deleted Proof gap without rejecting its now unused exception', async () => {
  const { root, file, run } = fixture();
  const extra = file('extra.ts');
  writeFileSync(extra, 'export const extra=1;\n');
  writeFileSync(
    file('limina.config.mjs'),
    "export default {proof:{allowlist:[{file:'extra.ts',reason:'tooling'}]}};\n",
  );
  await run('proof', 'check');
  rmSync(extra);
  const output = file('.limina', 'profiles', 'removed');
  await execute(root, ['proof', 'check', '--profile-output', output]);
  const profile = await readAnalysisProfile(output);
  expect(profileMetric(profile, 'governance.proof.allowlist.checked')).toBe(0);
  expect(profileMetric(profile, 'governance.proof.source-coverage.hit')).toBe(
    0,
  );
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    0,
  );
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  writeFileSync(extra, 'export const extra=2;\n');
  await run('proof', 'check');
});

function linkFramework(
  file: ReturnType<typeof createFixturePathResolver>,
  name: string,
  installed = name,
) {
  const manifest = createRequire(import.meta.url).resolve(
    `${installed}/package.json`,
  );
  symlinkSync(path.dirname(manifest), file('node_modules', name), 'junction');
}

it.each(['standalone', 'daemon'])(
  'refreshes Vue plugin imports and declarations when only the caller thread changes (%s)',
  async (mode) => {
    const { root, file, status, run } = fixture();
    linkFramework(file, 'vue');
    linkFramework(file, 'vue-tsc');
    const manifest = JSON.parse(readFileSync(file('package.json'), 'utf8'));
    writeFileSync(
      file('package.json'),
      JSON.stringify({
        ...manifest,
        dependencies: { vue: '^3.0.0' },
      }),
    );
    const component =
      '<script setup lang="ts">\nimport "./index.js";\n</script>\n<template>Hello</template>\n';
    writeFileSync(file('src', 'App.vue'), component);
    writeFileSync(
      file('plugin.cjs'),
      `
    const { parse } = require('vue/compiler-sfc');
    module.exports = () => ({
      version: 2.2,
      order: -100,
      parseSFC2(filename, language, content) {
        if (language !== 'vue') return;
        const input = process.env.CODEX_THREAD_ID === 'changed'
          ? content.replace('./index.js', 'typescript')
          : content;
        return parse(input, { filename });
      }
    });`,
    );
    writeFileSync(
      file('tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          module: 'ESNext',
          moduleResolution: 'Bundler',
          lib: ['ES2022', 'DOM'],
        },
        include: ['src/**/*'],
        vueCompilerOptions: { plugins: [file('plugin.cjs')] },
      }),
    );
    writeFileSync(
      file('limina.config.mjs'),
      "export default { regions: { checkers: { 'vue-tsc': { include: ['tsconfig.json'] } } } };",
    );
    const check = async (thread: string) => {
      const result = await runLimina({
        cwd: root,
        args: ['check'],
        fixtureName: 'vue-caller',
        env: {
          ...environment,
          CODEX_THREAD_ID: thread,
          LIMINA_DAEMON: mode === 'daemon' ? 'true' : 'false',
        },
      });
      const isChanged = thread === 'changed';
      expect(result.code, result.stderr + result.stdout).toBe(
        isChanged ? 1 : 0,
      );
      expect(
        JSON.parse(await run('check', '--issues', '--format', 'json')),
      ).toMatchObject({
        status: 'completed',
        run: { result: isChanged ? 'failed' : 'passed' },
        issues: isChanged
          ? [
              {
                code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
                filePath: 'src/App.vue',
              },
            ]
          : [],
      });
      expect(readFileSync(file('src', 'App.vue'), 'utf8')).toBe(component);
      const declaration = readFileSync(
        file(
          '.limina',
          'dts',
          'checkers',
          'vue-tsc',
          'tsconfig.json',
          'App.vue.d.ts',
        ),
        'utf8',
      );
      expect(declaration.split(/\r?\n/u, 1)[0]).toBe(
        isChanged ? 'import "typescript";' : 'import "./index.js";',
      );
      return status();
    };
    const first = await check('clean');
    if (mode === 'standalone') {
      expect(first.running).toBe(false);
      expect((await check('changed')).running).toBe(false);
      expect((await check('clean')).running).toBe(false);
      return;
    }
    expect(first).toMatchObject({ running: true, requests: 1 });
    expect(await check('changed')).toMatchObject({
      pid: first.pid,
      requests: 2,
    });
    expect(await check('clean')).toMatchObject({ pid: first.pid, requests: 3 });
  },
);

it.each(['tsc', 'svelte-check', 'vue-tsc'])(
  'reuses the service across tool calls without reusing the caller environment for %s',
  async (checker) => {
    const { root, file, status } = fixture();
    const log =
      "require('node:fs').appendFileSync('framework', process.env.CODEX_TOOL_CALL_ID + '\\n');";
    const compilerOptions = {
      types: [],
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2022', 'DOM'],
    };
    if (checker === 'svelte-check') {
      linkFramework(file, 'svelte', 'svelte-v4-min');
      linkFramework(file, 'svelte-check', 'svelte-check-v4-min');
      linkFramework(file, 'svelte2tsx');
      writeFileSync(file('svelte.config.cjs'), `${log} module.exports = {};`);
      writeFileSync(file('src', 'App.svelte'), '<p>Hello</p>');
    } else if (checker === 'vue-tsc') {
      linkFramework(file, 'vue');
      linkFramework(file, 'vue-tsc');
      writeFileSync(file('src', 'App.vue'), '<template>Hello</template>');
      writeFileSync(
        file('plugin.cjs'),
        `${log} module.exports = () => ({ version: 2.1 });`,
      );
      writeFileSync(
        file('base.json'),
        JSON.stringify({
          vueCompilerOptions: { plugins: [file('plugin.cjs')] },
        }),
      );
    }
    writeFileSync(
      file('tsconfig.json'),
      JSON.stringify({
        compilerOptions,
        extends: checker === 'vue-tsc' ? './base.json' : undefined,
        include: ['src/**/*'],
      }),
    );
    writeFileSync(
      file('limina.config.mjs'),
      `import { appendFileSync } from 'node:fs';
       export default () => {
         appendFileSync('calls', process.env.CODEX_TOOL_CALL_ID + '\\n');
         return { regions: { checkers: { '${checker}': { include: ['tsconfig.json'] } } } };
       };`,
    );
    const check = async (id: string) => {
      const result = await runLimina({
        cwd: root,
        fixtureName: 'tool-call',
        args: [
          'graph',
          'check',
          ...(id === 'second' && checker === 'tsc' ? ['--profile'] : []),
        ],
        env: { ...environment, CODEX_TOOL_CALL_ID: id },
      });
      expect(result.code, result.stderr + result.stdout).toBe(0);
      return status();
    };
    const first = await check('first');
    expect(first).toMatchObject({ running: true, requests: 1 });
    if (checker !== 'tsc') {
      expect(readFileSync(file('framework'), 'utf8')).toContain('first\n');
      writeFileSync(file('framework'), '');
    }
    expect(await check('second')).toMatchObject({
      pid: first.pid,
      requests: 2,
    });
    expect(readFileSync(file('calls'), 'utf8')).toBe('first\nsecond\n');
    if (checker === 'tsc') {
      const profile = await readAnalysisProfile(file('.limina', 'profiles'));
      expect(
        profileMetric(profile, 'daemon.ipc.governance-task-skip.frames'),
      ).toBe(3);
      expect(profileMetric(profile, 'daemon.ipc.prepared.frames')).toBe(0);
    } else {
      expect(readFileSync(file('framework'), 'utf8')).toMatch(
        /^(?:second\n)+$/u,
      );
    }
  },
);

it('starts a compatible runtime on the first request after the environment changes', async () => {
  const { root, run, status } = fixture();
  await run('graph', 'check');
  const first = await status();
  const changed = await runLimina({
    cwd: root,
    fixtureName: 'changed-runtime',
    args: ['graph', 'check'],
    env: { ...environment, NODE_ENV: 'changed' },
  });
  expect(changed.code, changed.stderr).toBe(0);
  const second = await status();
  expect(second).toMatchObject({ running: true, requests: 1 });
  expect(second.pid).not.toBe(first.pid);
  expect(second.lastExit).toMatchObject({
    reason: 'incompatible',
    trigger: 'env',
    pid: first.pid,
  });
});

it('reuses the daemon across unrelated session env vars and config-only edits, while restarting when runtime env also changes', async () => {
  const { root, file, status } = fixture();
  const runWith = async (
    arguments_: string[],
    patch: NodeJS.ProcessEnv = {},
  ) => {
    const result = await runLimina({
      cwd: root,
      fixtureName: 'daemon-lifecycle-reuse',
      args: arguments_,
      // Exercise foreground rebinding. An idle prewarm can observe the same
      // config edit first and legitimately stop the service before admission.
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false', ...patch },
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
  };
  writeFileSync(
    file('limina.config.mjs'),
    "import { flag } from './config-flag.mjs'; export default { source: { knip: flag } };\n",
  );
  writeFileSync(file('config-flag.mjs'), 'export const flag = false;\n');

  await runWith(['graph', 'check'], {
    CODEX_TOOL_INPUT: 'first',
    TERM_SESSION_ID: 'term-a',
  });
  const first = await status();
  expect(first).toMatchObject({
    running: true,
    requests: 1,
    configResets: 0,
    prewarm: { enabled: false },
  });

  // Unrelated terminal/agent variables must reuse the same daemon PID.
  await runWith(['graph', 'check'], {
    CODEX_TOOL_INPUT: 'second',
    TERM_SESSION_ID: 'term-b',
  });
  expect(await status()).toMatchObject({
    running: true,
    pid: first.pid,
    requests: 2,
    configResets: 0,
  });

  // Modifying an imported config dependency with an immediate foreground run
  // discards prior parsed state in place without restarting the daemon process.
  writeFileSync(file('config-flag.mjs'), 'export const flag = true;\n');
  await runWith(['graph', 'check']);
  const afterConfig = await status();
  expect(afterConfig).toMatchObject({
    running: true,
    pid: first.pid,
    requests: 3,
    configResets: 1,
  });

  // Changing both config and a semantic runtime env var restarts the daemon.
  writeFileSync(file('config-flag.mjs'), 'export const flag = false;\n');
  await runWith(['graph', 'check'], { NODE_ENV: 'both-changed' });
  const afterBoth = await status();
  expect(afterBoth.running).toBe(true);
  expect(afterBoth.pid).not.toBe(first.pid);
  expect(afterBoth.lastExit).toMatchObject({
    reason: 'incompatible',
    trigger: 'env',
    pid: first.pid,
  });
});

it('stops an idle daemon without restarting on config drift and on idle timeout', async () => {
  const { root, file, status } = fixture();
  const location = endpoint(root);
  const waitForRelease = async (phase: 'config' | 'idle') => {
    let owner = readOwner(location);
    process.stderr.write(
      `Daemon ${phase} release: ${owner ? `waiting for PID ${owner.pid}` : 'already released'}\n`,
    );
    while (owner) {
      // An exited server cannot release its record. Re-read after the PID
      // probe to distinguish a stale record from a concurrent clean exit.
      if (
        hasExited(owner.pid) &&
        readOwner(location)?.revision === owner.revision
      ) {
        throw new Error(
          `Daemon ${phase}: PID ${owner.pid} exited without releasing ownership.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      owner = readOwner(location);
    }
    process.stderr.write(`Daemon ${phase} released, checking exit record\n`);
  };
  writeFileSync(
    file('limina.config.mjs'),
    "import { flag } from './config-flag.mjs'; export default { source: { knip: flag } };\n",
  );
  writeFileSync(file('config-flag.mjs'), 'export const flag = false;\n');

  const firstRun = await runLimina({
    cwd: root,
    fixtureName: 'daemon-idle-config',
    args: ['graph', 'check'],
    env: {
      ...environment,
      LIMINA_DAEMON_IDLE_CHECK_MS: '100',
      LIMINA_DAEMON_IDLE_TIMEOUT_MS: '600000',
    },
  });
  expect(firstRun.code, firstRun.stderr + firstRun.stdout).toBe(0);
  process.stderr.write('Daemon config check finished, reading status\n');
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });

  writeFileSync(file('config-flag.mjs'), 'export const flag = true;\n');
  await waitForRelease('config');
  const stopped = await status();
  expect(stopped).toMatchObject({
    running: false,
    lastExit: {
      reason: 'incompatible',
      trigger: 'config',
      pid: first.pid,
    },
  });

  // Confirm idle timeout exits with reason "idle" and omits trigger.
  process.stderr.write('Daemon config drift verified, starting idle check\n');
  const secondRun = await runLimina({
    cwd: root,
    fixtureName: 'daemon-idle-timeout',
    args: ['graph', 'check'],
    env: {
      ...environment,
      LIMINA_DAEMON_IDLE_CHECK_MS: '60000',
      LIMINA_DAEMON_IDLE_TIMEOUT_MS: '200',
    },
  });
  expect(secondRun.code, secondRun.stderr + secondRun.stdout).toBe(0);
  await waitForRelease('idle');
  const idleStopped = await status();
  expect(idleStopped.running).toBe(false);
  expect(idleStopped.lastExit).toMatchObject({ reason: 'idle' });
  expect(idleStopped.lastExit).not.toHaveProperty('trigger');
  process.stderr.write('Daemon idle exit verified, finishing fixture\n');
});

it('starts on the first local command and respects CI and explicit opt-out', async () => {
  const { root, status } = fixture();
  const local = {
    CI: '0',
    CODEX_CI: '0',
    NODE_OPTIONS: '',
    LIMINA_DAEMON: undefined,
  };
  const processCommand = async (
    arguments_: string[],
    environment_: NodeJS.ProcessEnv,
  ) => {
    const result = await runLimina({
      cwd: root,
      fixtureName: 'policy',
      args: arguments_,
      env: environment_,
    });
    expect(result.code, result.stderr).toBe(0);
  };
  await processCommand(['graph', 'check'], { ...local, CI: 'true' });
  expect(await status()).toMatchObject({ running: false });
  await processCommand(['graph', 'export'], { ...local, CODEX_CI: '1' });
  expect(await status()).toMatchObject({ running: false });
  await processCommand(['graph', 'check'], local);
  const started = await status();
  expect(started).toMatchObject({ running: true, requests: 1 });
  await processCommand(['graph', 'export'], {
    ...local,
    LIMINA_DAEMON: 'auto',
  });
  await processCommand(['graph', 'check'], { ...local, CI: '1' });
  await processCommand(['graph', 'check'], {
    ...local,
    LIMINA_DAEMON: 'false',
  });
  expect(await status()).toMatchObject({ pid: started.pid, requests: 2 });
});

it('persists daemon telemetry in last-run.json and renders overview and verbose breakdown across cold, incremental, and warm checks', async () => {
  const { file, run } = fixture();
  const cold = await run('check');
  expect(cold).toMatch(/Daemon: started \(.+\) · init /u);
  expect(cold).toContain('IPC ');
  expect(cold).not.toContain('lifecycle:');
  expect(cold).not.toContain('· daemon:');

  const coldSnapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  ) as {
    version: number;
    run: {
      daemon?: {
        analysisMode: string;
        ipcCalls: number;
        ipcBytes: number;
        spawned: boolean;
        spawnDurationMs?: number;
      };
      tasks: {
        issueTask: string;
        daemon?: { calls: number; bytes: number };
      }[];
    };
  };
  expect(coldSnapshot.version).toBe(12);
  expect(coldSnapshot.run.daemon).toMatchObject({
    analysisMode: 'cold',
    spawned: true,
  });
  expect(coldSnapshot.run.daemon!.spawnDurationMs).toBeGreaterThanOrEqual(0);
  expect(coldSnapshot.run.daemon!.ipcCalls).toBeGreaterThan(0);
  expect(coldSnapshot.run.daemon!.ipcBytes).toBeGreaterThan(0);
  expect(
    coldSnapshot.run.tasks.some(
      (task) =>
        task.issueTask === 'source:check' && (task.daemon?.calls ?? 0) > 0,
    ),
  ).toBe(true);

  writeFileSync(file('src', 'index.ts'), 'export const value: number = 24;\n');
  const updated = await run('check', '--verbose');
  expect(updated).toMatch(/Daemon: (?:incremental|prewarm hit) /u);
  expect(updated).toContain('lifecycle:');
  expect(updated).toContain('transport:');
  expect(updated).toContain('· daemon:');

  const queried = await run('check', '--issues', '--format', 'json');
  const queriedPayload = JSON.parse(queried) as {
    version: number;
    run: typeof coldSnapshot.run;
  };
  expect(queriedPayload.version).toBe(12);
  expect(queriedPayload.run.daemon?.spawned).toBe(false);
  expect(['incremental', 'prewarm']).toContain(
    queriedPayload.run.daemon?.analysisMode,
  );
  expect(
    queriedPayload.run.tasks.some(
      (task) =>
        task.issueTask === 'graph:check' && (task.daemon?.calls ?? 0) > 0,
    ),
  ).toBe(true);

  const warm = await run('check');
  expect(warm).toMatch(/Daemon: warm hit \(/u);
  const warmSnapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  ) as typeof coldSnapshot;
  expect(warmSnapshot.run.daemon).toMatchObject({
    analysisMode: 'warm',
    spawned: false,
  });
});
