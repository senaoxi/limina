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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, expect, it } from 'vitest';
import { removeTemporaryDirectory } from '../../src/__tests__/helpers/fixture-files';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import { endpoint, newToken, readOwner } from '../../src/daemon/endpoint';
import { type Message, messages, send } from '../../src/daemon/protocol';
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
      rmSync(`${endpoint(root).file}.exit`, { force: true });
      await removeTemporaryDirectory(root);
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

it('reports failed batches once and retries every uncommitted change after a config-only repair', async () => {
  const { root, file, status } = fixture();
  const config = file('tsconfig.json');
  const valid = readFileSync(config);
  const run = async (expected: number) => {
    const result = await runLimina({
      cwd: root,
      args: ['graph', 'check'],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false' },
      fixtureName: 'daemon-failed-batch',
    });
    expect(result.code, result.stderr + result.stdout).toBe(expected);
    if (expected)
      expect((result.stderr + result.stdout).match(/TS1005/gu)).toHaveLength(1);
    return status();
  };
  writeFileSync(config, '{ broken');
  const initial = await run(1);
  expect(initial.prewarm).toMatchObject({
    attempts: 1,
    failed: 1,
    completed: 0,
    pending: true,
  });
  writeFileSync(config, valid);
  const first = await run(0);
  expect(first.prewarm).toMatchObject({
    completed: 1,
    failed: 1,
    enabled: false,
  });
  writeFileSync(file('src', 'index.ts'), 'export const value = 24;');
  writeFileSync(config, '{ broken');
  const failed = await run(1);
  expect(failed.prewarm).toMatchObject({
    completed: 1,
    attempts: 3,
    pending: true,
    scheduled: false,
    consumedThrough: first.prewarm.consumedThrough,
    failed: 2,
  });
  expect(failed.lastBatch).toMatchObject({ status: 'failed', files: 2 });
  writeFileSync(config, valid);
  const repaired = await run(0);
  expect(repaired.pid).toBe(initial.pid);
  expect(repaired.lastBatch).toMatchObject({ status: 'committed', files: 2 });
  expect(repaired.prewarm).toMatchObject({
    completed: 2,
    pending: false,
    consumedThrough: repaired.journal.version,
  });
});

it('prepares only the named build pipeline and publishes its own checker failures', async () => {
  const { root, file, run, status } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    `import { appendFileSync } from 'node:fs';
     export default ({command, mode}) => {
       appendFileSync('calls', command + '/' + mode + '\\n');
       return { pipelines: { compile: ['checker:build'] } };
     };`,
  );
  await run('check', 'compile', '--mode', 'warm', '--profile');
  const profile = await readAnalysisProfile(file('.limina', 'profiles'));
  expect(profileMetric(profile, 'daemon.ipc.prepared.frames')).toBeGreaterThan(
    0,
  );
  expect(profileMetric(profile, 'daemon.ipc.open-facts.frames')).toBe(0);
  expect(profile.tasks.map((task) => task.name)).toEqual([
    'workspace:validate',
    'checker:build',
  ]);
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });
  writeFileSync(file('src', 'index.ts'), "export const value: number = '';");
  await execute(root, ['check', 'compile', '--mode', 'cold', '--force'], 1);
  expect(
    JSON.parse(await run('check', '--issues', '--format', 'json')),
  ).toMatchObject({
    command: 'limina check compile',
    run: { pipeline: 'compile', result: 'failed' },
    issues: [
      {
        task: 'checker:build',
        code: 'LIMINA_CHECKER_BUILD_FAILED',
        checkerName: 'tsc',
      },
    ],
  });
  expect(await status()).toMatchObject({ pid: first.pid, requests: 2 });
  expect(readFileSync(file('calls'), 'utf8')).toBe('check/warm\ncheck/cold\n');
});

it('reports a malformed project in the named build after workspace validation', async () => {
  const { root, file, run } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    "export default { pipelines: { compile: ['checker:build'] } };",
  );
  writeFileSync(file('tsconfig.json'), '{ invalid');
  await execute(root, ['check', 'compile'], 1);
  expect(
    JSON.parse(await run('check', '--issues', '--format', 'json')),
  ).toMatchObject({
    run: {
      pipeline: 'compile',
      tasks: [
        { issueTask: 'workspace:validate', state: 'passed' },
        { issueTask: 'checker:build', state: 'failed' },
      ],
    },
    issues: [{ task: 'checker:build', code: 'LIMINA_CHECKER_BUILD_FAILED' }],
  });
});

