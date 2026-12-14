import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, it } from 'vitest';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import { endpoint, newToken } from '../../src/daemon/endpoint';
import { messages, send } from '../../src/daemon/protocol';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import { liminaBinPath, runLimina } from '../helpers/run-limina';

const environment = {
  CI: 'true',
  FORCE_COLOR: '0',
  LIMINA_DAEMON: 'true',
  NODE_OPTIONS: '',
};
const roots: string[] = [];
async function execute(cwd: string, arguments_: string[], code = 0) {
  const result = await runLimina({
    cwd,
    args: arguments_,
    env: environment,
    fixtureName: 'daemon',
  });
  expect(result.code, result.stderr + result.stdout).toBe(code);
  return result.stdout;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    try {
      await execute(root, ['daemon', 'stop']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function fixture() {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-session-'));
  const root = realpathSync.native(temporary);
  const file = createFixturePathResolver(root);
  roots.push(root);
  mkdirSync(file('node_modules'));
  const manifest = createRequire(import.meta.url).resolve(
    'typescript/package.json',
  );
  symlinkSync(
    path.dirname(manifest),
    file('node_modules', 'typescript'),
    'junction',
  );
  mkdirSync(file('src'));
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 12;');
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'session',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
      },
      include: ['src/**/*.ts'],
    }),
  );
  writeFileSync(
    file('limina.config.mjs'),
    "import {appendFileSync} from 'node:fs'; export default ({command})=>{appendFileSync('calls',command+'\\n');return {}};",
  );
  const run = (...arguments_: string[]) => execute(root, arguments_);
  const status = async () =>
    JSON.parse(await run('daemon', 'status', '--json'));
  return { root, file, run, status };
}

it('checks every revision in one server, with fresh config and independent issue publication', async () => {
  const { root, run, file, status } = fixture();
  expect(await status()).toMatchObject({ running: false });
  await run('check');
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });
  await run('check', '--profile');
  const profile = await readAnalysisProfile(file('.limina', 'profiles'));
  expect(profileMetric(profile, 'daemon.restored-blocks')).toBeGreaterThan(0);
  expect(profileMetric(profile, 'daemon.decoded-blocks')).toBe(0);
  expect(profileMetric(profile, 'snapshot.schema')).toBe(0);
  expect(profileMetric(profile, 'snapshot.reused-structure')).toBeGreaterThan(
    0,
  );
  expect(profileMetric(profile, 'daemon.connect')).toBeGreaterThan(0);
  await run('graph', 'check');
  expect(profile.metrics.map((metric) => metric.key)).toEqual(
    expect.arrayContaining([
      'daemon.memory-restore',
      'preflight.input-validation',
      'snapshot.read-block.elapsed-sum',
      'snapshot.validate-pages',
      'snapshot.verify-digest',
      'snapshot.observe-inputs',
      'snapshot.invalidation',
    ]),
  );
  writeFileSync(file('src', 'index.ts'), "export const value: number = '';");
  await execute(root, ['check'], 1);
  const issues = JSON.parse(await run('check', '--issues', '--format', 'json'));
  expect(issues.issues).toMatchObject([
    { checkerName: 'tsc', code: 'LIMINA_CHECKER_BUILD_FAILED' },
  ]);
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 34;');
  await run('check', '--force');
  expect(
    JSON.parse(await run('check', '--issues', '--format', 'json')).issues,
  ).toEqual([]);
  expect(await status()).toMatchObject({ pid: first.pid, requests: 5 });
  expect(readFileSync(file('calls'), 'utf8').trim().split('\n')).toEqual([
    'check',
    'check',
    'graph',
    'check',
    'check',
  ]);
});