it('keeps other step shapes and opaque configs local even when named typecheck', async () => {
  const { file, run, status } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    `import { appendFileSync } from 'node:fs';
     export default ({mode}) => {
       appendFileSync('calls', mode + '\\n');
       const command = {
         type: 'command', command: process.execPath,
         args: ['-e', "require('node:fs').appendFileSync('calls', 'external\\\\n')"],
       };
       if (mode === 'mixed')
         return { pipelines: { typecheck: ['checker:build', command] } };
       if (mode === 'object')
         return { pipelines: { typecheck: [{ type: 'task', name: 'checker:build' }] } };
       return {
         pipelines: { typecheck: ['checker:build'] },
         release: { contentHash: { baselineTag: () => 'v1' } },
       };
     };`,
  );
  await run('check', 'typecheck', '--mode', 'mixed');
  await run('check', 'typecheck', '--mode', 'object');
  await run('check', 'typecheck', '--mode', 'opaque');
  expect(await status()).toMatchObject({ running: false });
  expect(readFileSync(file('calls'), 'utf8')).toBe(
    'mixed\nexternal\nobject\nopaque\n',
  );
});

it('checks every revision in one server, with fresh config and independent issue publication', async () => {
  const { root, run, file, status } = fixture();
  expect(await status()).toMatchObject({ running: false });
  await run('check');
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });
  expect(first.prewarm).toMatchObject({ enabled: true, completed: 1 });
  await run('check', '--profile');
  const profile = await readAnalysisProfile(file('.limina', 'profiles'));
  expect(profileMetric(profile, 'daemon.prepare.reused')).toBe(1);
  expect(profileMetric(profile, 'daemon.restored-blocks')).toBe(0);
  expect(profileMetric(profile, 'daemon.decoded-blocks')).toBe(0);
  expect(profileMetric(profile, 'snapshot.schema')).toBe(0);
  expect(profileMetric(profile, 'daemon.connect')).toBeGreaterThan(0);
  expect(profileMetric(profile, 'daemon.ipc.open-facts.frames')).toBe(0);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    13,
  );
  expect(profileMetric(profile, 'governance.graph.hit-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.graph.dirty-projects')).toBe(0);
  expect(profileMetric(profile, 'governance.graph.ipc-projects')).toBe(0);
  expect(profileMetric(profile, 'governance.graph.facts.collected')).toBe(0);
  expect(profileMetric(profile, 'governance.proof.hit')).toBe(1);
  expect(profileMetric(profile, 'governance.proof.facts.collected')).toBe(0);
  expect(profileMetric(profile, 'daemon.ipc.fact-page.bytes')).toBe(0);
  expect(
    profileMetric(profile, 'governance.source.facts.reused'),
  ).toBeGreaterThan(0);
  expect(profileMetric(profile, 'governance.source.facts.collected')).toBe(0);
  await run('graph', 'check');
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
  // After --force (which bypasses the prepared snapshot cache), the next clean
  // run populates the cache at the materialized revision and the following run
  // reuses it directly.
  const steadyProfiles = mkdtempSync(path.join(tmpdir(), 'limina-steady-'));
  try {
    const report = createFixturePathResolver(steadyProfiles);
    await run('check', '--profile-output', report('restore'));
    const restored = await readAnalysisProfile(report('restore'));
    expect(profileMetric(restored, 'daemon.prepare.reused')).toBe(0);
    expect(profileMetric(restored, 'daemon.restored-blocks')).toBeGreaterThan(
      0,
    );
    expect(profileMetric(restored, 'daemon.decoded-blocks')).toBe(0);
    expect(profileMetric(restored, 'snapshot.schema')).toBe(0);
    expect(
      profileMetric(restored, 'snapshot.reused-structure'),
    ).toBeGreaterThan(0);
    expect(restored.metrics.map((metric) => metric.key)).toEqual(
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
    await run('check', '--profile-output', report('steady'));
    const steady = await readAnalysisProfile(report('steady'));
    expect(profileMetric(steady, 'daemon.prepare.reused')).toBe(1);
  } finally {
    rmSync(steadyProfiles, { recursive: true, force: true });
  }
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
    await run('graph', 'check', '--profile-output', report('skip-profile'));
    const skipped = await readAnalysisProfile(report('skip-profile'));
    expect(
      profileMetric(skipped, 'daemon.ipc.governance-task-skip.frames'),
    ).toBe(3);
    expect(
      profileMetric(skipped, 'daemon.ipc.governance-task-execute.frames'),
    ).toBe(0);
    expect(profileMetric(skipped, 'governance.graph.routes.hit')).toBe(1);
    expect(
      profileMetric(skipped, 'governance.graph.project-references.hit'),
    ).toBe(1);
    expect(
      profileMetric(skipped, 'governance.graph.reference-completeness.hit'),
    ).toBe(1);
    expect(profileMetric(skipped, 'daemon.ipc.prepared.frames')).toBe(0);
    expect(readFileSync(index)).toEqual(before);
    await run('proof', 'check', '--profile-output', report('read-profile'));
    const profile = await readAnalysisProfile(report('read-profile'));
    // An unchanged coverage verdict needs no snapshot reopen. The subsequent
    // writer must still consume the unpublished edit against its original index.
    expect(profileMetric(profile, 'governance.proof.hit')).toBe(1);
    expect(
      profileMetric(profile, 'daemon.ipc.governance-task-skip.frames'),
    ).toBe(4);
    expect(profileMetric(profile, 'daemon.decoded-blocks')).toBe(0);
    expect(readFileSync(index)).toEqual(before);
    await run('check', '--profile-output', report('write-profile'));
    const writer = await readAnalysisProfile(report('write-profile'));
    // The writer can stage the committed in-memory snapshot directly without
    // reopening the resident candidate or repeating the graph preparation.
    expect(profileMetric(writer, 'daemon.prepare.reused')).toBe(1);
    expect(profileMetric(writer, 'snapshot.session-candidate')).toBe(0);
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
  await run('proof', 'check', '--profile');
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

it.each(['export.json', 'reports/graphs/export.json'])(
  'serializes competing clients and preserves a separate graph export destination %s',
  async (output) => {
    const { run, file, status } = fixture();
    await run('graph', 'prepare');
    const first = await status();
    const [graph] = await Promise.all([
      run('graph', 'export'),
      run('graph', 'export', '--output', file(output)),
      run('graph', 'check'),
    ]);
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

it('prewarms after edits without writing outputs and reuses the prepared snapshot and facts', async () => {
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

  await runPrewarm('check');
  const baseline = await getStatus();
  const manifestPath = file('.limina', 'manifest.json');
  const manifestBefore = readFileSync(manifestPath, 'utf8');
  const mtimeBefore = statSync(manifestPath).mtimeMs;

  writeFileSync(file('src', 'index.ts'), 'export const value: number = 99;');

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
  expect(current.prewarm.completed).toBeGreaterThan(baseline.prewarm.completed);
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
      '--profile-output',
      report('prewarm-hit'),
    );
    const profile = await readAnalysisProfile(report('prewarm-hit'));
    // A full prewarm delivers the already prepared read-only snapshot and its
    // project facts directly, without reopening a session candidate.
    expect(profileMetric(profile, 'daemon.prepare.reused')).toBe(1);
    expect(profileMetric(profile, 'governance.source.facts.adopted')).toBe(1);
    expect(profileMetric(profile, 'governance.source.facts.collected')).toBe(0);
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
});

function verdictWorkspace(names = ['pkg-a', 'pkg-b']) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-verdict-'));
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
  writeFileSync(
    file('package.json'),
    JSON.stringify({
      name: 'verdict-workspace',
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      packageManager: 'npm@11.6.1',
    }),
  );
  writeFileSync(
    file('package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  writeFileSync(file('limina.config.mjs'), 'export default () => ({});\n');

  for (const name of names) {
    mkdirSync(file('packages', name, 'src'), { recursive: true });
    writeFileSync(
      file('packages', name, 'src', 'local.ts'),
      'export const local = 1;\n',
    );
    writeFileSync(
      file('packages', name, 'src', 'reader.ts'),
      "export { local } from './local.js';\n",
    );
    writeFileSync(
      file('packages', name, 'package.json'),
      JSON.stringify({
        name: `@verdict/${name}`,
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
    );
    writeFileSync(
      file('packages', name, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      }),
    );
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      `export const value_${name.replace('-', '_')}: number = 1;\n`,
    );
  }

  return { root, file };
}

it('still checks Source policy when there are no project nodes', async () => {
  const { root, file } = fixture();
  rmSync(file('tsconfig.json'));
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:false,rules:[{from:'missing/tsconfig.json',deny:[]}]}};\n",
  );
  await execute(root, ['source', 'check'], 1);
  const output = file('.limina', 'profiles', 'policy');
  await execute(root, ['source', 'check', '--profile-output', output], 1);
  const snapshot = JSON.parse(
    readFileSync(file('.limina', 'source-check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toMatchObject([
    { code: 'LIMINA_SOURCE_RULE_INVALID' },
  ]);
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    2,
  );
  expect(profileMetric(profile, 'governance.source.facts.visited')).toBe(0);
});

it('replays unmatched Source warnings exactly once on policy hits and matcher reloads', async () => {
  const { root, file } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:false,rules:[{from:'tsconfig.missing-*.json',deny:[{dep:'node:fs',reason:'unused'}]}]}};\n",
  );
  const check = async (name: string) => {
    const output = file('.limina', 'profiles', name);
    const result = await runLimina({
      cwd: root,
      args: ['source', 'check', '--profile-output', output],
      env: environment,
      fixtureName: 'daemon',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(
      (result.stdout + result.stderr).match(
        /matched 0 active source configs\./g,
      ),
    ).toHaveLength(1);
    return readAnalysisProfile(output);
  };
  expect(
    profileMetric(await check('cold'), 'governance.source.import-policy.hit'),
  ).toBe(0);
  expect(
    profileMetric(await check('warm'), 'governance.source.import-policy.hit'),
  ).toBe(1);
  writeFileSync(
    file('src', 'index.ts'),
    "import './index.js';\nexport const value = 1;\n",
  );
  const edit = await check('edit');
  expect(profileMetric(edit, 'governance.source.import-policy.hit')).toBe(1);
  expect(profileMetric(edit, 'governance.source.import-authority.hit')).toBe(0);
});

it('rechecks cross-config overlap even when each Source scope passed', async () => {
  const { root, file } = verdictWorkspace(['pkg-a']);
  const config = file('packages', 'pkg-a', 'tsconfig.json');
  const ordinary = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.lib.json'),
    JSON.stringify(ordinary),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.test.json'),
    JSON.stringify({
      compilerOptions: ordinary.compilerOptions,
      files: ['src/index.ts'],
    }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.lib.json' },
        { path: './tsconfig.test.json' },
      ],
    }),
  );
  await execute(root, ['source', 'check'], 1);
  const output = file('.limina', 'profiles', 'overlap');
  await execute(root, ['source', 'check', '--profile-output', output], 1);
  const snapshot = JSON.parse(
    readFileSync(file('.limina', 'source-check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toContainEqual(
    expect.objectContaining({
      code: 'LIMINA_SOURCE_TSCONFIG_GOVERNANCE',
      filePath: 'packages/pkg-a/src/index.ts',
    }),
  );
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  expect(
    profileMetric(profile, 'governance.source.tsconfig-scope.hit'),
  ).toBeGreaterThanOrEqual(2);
  expect(profileMetric(profile, 'governance.source.tsconfig-overlap.hit')).toBe(
    0,
  );
  expect(profileMetric(profile, 'governance.source.ipc-projects')).toBe(0);
});