it('reuses a read-only edit while keeping the physical baseline for the next writer', async () => {
  const { file, run } = fixture();
  const output = mkdtempSync(path.join(tmpdir(), 'limina-profiles-'));
  const report = createFixturePathResolver(output);
  try {
    await run('check');
    const cache = file('.limina', 'cache', 'analysis-v2');
    const [name] = readdirSync(cache);
    const index = path.join(cache, name!, 'index.liminainfo');
    const before = readFileSync(index);
    writeFileSync(file('src', 'index.ts'), 'export const value: number = 234;');
    await run('graph', 'check');
    await run('graph', 'check', '--profile-output', report('read-profile'));
    const profile = await readAnalysisProfile(report('read-profile'));
    expect(
      profileMetric(profile, 'snapshot.session-candidate'),
    ).toBeGreaterThan(0);
    expect(profileMetric(profile, 'daemon.decoded-blocks')).toBe(0);
    expect(readFileSync(index)).toEqual(before);
    await run('check', '--profile-output', report('write-profile'));
    const writer = await readAnalysisProfile(report('write-profile'));
    expect(profileMetric(writer, 'snapshot.session-candidate')).toBeGreaterThan(
      0,
    );
    expect(readFileSync(index).equals(before)).toBe(false);
    await run('check', '--profile-output', report('after-profile'));
    const after = await readAnalysisProfile(report('after-profile'));
    expect(profileMetric(after, 'snapshot.session-candidate')).toBe(0);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

it('rejects a read-only delta after an independent process replaces its parent', async () => {
  const { root, file, run, status } = fixture();
  await run('check');
  const first = await status();
  writeFileSync(file('src', 'index.ts'), 'export const value: number = 30;');
  await run('graph', 'check');
  const cache = file('.limina', 'cache', 'analysis-v2');
  const [name] = readdirSync(cache);
  const index = path.join(cache, name!, 'index.liminainfo');
  const parent = readFileSync(index);
  const independent = await runLimina({
    cwd: root,
    args: ['check', '--force'],
    env: { ...environment, LIMINA_DAEMON: 'false' },
    fixtureName: 'daemon',
  });
  expect(independent.code, independent.stderr + independent.stdout).toBe(0);
  const replacement = readFileSync(index);
  expect(replacement.equals(parent)).toBe(false);
  await run('graph', 'check', '--profile');
  const profile = await readAnalysisProfile(file('.limina', 'profiles'));
  expect(profileMetric(profile, 'snapshot.session-candidate')).toBe(0);
  expect(profile.decisions).toContainEqual(
    expect.objectContaining({
      layer: 'analysis-snapshot',
      stage: 'adoption',
      origin: 'prior-disk',
      outcome: 'adopted',
    }),
  );
  expect(await status()).toMatchObject({ pid: first.pid, requests: 3 });
  expect(readFileSync(index)).toEqual(replacement);
});

it('renders Flow for the requesting terminal even when a pipe shares the daemon', async () => {
  const { root, file, status } = fixture();
  const terminal = file('terminal.mjs');
  writeFileSync(
    terminal,
    `import { pathToFileURL } from 'node:url';
     Object.defineProperty(process.stdout, 'isTTY', { value: true });
     process.argv.splice(1, 1);
     await import(pathToFileURL(process.argv[1]).href);`,
  );
  const run = async (isTty: boolean, ...arguments_: string[]) => {
    const result = await runLimina({
      cwd: root,
      fixtureName: 'flow',
      args: arguments_,
      entry: isTty
        ? { executable: process.execPath, args: [terminal, liminaBinPath] }
        : undefined,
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
  const plain = await run(false, 'graph', 'check');
  expect(plain).toContain('[start] limina graph check');
  expect(plain).not.toContain('┌');
  const check = await run(true, 'check');
  expect(check).toContain('┌  limina check');
  expect(check).toContain('└  limina check passed');
  expect(check).not.toContain('[start]');
  expect(await status()).toMatchObject({ pid: first.pid, requests: 3 });
});

it('serializes competing clients and preserves a separate graph export destination', async () => {
  const { run, file, status } = fixture();
  await run('graph', 'prepare');
  const first = await status();
  const [graph] = await Promise.all([
    run('graph', 'export'),
    run('graph', 'export', '--output', file('export.json')),
    run('graph', 'check'),
  ]);
  const exported = readFileSync(file('export.json'), 'utf8');
  expect(JSON.parse(graph)).toEqual(JSON.parse(exported));
  expect(await status()).toMatchObject({
    pid: first.pid,
    requests: 4,
    queued: 0,
    active: false,
  });
  await run('daemon', 'stop');
  expect(await status()).toMatchObject({ running: false });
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

it.each([false, true])(
  'permits fallback only before dispatch (accepted=%s)',
  async (accepted) => {
    const { root, file } = fixture();
    const location = endpoint(root);
    const token = newToken();
    const sent: string[] = [];
    const server = createServer(async (socket) => {
      for await (const message of messages(socket)) {
        sent.push(message.kind);
        if (accepted && message.kind === 'hello') {
          send(socket, { kind: 'ready' });
        } else {
          socket.end();
          return;
        }
      }
    });
    try {
      server.listen(location.address(token));
      await once(server, 'listening');
      writeFileSync(
        location.file,
        JSON.stringify({ pid: process.pid, token }),
        { flag: 'wx', mode: 0o600 },
      );
      const output = await runLimina({
        cwd: root,
        fixtureName: 'dispatch',
        env: environment,
        args: ['graph', 'prepare'],
      });
      expect(sent).toEqual(accepted ? ['hello', 'execute'] : ['hello']);
      expect(output.code).toBe(accepted ? 1 : 0);
      if (accepted)
        expect(output.stderr + output.stdout).toContain('not replayed');
      expect(existsSync(file('.limina', 'manifest.json'))).toBe(!accepted);
      expect(readFileSync(file('calls'), 'utf8')).toBe('graph\n');
    } finally {
      rmSync(location.file, { force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