it('keeps the valid Proof configuration while a removed allowlist path fails coverage', async () => {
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
  await execute(root, ['proof', 'check', '--profile-output', output], 1);
  const profile = await readAnalysisProfile(output);
  expect(profileMetric(profile, 'governance.proof.allowlist.hit')).toBe(1);
  expect(profileMetric(profile, 'governance.proof.source-coverage.hit')).toBe(
    0,
  );
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    3,
  );
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  writeFileSync(extra, 'export const extra=2;\n');
  await run('proof', 'check');
});

it('stops Proof before target and coverage requests on a blocking configuration finding', async () => {
  const { root, file } = verdictWorkspace(['pkg-a']);
  writeFileSync(
    file('limina.config.mjs'),
    "export default {regions:{checkers:{tsc:{include:['tsconfig.json']}}}};\n",
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [
        { path: './packages/pkg-a/tsconfig.json' },
        { path: './packages/pkg-a/tsconfig.extra.json' },
      ],
    }),
  );
  const ordinary = JSON.parse(
    readFileSync(file('packages', 'pkg-a', 'tsconfig.json'), 'utf8'),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.extra.json'),
    JSON.stringify({
      compilerOptions: ordinary.compilerOptions,
      files: ['extra.ts'],
    }),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'extra.ts'),
    'export const extra=1;\n',
  );
  const output = file('.limina', 'profiles', 'invalid');
  const result = await runLimina({
    cwd: root,
    args: ['proof', 'check', '--profile-output', output],
    env: environment,
    fixtureName: 'daemon-proof',
  });
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    'LIMINA_PROOF_DEFAULT_TSCONFIG_INVALID',
  );
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    0,
  );
});

it('keeps fact reads local across import edits and rechecks policy when a dependency declaration disappears', async () => {
  const { root, file } = verdictWorkspace(['pkg-b', 'pkg-a', 'pkg-c']);
  mkdirSync(file('node_modules', '@verdict'));
  for (const [consumer, provider] of [
    ['pkg-a', 'pkg-b'],
    ['pkg-b', 'pkg-c'],
  ] as const) {
    const manifest = file('packages', consumer, 'package.json');
    const current = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(
      manifest,
      JSON.stringify({
        ...current,
        dependencies: { [`@verdict/${provider}`]: '*' },
      }),
    );
    symlinkSync(
      file('packages', provider),
      file('node_modules', '@verdict', provider),
      'junction',
    );
  }
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export { value_pkg_b } from '@verdict/pkg-b';\n",
  );
  const provider = file('packages', 'pkg-b', 'src', 'index.ts');
  let precomputed = 0;
  const check = async (step: string, expected: number) => {
    const output = file('.limina', 'profiles', step);
    const result = await runLimina({
      cwd: root,
      args: ['check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false' },
      fixtureName: 'daemon-governance',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const profile = await readAnalysisProfile(output);
    expect(
      profileMetric(profile, 'governance.source.facts.visited'),
      step,
    ).toBe(3);
    const status = JSON.parse(
      await execute(root, ['daemon', 'status', '--json']),
    );
    // Even with the idle timer disabled the foreground batch computes only
    // the dirty rows. Governance must adopt these without collecting again.
    expect(status.governance.precomputed - precomputed, step).toBe(expected);
    precomputed = status.governance.precomputed;
    expect(
      profileMetric(profile, 'governance.source.facts.collected'),
      step,
    ).toBe(0);
    expect(
      profileMetric(profile, 'governance.source.facts.adopted'),
      step,
    ).toBeGreaterThanOrEqual(expected);
    // graph:check consumes the slim derived topology graph instead of openFacts('graph'),
    // so only structural edge changes (initial / reference) re-evaluate projects.
    expect(profileMetric(profile, 'governance.graph.facts.visited'), step).toBe(
      0,
    );
    expect(
      profileMetric(profile, 'governance.graph.facts.collected'),
      step,
    ).toBe(0);
    expect(
      profileMetric(profile, 'governance.graph.dirty-projects'),
      step,
    ).toBe(step === 'body' ? 0 : 3);
  };
  await check('initial', 3);
  writeFileSync(provider, 'export const value_pkg_b: number = 2;\n');
  await check('body', 1);
  writeFileSync(
    provider,
    "export { value_pkg_c as value_pkg_b } from '@verdict/pkg-c';\n",
  );
  await check('reference', 2);

  // Keep every import intact. Removing only the declaration must invalidate
  // both the Graph check and Source authorization, despite matching imports.
  const manifest = file('packages', 'pkg-a', 'package.json');
  const current = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(manifest, JSON.stringify({ ...current, dependencies: {} }));
  const output = file('.limina', 'profiles', 'undeclared');
  await execute(root, ['check', '--profile-output', output], 1);
  const snapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toMatchObject([
    { code: 'LIMINA_GRAPH_WORKSPACE_DEPENDENCY_UNDECLARED' },
    { code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED' },
  ]);
  const cold = await runLimina({
    cwd: root,
    args: ['check', '--force'],
    env: { ...environment, LIMINA_DAEMON: 'false' },
    fixtureName: 'daemon-undeclared-cold',
  });
  expect(cold.code, cold.stderr + cold.stdout).toBe(1);
  const coldSnapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toEqual(coldSnapshot.issues);
  const profile = await readAnalysisProfile(output);
  expect(profileMetric(profile, 'governance.source.import-policy.hit')).toBe(0);
  expect(profileMetric(profile, 'governance.source.dirty-projects')).toBe(3);
});

it('discards the old analysis after the Checker changes a managed declaration and still diagnoses its consumers', async () => {
  const { root, file } = verdictWorkspace();
  const manifestPath = file('packages', 'pkg-a', 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      dependencies: { '@verdict/pkg-b': '*' },
    }),
  );
  mkdirSync(file('node_modules', '@verdict'));
  symlinkSync(
    file('packages', 'pkg-b'),
    file('node_modules', '@verdict', 'pkg-b'),
    'junction',
  );
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "import { value_pkg_b } from '@verdict/pkg-b'; export const a: number = value_pkg_b;\n",
  );
  const provider = file('packages', 'pkg-b', 'src', 'index.ts');
  await execute(root, ['check']);
  const output = mkdtempSync(path.join(tmpdir(), 'limina-refreshed-'));
  try {
    await execute(root, ['check', '--profile-output', output]);
    const warm = await readAnalysisProfile(output);
    expect(profileMetric(warm, 'governance.graph.hit-projects')).toBe(2);
    expect(profileMetric(warm, 'governance.graph.dirty-projects')).toBe(0);
    expect(profileMetric(warm, 'governance.graph.ipc-projects')).toBe(0);
    expect(profileMetric(warm, 'governance.graph.facts.collected')).toBe(0);
    expect(profileMetric(warm, 'daemon.ipc.open-facts.frames')).toBe(0);
    expect(profileMetric(warm, 'daemon.ipc.governance-task-skip.frames')).toBe(
      16,
    );
    expect(profileMetric(warm, 'governance.source.facts.reused')).toBe(2);
    expect(profileMetric(warm, 'governance.source.facts.collected')).toBe(0);
    expect(profileMetric(warm, 'daemon.ipc.fact-page.bytes')).toBe(0);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
  writeFileSync(provider, "export const value_pkg_b: string = 'broken';\n");
  const result = await runLimina({
    cwd: root,
    fixtureName: 'changed-declaration',
    args: ['check'],
    env: environment,
  });
  expect(result.code).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    'LIMINA_CHECKER_BUILD_FAILED',
  );
  expect(result.stdout + result.stderr).not.toContain(
    'Analysis input changed during analysis',
  );
  writeFileSync(provider, 'export const value_pkg_b: number = 1;\n');
  await execute(root, ['check']);
});

it('qualifies policy inputs before rechecking affected projects and import files', async () => {
  const { root, file } = verdictWorkspace();
  const output = mkdtempSync(path.join(tmpdir(), 'limina-verdict-profiles-'));
  const report = createFixturePathResolver(output);
  try {
    // 1. Cold run: both packages are dirty.
    await execute(root, ['check', '--profile-output', report('cold')]);
    const cold = await readAnalysisProfile(report('cold'));
    expect(profileMetric(cold, 'governance.graph.hit-projects')).toBe(0);
    expect(profileMetric(cold, 'governance.graph.dirty-projects')).toBe(2);
    expect(profileMetric(cold, 'governance.source.hit-projects')).toBe(0);
    expect(profileMetric(cold, 'governance.source.dirty-projects')).toBe(2);
    expect(profileMetric(cold, 'governance.proof.hit')).toBe(0);

    // A clean rerun reuses both projects' published decisions.
    await execute(root, ['check', '--profile-output', report('clean')]);
    const clean = await readAnalysisProfile(report('clean'));
    // Reading a project must not start a second build graph in the foreground.
    expect(profileMetric(clean, 'daemon.connect')).toBeGreaterThan(0);
    expect(clean.graphs.filter((g) => g.requestGate === 'core')).toEqual([]);
    expect(profileMetric(clean, 'governance.graph.hit-projects')).toBe(2);
    expect(profileMetric(clean, 'governance.graph.dirty-projects')).toBe(0);
    expect(profileMetric(clean, 'governance.source.hit-projects')).toBe(2);
    expect(profileMetric(clean, 'governance.source.dirty-projects')).toBe(0);
    expect(profileMetric(clean, 'governance.source.tsconfig-hit')).toBe(1);
    expect(profileMetric(clean, 'governance.proof.hit')).toBe(1);

    expect(profileMetric(clean, 'governance.graph.ipc-projects')).toBe(0);
    expect(profileMetric(clean, 'governance.source.ipc-projects')).toBe(0);
    // A scalar edit changes the Checker input, but neither policy reads it.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      'export const value_pkg_a: number = 2;\n',
    );
    await execute(root, ['check', '--profile-output', report('single-edit')]);
    const edited = await readAnalysisProfile(report('single-edit'));
    expect(profileMetric(edited, 'governance.graph.hit-projects')).toBe(2);
    expect(profileMetric(edited, 'governance.graph.dirty-projects')).toBe(0);
    expect(profileMetric(edited, 'governance.source.hit-projects')).toBe(2);
    expect(profileMetric(edited, 'governance.source.dirty-projects')).toBe(0);
    expect(profileMetric(edited, 'governance.proof.hit')).toBe(1);

    // Internal local import does not change cross-project derived reference topology,
    // so graph:check skips while source:check re-evaluates only pkg-a.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "import { local } from './local.js'; export const value_pkg_a: number = local;\n",
    );
    await execute(root, ['check', '--profile-output', report('import')]);
    const imported = await readAnalysisProfile(report('import'));
    expect(profileMetric(imported, 'governance.graph.dirty-projects')).toBe(0);
    expect(profileMetric(imported, 'governance.graph.hit-projects')).toBe(2);
    expect(profileMetric(imported, 'governance.graph.ipc-projects')).toBe(0);
    expect(profileMetric(imported, 'governance.source.dirty-projects')).toBe(1);
    expect(profileMetric(imported, 'governance.source.hit-projects')).toBe(1);
    expect(profileMetric(imported, 'governance.source.ipc-projects')).toBe(1);
    expect(
      profileMetric(imported, 'governance.source.dirty-import-files'),
    ).toBe(1);
    expect(profileMetric(imported, 'governance.source.hit-import-files')).toBe(
      2,
    );
    // 4. Introduce a real type error in pkg-a: must fail immediately.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export const value_pkg_a: number = 'broken';\n",
    );
    await execute(root, ['check'], 1);

    // 5. Fix pkg-a and run with --force: verdict cache must be bypassed.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      'export const value_pkg_a: number = 3;\n',
    );
    await execute(root, [
      'check',
      '--force',
      '--profile-output',
      report('forced'),
    ]);
    const forced = await readAnalysisProfile(report('forced'));
    expect(profileMetric(forced, 'governance.graph.hit-projects')).toBe(0);
    expect(profileMetric(forced, 'governance.graph.dirty-projects')).toBe(2);
    expect(profileMetric(forced, 'governance.source.hit-projects')).toBe(0);
    expect(profileMetric(forced, 'governance.source.dirty-projects')).toBe(2);
    expect(profileMetric(forced, 'governance.proof.hit')).toBe(0);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

it.each(['tsc', 'svelte-check', 'vue-tsc'])(
  'reuses the service across tool calls without reusing the caller environment for %s',
  async (checker) => {
    const { root, file, status } = fixture();
    const link = (name: string, installed = name) => {
      const manifest = createRequire(import.meta.url).resolve(
        `${installed}/package.json`,
      );
      symlinkSync(
        path.dirname(manifest),
        file('node_modules', name),
        'junction',
      );
    };
    const log =
      "require('node:fs').appendFileSync('framework', process.env.CODEX_TOOL_CALL_ID + '\\n');";
    const compilerOptions = {
      types: [],
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2022', 'DOM'],
    };
    if (checker === 'svelte-check') {
      link('svelte', 'svelte-v4-min');
      link('svelte-check', 'svelte-check-v4-min');
      link('svelte2tsx');
      writeFileSync(file('svelte.config.cjs'), `${log} module.exports = {};`);
      writeFileSync(file('src', 'App.svelte'), '<p>Hello</p>');
    } else if (checker === 'vue-tsc') {
      link('vue');
      link('vue-tsc');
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
  const first = await status();
  expect(first).toMatchObject({ running: true, requests: 1 });

  writeFileSync(file('config-flag.mjs'), 'export const flag = true;\n');
  const location = endpoint(root);
  while (readOwner(location) !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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
  while (readOwner(location) !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const idleStopped = await status();
  expect(idleStopped.running).toBe(false);
  expect(idleStopped.lastExit).toMatchObject({ reason: 'idle' });
  expect(idleStopped.lastExit).not.toHaveProperty('trigger');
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

it.each(['true', 'false'])(
  'rechecks resource disappearance and recovery with daemon=%s even if the importer is unchanged',
  async (mode) => {
    const { root, file } = fixture();
    writeFileSync(
      file('limina.config.mjs'),
      'export default {source:{knip:false}};',
    );
    writeFileSync(
      file('src', 'index.ts'),
      "import './theme.css';\nexport const value = 1;\n",
    );
    writeFileSync(file('src', 'assets.d.ts'), "declare module '*.css';\n");
    const asset = file('src', 'theme.css');
    const check = () =>
      runLimina({
        cwd: root,
        fixtureName: 'asset-verdict',
        args: ['source', 'check'],
        env: { ...environment, LIMINA_DAEMON: mode },
      });
    writeFileSync(asset, '.app {}');
    expect((await check()).code).toBe(0);
    rmSync(asset);
    const missing = await check();
    expect(missing.code).toBe(1);
    expect(missing.stdout + missing.stderr).toContain(
      'Resource module was not found',
    );
    writeFileSync(asset, '.app {}');
    expect((await check()).code).toBe(0);
  },
);

it('routes standalone checker build through the shared daemon, ignores soft graph.rules denials, and rejects declaration cycles', async () => {
  const { root, file } = verdictWorkspace();
  const status = async () =>
    JSON.parse(await execute(root, ['daemon', 'status', '--json']));
  const packageAManifest = JSON.parse(
    readFileSync(file('packages', 'pkg-a', 'package.json'), 'utf8'),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'package.json'),
    JSON.stringify({
      ...packageAManifest,
      dependencies: { '@verdict/pkg-b': '*' },
    }),
  );
  mkdirSync(file('node_modules', '@verdict'));
  symlinkSync(
    file('packages', 'pkg-b'),
    file('node_modules', '@verdict', 'pkg-b'),
    'junction',
  );
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "import { value_pkg_b } from '@verdict/pkg-b'; export const value_pkg_a: number = value_pkg_b;\n",
  );
  writeFileSync(
    file('limina.config.mjs'),
    `export default {
      graph: {
        rules: [
          {
            from: 'packages/pkg-a/tsconfig.json',
            deny: { refs: [{ path: 'packages/pkg-b/tsconfig.json', reason: 'soft denial' }] },
          },
        ],
      },
    };\n`,
  );

  // 1. Standalone graph check fails on soft graph.rules denial and starts the daemon without writing .limina/manifest.json.
  const graphResult = await runLimina({
    cwd: root,
    fixtureName: 'checker-build-daemon',
    args: ['graph', 'check'],
    env: environment,
  });
  expect(graphResult.code).toBe(1);
  expect(graphResult.stdout + graphResult.stderr).toContain(
    'LIMINA_GRAPH_ACCESS_DENIED',
  );
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
  const afterGraph = await status();
  expect(afterGraph).toMatchObject({
    running: true,
    requests: 1,
    taskMemoSize: 2,
  });

  // Normal publication keeps both passing rules. Only the denial runs again.
  const repeat = file('.limina', 'profiles', 'denied');
  await execute(root, ['graph', 'check', '--profile-output', repeat], 1);
  const profile = await readAnalysisProfile(repeat);
  expect(profileMetric(profile, 'governance.graph.routes.hit')).toBe(1);
  expect(
    profileMetric(profile, 'governance.graph.project-references.hit'),
  ).toBe(0);
  expect(
    profileMetric(profile, 'governance.graph.reference-completeness.hit'),
  ).toBe(1);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    2,
  );
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);

  // 2. Standalone checker build shares the same daemon (0 configResets), bypasses soft graph.rules, and materializes via daemon.
  await execute(root, ['checker', 'build']);
  expect(existsSync(file('.limina', 'manifest.json'))).toBe(true);
  const afterBuild = await status();
  expect(afterBuild).toMatchObject({
    configResets: 0,
    pid: afterGraph.pid,
    requests: 3,
  });

  // 3. Introducing a declaration cycle fails standalone checker build at the daemon hard boundary.
  writeFileSync(
    file('packages', 'pkg-b', 'src', 'index.ts'),
    "import { value_pkg_a } from '../../pkg-a/src/index.js'; export const value_pkg_b = value_pkg_a + 1;\n",
  );
  const cycleResult = await runLimina({
    cwd: root,
    fixtureName: 'checker-build-daemon-cycle',
    args: ['checker', 'build'],
    env: environment,
  });
  expect(cycleResult.code).toBe(1);
  expect(cycleResult.stdout + cycleResult.stderr).toContain(
    'LIMINA_GRAPH_REFERENCE_CYCLE',
  );
});
