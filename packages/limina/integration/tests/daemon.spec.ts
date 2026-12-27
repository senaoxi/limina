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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { analysisBlockPath } from '../../src/__tests__/helpers/analysis-snapshot';
import { removeTemporaryDirectory } from '../../src/__tests__/helpers/fixture-files';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import type { AnalysisSnapshotIndex } from '../../src/core/analysis-cache/snapshot-shards';
import { endpoint, newToken, readOwner } from '../../src/daemon/endpoint';
import { type Message, messages, send } from '../../src/daemon/protocol';
import { createLiminaArtifactNamespace } from '../../src/domain/artifacts/namespace';
import { resolveKnipPackageCacheDirectory } from '../../src/source-check/knip/cache-location';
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
    9,
  );
  expect(profileMetric(profile, 'governance.graph.hit-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.graph.dirty-projects')).toBe(0);
  expect(profileMetric(profile, 'governance.graph.ipc-projects')).toBe(0);
  expect(profileMetric(profile, 'governance.graph.facts.collected')).toBe(0);
  expect(profileMetric(profile, 'governance.proof.coverage.reused')).toBe(1);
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

it('uses one known verdict for the check exit code and saved issues until delivery in either direction', async () => {
  const { root, file, run, status } = fixture();
  mkdirSync(file('scripts'));
  const helper = fileURLToPath(
    new URL('../helpers/controlled-daemon.mjs', import.meta.url),
  );
  const server = fileURLToPath(
    new URL('../../dist/daemon-process.js', import.meta.url),
  );
  const child = spawn(process.execPath, [helper, root, '', '', server], {
    cwd: root,
    env: { ...process.env, ...environment },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout! })[
    Symbol.asyncIterator
  ]();
  const control = async (action: 'probe' | 'release') => {
    child.stdin!.write(`${action}\n`);
    expect((await lines.next()).value).toBe('ready');
  };
  const check = async (expected: number, ...flags: string[]) => {
    const result = await runLimina({
      cwd: root,
      env: environment,
      args: ['check', ...flags],
      fixtureName: 'daemon-known-verdict',
    });
    const text = result.stdout + result.stderr;
    expect(result.code, text).toBe(expected);
    const report = JSON.parse(
      await run('check', '--issues', '--format', 'json'),
    );
    expect(report.run.result).toBe(expected ? 'failed' : 'passed');
    if (expected) {
      expect(text).toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
      expect(report.issues).toMatchObject([
        { code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE' },
      ]);
    } else {
      expect(text).not.toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
      expect(report.issues).toEqual([]);
    }
  };
  try {
    expect((await Promise.race([once(child, 'message'), exit]))[0]).toBe(
      'ready',
    );
    await check(0);
    await control('probe');
    const before = await status();
    expect(before.pid).toBe(child.pid);
    const extra = file('scripts', 'extra.ts');
    writeFileSync(extra, 'export const extra = 1;');
    await check(0);
    expect((await status()).prewarm.attempts).toBe(before.prewarm.attempts);
    await control('release');
    await check(1);
    rmSync(extra);
    await check(1);
    await control('release');
    await check(0);
    writeFileSync(extra, 'export const extra = 2;');
    await check(1, '--force');
    expect((await status()).pid).toBe(child.pid);
  } finally {
    child.stdin!.end();
    try {
      await run('daemon', 'stop');
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await exit;
    }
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
    expect(profileMetric(profile, 'governance.proof.coverage.reused')).toBe(1);
    expect(
      profileMetric(profile, 'daemon.ipc.governance-task-skip.frames'),
    ).toBe(1);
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
  // Source needs a physical analysis snapshot. Slim graph and direct Proof
  // subscriptions can answer from topology or membership alone.
  await run('source', 'check', '--profile');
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

it('keeps failed background graph preparation queryable after an extends edit', async () => {
  const { root, file, run } = fixture();
  await run('graph', 'check');
  const config = file('tsconfig.json');
  const current = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(
    config,
    JSON.stringify({
      ...current,
      extends: './missing-base.json',
    }),
  );
  const result = await runLimina({
    cwd: root,
    args: ['graph', 'check'],
    env: environment,
    fixtureName: 'daemon-extends',
  });
  const output = result.stderr + result.stdout;
  expect(result.code, output).toBe(1);
  expect(output.match(/TS5083/gu)).toHaveLength(1);
  expect(output).toContain('config: tsconfig.json');
  const id = /Standalone issue invocation: ([0-9a-f-]+)/u.exec(output)?.[1];
  expect(id, output).toBeDefined();
  const report = JSON.parse(
    await run('check', '--issues', '--invocation', id!, '--format', 'json'),
  );
  expect(report.issues).toEqual([
    expect.objectContaining({
      code: 'LIMINA_GRAPH_PREPARE_FAILED',
      reason: expect.stringContaining('missing-base.json'),
    }),
  ]);
  expect(report.issues[0].detailLines).toContainEqual(
    expect.stringContaining('TS5083'),
  );
  writeFileSync(file('missing-base.json'), '{}');
  await run('graph', 'check');
});

it('retires and restores a selected package without discovering other workspace members', async () => {
  const { root, file } = verdictWorkspace();
  writeFileSync(
    file('limina.config.mjs'),
    `export default { regions: { scope: { exclude: [
      { kind: 'workspace-package', include: ['.'], reason: 'Packages only.' }
    ] } } };`,
  );
  const status = async () =>
    JSON.parse(await execute(root, ['daemon', 'status', '--json']));
  const manifest = file('packages', 'pkg-b', 'package.json');
  const contents = readFileSync(manifest);
  await execute(root, ['proof', 'check']);
  const before = await status();
  rmSync(manifest);
  await execute(root, ['proof', 'check']);
  mkdirSync(file('packages', 'new'));
  writeFileSync(file('packages', 'new', 'package.json'), '{"name":"new"}');
  writeFileSync(file('packages', 'new', 'extra.ts'), 'export const n = 1;');
  const uncovered = file('packages', 'pkg-b', 'uncovered.ts');
  writeFileSync(uncovered, 'export const b = 2;');
  await execute(root, ['proof', 'check']);
  writeFileSync(manifest, contents);
  const result = await runLimina({
    cwd: root,
    args: ['proof', 'check'],
    env: environment,
    fixtureName: 'daemon-selected-package',
  });
  const output = result.stdout + result.stderr;
  expect(result.code, output).toBe(1);
  expect(output).toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
  expect(output).toContain('uncovered.ts');
  rmSync(uncovered);
  await execute(root, ['proof', 'check']);
  expect((await status()).pid).toBe(before.pid);
});

it.each([false, true])(
  'keeps package selection fixed until force or a declared lockfile changes (declared %s)',
  async (declared) => {
    const { root, file } = verdictWorkspace(['pkg-a']);
    const config = {
      source: { knip: false },
      regions: {
        scope: {
          exclude: [
            {
              kind: 'workspace-package',
              include: ['.'],
              reason: 'Govern packages only.',
            },
          ],
        },
      },
      ...(declared && { cache: { dependencies: ['./package-lock.json'] } }),
    };
    writeFileSync(
      file('limina.config.mjs'),
      `export default ${JSON.stringify(config)}`,
    );
    const status = async () =>
      JSON.parse(await execute(root, ['daemon', 'status', '--json']));
    const check = async (isMissing: boolean, shouldForce = false) => {
      const result = await runLimina({
        cwd: root,
        args: shouldForce ? ['check', '--force'] : ['check'],
        env: environment,
        fixtureName: 'daemon-stable-members',
      });
      const output = result.stdout + result.stderr;
      expect(result.code, output).toBe(isMissing ? 1 : 0);
      if (isMissing)
        expect(output).toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
    };
    await check(false);
    const before = await status();
    mkdirSync(file('packages', 'new'));
    writeFileSync(
      file('packages', 'new', 'package.json'),
      '{"name":"@verdict/new"}',
    );
    writeFileSync(
      file('packages', 'new', 'extra.ts'),
      'export const extra = 1;',
    );
    await check(false);
    expect(await status()).toMatchObject({
      pid: before.pid,
      journal: { version: before.journal.version },
      prewarm: { attempts: before.prewarm.attempts },
    });
    // A real structural change in the selected package cannot rediscover siblings.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'more.ts'),
      'export const more = true;',
    );
    await check(false);
    writeFileSync(
      file('package-lock.json'),
      '{"lockfileVersion":3,"packages":{"":{},"packages/new":{}}}',
    );
    await check(declared);
    await check(true, true);
    expect((await status()).pid).toBe(before.pid);
  },
);

function governanceRun(
  { root, file }: ReturnType<typeof verdictWorkspace>,
  isDaemonEnabled: boolean,
) {
  return async (
    label: string,
    domain: 'proof' | 'source',
    issue?: string | { code: string; locations?: unknown },
  ) => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: root,
      args: [domain, 'check', '--profile-output', output],
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      fixtureName: 'governance-incremental',
    });
    const text = result.stderr + result.stdout;
    expect(result.code, text).toBe(issue ? 1 : 0);
    if (typeof issue === 'string') expect(text).toContain(issue);
    if (typeof issue === 'object') {
      const invocation = /Standalone issue invocation: ([a-f0-9-]+)/u.exec(
        text,
      )?.[1];
      expect(invocation, text).toBeDefined();
      const report = JSON.parse(
        await execute(root, [
          'check',
          '--issues',
          '--invocation',
          invocation!,
          '--format',
          'json',
        ]),
      );
      expect(report.issues).toMatchObject([issue]);
    }
    const profile = await readAnalysisProfile(output);
    if (domain === 'proof') expect(profile.graphs).toEqual([]);
    return (metric: string) =>
      profileMetric(profile, `governance.${domain}.${metric}`);
  };
}

it.each([false, true])(
  'keeps current import locations through body edits and expands a changed request (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    writeFileSync(file('limina.config.mjs'), 'export default {};');
    const run = governanceRun(workspace, isDaemonEnabled);
    const check = async (
      label: string,
      body: string,
      line: number,
      name = 'fixture-runtime',
    ) => {
      writeFileSync(
        file('src', 'index.ts'),
        `${body}\nexport const load = () => import('${name}');\n`,
      );
      const diagnostic = expect.arrayContaining([
        expect.stringContaining(`src/index.ts:${line} (kind: dynamic)`),
        expect.stringContaining(`imported specifier: ${name}`),
      ]);
      const issue = {
        code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        evidence: expect.arrayContaining([
          expect.objectContaining({ lines: diagnostic }),
        ]),
      };
      await run(label, 'source', issue);
      return readAnalysisProfile(file('.limina', 'profiles', label));
    };
    const first = await check('first', 'const n = 1;', 2);
    expect(
      profileMetric(first, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    const longer = await check('longer', 'const n = 123;', 2);
    const moved = await check('moved', 'const n = 4;\n\n', 4);
    const back = await check('restored', 'const n = 1;', 2);
    for (const profile of [longer, moved, back]) {
      expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(0);
      expect(profileMetric(profile, 'program-roots')).toBe(1);
      if (!isDaemonEnabled) continue;
      expect(profileMetric(profile, 'snapshot.source-projects-observed')).toBe(
        1,
      );
      expect(profileMetric(profile, 'snapshot.source-expanded')).toBe(0);
    }
    const other = await check('other', 'const n = 0;\n', 3, 'new-runtime');
    expect(
      profileMetric(other, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    if (isDaemonEnabled)
      expect(profileMetric(other, 'snapshot.source-expanded')).toBe(1);
  },
);

it('retires the changed output context when Source advances a published build', async () => {
  const workspace = verdictWorkspace();
  const { file, root } = workspace;
  for (const packageName of ['pkg-a', 'pkg-b']) {
    const config = file('packages', packageName, 'tsconfig.json');
    const parsed = JSON.parse(readFileSync(config, 'utf8'));
    parsed.compilerOptions.noEmit = false;
    parsed.liminaOptions = { outputs: { rootDir: './src', outDir: './lib' } };
    writeFileSync(config, JSON.stringify(parsed));
  }
  const build = async (label: string) => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: root,
      args: ['check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false' },
      fixtureName: 'daemon-output',
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return readAnalysisProfile(output);
  };
  const initial = await build('initial');
  const run = governanceRun(workspace, true);
  await run('unchanged', 'source');
  const local = file('packages', 'pkg-a', 'src', 'local.ts');
  writeFileSync(local, 'export const local = 2;\n');
  await run('body', 'source');
  const body = await readAnalysisProfile(file('.limina', 'profiles', 'body'));
  expect(profileMetric(body, 'snapshot.source-projects-observed')).toBe(1);
  const next = await build('build');
  expect(profileMetric(next, 'snapshot.session-candidate')).toBe(1);
  expect(next.decisions).not.toContainEqual(
    expect.objectContaining({ layer: 'analysis-snapshot', outcome: 'corrupt' }),
  );
  expect(profileMetric(next, 'program-roots')).toBeLessThan(
    profileMetric(initial, 'program-roots'),
  );
  const declarations = file('.limina', 'dts');
  const outputs = readdirSync(declarations, {
    encoding: 'utf8',
    recursive: true,
  })
    .filter((entry) => path.basename(entry) === 'local.d.ts')
    .map((entry) => readFileSync(path.join(declarations, entry), 'utf8'));
  expect(outputs).toContainEqual(expect.stringContaining('local = 2'));
});

it('rejects a backdated rewrite of an unselected parent block after a bounded Source edit', async () => {
  const workspace = verdictWorkspace();
  const { file, root } = workspace;
  const writer = await runLimina({
    cwd: root,
    args: ['check', '--force'],
    env: { ...environment, LIMINA_DAEMON: 'false' },
    fixtureName: 'daemon-parent',
  });
  expect(writer.code, writer.stdout + writer.stderr).toBe(0);
  const directory = file('.limina', 'cache', 'analysis-v2');
  const [name] = readdirSync(directory);
  const index = path.join(directory, name!, 'index.liminainfo');
  const original = readFileSync(index, 'utf8');
  const { storage } = JSON.parse(original) as AnalysisSnapshotIndex;
  const unrelated = storage.blocks.find(
    (block) =>
      block.kind === 'src' &&
      block.scope === file('packages', 'pkg-b', 'tsconfig.json'),
  );
  expect(unrelated).toBeDefined();
  const run = governanceRun(workspace, true);
  await run('open', 'source');
  const local = file('packages', 'pkg-a', 'src', 'local.ts');
  const edit = async (label: string, value: number) => {
    writeFileSync(local, `export const local = ${value};\n`);
    await run(label, 'source');
    return readAnalysisProfile(file('.limina', 'profiles', label));
  };
  const advanced = await edit('healthy', 2);
  expect(profileMetric(advanced, 'snapshot.source-projects-reused')).toBe(1);
  const block = analysisBlockPath(index, unrelated!);
  const stamp = statSync(block);
  const bytes = readFileSync(block);
  bytes[0] = bytes[0]! ^ 1;
  writeFileSync(block, bytes);
  utimesSync(block, stamp.atime, stamp.mtime);
  const repaired = await edit('corrupt', 3);
  expect(profileMetric(repaired, 'snapshot.source-projects-reused')).toBe(0);
  expect(profileMetric(repaired, 'program-roots')).toBeGreaterThan(1);
  expect(readFileSync(index, 'utf8')).toBe(original);
});

it.each([false, true])(
  'advances successive Source edits without replaying earlier roots and still checks new requests (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const source = (name: string) => file('packages', 'pkg-a', 'src', name);
    const profile = (label: string) =>
      readAnalysisProfile(file('.limina', 'profiles', label));
    await run('initial', 'source');
    const initial = await profile('initial');
    expect(profileMetric(initial, 'governance.source.projects')).toBe(2);
    expect(
      profileMetric(initial, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    // Both edits survive. After A then B, observing A a second time would
    // reveal a stale candidate, even if the verdict happened to be correct.
    for (const name of ['local.ts', 'index.ts']) {
      const input = source(name);
      const text = readFileSync(input, 'utf8');
      writeFileSync(input, text.replace('= 1;', '= 7;'));
      const metric = await run(name, 'source');
      const after = await profile(name);
      expect(profileMetric(after, 'program-roots')).toBe(1);
      expect(profileMetric(after, 'native.module-resolution.calls')).toBe(0);
      expect(metric('dirty-import-files')).toBe(0);
      if (!isDaemonEnabled) continue;
      expect(profileMetric(after, 'snapshot.source-projects-observed')).toBe(1);
      expect(profileMetric(after, 'snapshot.source-projects-reused')).toBe(1);
      expect(profileMetric(after, 'graph.locked-projects.prepared')).toBe(0);
      expect(profileMetric(after, 'source-config.live-parse.calls')).toBe(0);
    }
    const reader = source('reader.ts');
    const original = readFileSync(reader, 'utf8');
    writeFileSync(reader, `${original}import 'unlisted-package';\n`);
    const changed = await run('unauthorized', 'source', {
      code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
      locations: expect.arrayContaining([
        expect.objectContaining({ filePath: 'packages/pkg-a/src/reader.ts' }),
      ]),
    });
    expect(changed('authority.checked')).toBe(1);
    const expanded = await profile('unauthorized');
    expect(profileMetric(expanded, 'program-roots')).toBe(1);
    expect(
      profileMetric(expanded, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    // Equal-size bytes at an earlier mtime can also change birthtime on
    // some filesystems. The new decision must hold across either path.
    const old = statSync(reader);
    const replacement = `${original}/* clean import */\n`.padEnd(old.size, ' ');
    expect(Buffer.byteLength(replacement)).toBe(old.size);
    writeFileSync(reader, replacement);
    utimesSync(reader, old.atime, old.mtimeMs / 1000 - 1);
    await run('repaired', 'source');
  },
);

function linkedVerdictWorkspace() {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const manifest = file('packages', 'pkg-a', 'package.json');
  const consumer = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(
    manifest,
    JSON.stringify({
      ...consumer,
      dependencies: { '@verdict/pkg-b': '*' },
    }),
  );
  mkdirSync(file('node_modules', '@verdict'));
  symlinkSync(
    file('packages', 'pkg-b'),
    file('node_modules', '@verdict', 'pkg-b'),
    'junction',
  );
  return workspace;
}

it.each([false, true])(
  'reports linked private subpaths at the import and rejects malformed exports (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = linkedVerdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export * from './reader.js';\nexport { local as other } from '@verdict/pkg-b/helper';",
    );
    const manifest = file('packages', 'pkg-b', 'package.json');
    const provider = JSON.parse(readFileSync(manifest, 'utf8'));
    const expose = (target: string | null) =>
      writeFileSync(
        manifest,
        JSON.stringify({
          ...provider,
          exports: { './helper': target, './*': './src/*.ts' },
        }),
      );
    expose('./src/local.ts');
    expect((await run('public', 'source'))('exports.checked')).toBe(1);
    expose(null);
    const blocked = await run('private', 'source', {
      code: 'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED',
      locations: expect.arrayContaining([
        expect.objectContaining({
          filePath: 'packages/pkg-a/src/index.ts',
          label: 'import',
          line: 2,
        }),
        expect.objectContaining({
          filePath: 'packages/pkg-b/package.json',
          label: 'exports',
        }),
      ]),
    });
    expect(blocked('exports.checked')).toBe(1);
    expose('../invalid.ts');
    await run('invalid', 'source', { code: 'LIMINA_GRAPH_PREPARE_FAILED' });
    expose('./src/reader.ts');
    await run('restored', 'source');
  },
);

it.each([false, true])(
  'rechecks a runtime-only package export without resolving unchanged ES imports (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = linkedVerdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export * from './reader.js';\nconst helper = require('@verdict/pkg-b/helper');\n",
    );
    const manifest = file('packages', 'pkg-b', 'package.json');
    const provider = JSON.parse(readFileSync(manifest, 'utf8'));
    const observe = async (label: string, target: string | null) => {
      writeFileSync(
        manifest,
        JSON.stringify({ ...provider, exports: { './helper': target } }),
      );
      await run(
        label,
        'source',
        target === null
          ? 'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED'
          : undefined,
      );
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    // The provider's own reader depends on its package format. Only
    // that import and the consumer's require read the changed manifest.
    expect(await observe('initial', './src/index.ts')).toBe(4);
    expect(await observe('retargeted', './src/local.ts')).toBe(2);
    expect(await observe('private', null)).toBe(2);
    expect(await observe('restored', './src/index.ts')).toBe(2);
  },
);

it('keeps cross-package resolutions hot immediately after the first Knip run', async () => {
  const workspace = linkedVerdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export * from './reader.js'; export { local as other } from '@verdict/pkg-b';",
  );
  writeFileSync(
    file('packages', 'pkg-b', 'src', 'index.ts'),
    "export * from './reader.js';",
  );
  const cold = await run('initial', 'source');
  expect(cold('knip.processes')).toBe(2);
  expect(cold('phase.knip-source-usage')).toBeGreaterThan(0);
  expect(cold('phase.prepare-source-check-inputs')).toBeGreaterThan(0);
  const read = (label: string) =>
    readAnalysisProfile(file('.limina', 'profiles', label));
  expect(
    profileMetric(await read('initial'), 'native.module-resolution.calls'),
  ).toBe(5);
  const warm = await run('unchanged', 'source');
  expect(warm('knip.reused')).toBe(2);
  const profile = await read('unchanged');
  expect(profileMetric(profile, 'source-config.live-parse.calls')).toBe(0);
  expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(0);
});

it('stops Knip planning before fetching members when workspace selection is invalid', async () => {
  const workspace = verdictWorkspace();
  writeFileSync(
    workspace.file('limina.config.mjs'),
    `export default {source:{knip:{workspaces:{
      '@verdict/pkg-a':{
        entry:[{files:['packages/pkg-b/src/index.ts'],reason:'Other package'}],
        ignoreFiles:[{file:'packages/pkg-a/src/missing.ts',reason:'Missing file'}]
      },
      missing:{}
    }}}};`,
  );
  const run = governanceRun(workspace, true);
  const invalid = await run('invalid', 'source', {
    code: 'LIMINA_SOURCE_KNIP_CONFIG_INVALID',
    locations: [{ label: 'field', scope: 'source.knip.workspaces["missing"]' }],
  });
  expect(invalid('knip.members-transferred')).toBe(0);
  expect(invalid('knip.processes')).toBe(0);
});

it('validates Knip file policy after a package loses its last source project or is ignored', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  const config = file('packages', 'pkg-a', 'tsconfig.json');
  const project = readFileSync(config);
  writeFileSync(
    file('limina.config.mjs'),
    `export default {source:{knip:{workspaces:{'@verdict/pkg-a':{
      ignoreFiles:[{file:'packages/pkg-a/src/reader.ts',reason:'Loaded externally'}]
    }}}}};`,
  );
  for (const name of ['pkg-a', 'pkg-b'])
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  expect((await run('initial', 'source'))('knip.processes')).toBe(2);
  expect((await run('warm', 'source'))('knip.members-transferred')).toBe(0);
  rmSync(config);
  const invalid = 'LIMINA_SOURCE_KNIP_CONFIG_INVALID';
  expect((await run('retired', 'source', invalid))('knip.processes')).toBe(0);
  writeFileSync(config, project);
  writeFileSync(
    file('knip.json'),
    JSON.stringify({ ignoreWorkspaces: ['packages/pkg-a'] }),
  );
  expect((await run('ignored', 'source'))('knip.processes')).toBe(1);
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export * from './local.js';",
  );
  rmSync(file('packages', 'pkg-a', 'src', 'reader.ts'));
  await run('removed', 'source', invalid);
});

it('refreshes only the affected Knip cache when source size and mtime match', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  for (const name of ['pkg-a', 'pkg-b'])
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  const index = file('packages', 'pkg-a', 'src', 'index.ts');
  const stamp = new Date('2025-01-01T00:00:00Z');
  utimesSync(index, stamp, stamp);
  expect((await run('initial', 'source'))('knip.processes')).toBe(2);
  writeFileSync(index, "//port * from './reader.js';");
  utimesSync(index, stamp, stamp);
  const edited = await run('edited', 'source', 'LIMINA_SOURCE_UNUSED_MODULE');
  expect(edited('knip.processes')).toBe(1);
  expect(edited('knip.reused')).toBe(1);
});

it.each([false, true])(
  'isolates Knip package execution from plan reuse and retries only the failed package (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const config = file('limina.config.mjs');
    writeFileSync(config, 'export default {source:{knip:true}};');
    for (const name of ['pkg-a', 'pkg-b'])
      writeFileSync(
        file('packages', name, 'src', 'index.ts'),
        "export * from './reader.js';",
      );
    const cold = await run('cold', 'source');
    expect(cold('knip.processes')).toBe(2);
    if (isDaemonEnabled) {
      expect(cold('knip.members-transferred')).toBe(2);
      expect(existsSync(file('node_modules', '.cache'))).toBe(false);
      expect(existsSync(file('.limina', 'cache', 'knip-v1'))).toBe(true);
    }
    const warm = await run('warm', 'source');
    if (!isDaemonEnabled) expect(warm('knip.plans-reused')).toBe(2);
    expect(warm('knip.members-transferred')).toBe(0);
    expect(warm('knip.processes')).toBe(0);
    expect(warm('checks')).toBe(cold('checks'));

    const knipCacheDirectories = () => {
      const base = file('.limina', 'cache', 'knip-v1');
      if (!existsSync(base)) return [];
      const [configDirectory] = readdirSync(base);
      if (!configDirectory) return [];
      const configRoot = path.join(base, configDirectory);
      return readdirSync(configRoot).map((entry) =>
        path.join(configRoot, entry),
      );
    };
    const sentinels: string[] = [];
    if (isDaemonEnabled) {
      const directories = knipCacheDirectories();
      expect(directories).toHaveLength(2);
      for (const directory of directories) {
        const sentinel = path.join(directory, 'sentinel.txt');
        writeFileSync(sentinel, 'preserve');
        sentinels.push(sentinel);
      }
    }

    const local = file('packages', 'pkg-a', 'src', 'local.ts');
    writeFileSync(local, 'export const local = 42;');
    const body = await run('edited', 'source');
    if (isDaemonEnabled) {
      expect(body('knip.members-transferred')).toBe(1);
      // Ordinary source edit preserves both packages' Knip cache stores.
      expect(sentinels.every((sentinel) => existsSync(sentinel))).toBe(true);
    } else {
      expect(body('knip.plans-reused')).toBe(2);
      expect(body('knip.members-transferred')).toBe(0);
    }
    expect(body('knip.reused')).toBe(1);
    expect(body('knip.processes')).toBe(1);
    expect(body('checks')).toBe(cold('checks'));
    expect(body('scope.checked')).toBe(0);

    if (isDaemonEnabled) {
      // Invalidating pkg-a's source tsconfig clears only pkg-a's Knip cache.
      writeFileSync(
        file('packages', 'pkg-a', 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            noEmit: true,
            strict: true,
            strictNullChecks: true,
            types: [],
            lib: ['es5'],
          },
          include: ['src/**/*.ts'],
        }),
      );
      const tsconfigEdit = await run('tsconfig-edit', 'source');
      expect(tsconfigEdit('knip.reused')).toBe(1);
      expect(tsconfigEdit('knip.processes')).toBe(1);
      expect(tsconfigEdit('knip.members-transferred')).toBe(1);
      expect(sentinels.filter((sentinel) => existsSync(sentinel))).toHaveLength(
        1,
      );
    }

    writeFileSync(
      file('packages', 'pkg-a', 'src', 'extra.ts'),
      'export const extra = 1;',
    );
    const unused = 'LIMINA_SOURCE_UNUSED_MODULE';
    const added = await run('added', 'source', unused);
    if (isDaemonEnabled) {
      expect(added('knip.members-transferred')).toBe(1);
    } else {
      expect(added('knip.plans-reused')).toBe(1);
    }
    expect(added('knip.processes')).toBe(1);
    expect(added('scope.checked')).toBe(1);
    const retry = await run('retry', 'source', unused);
    if (isDaemonEnabled) {
      expect(retry('knip.members-transferred')).toBe(1);
    } else {
      expect(retry('knip.plans-reused')).toBe(2);
      expect(retry('knip.members-transferred')).toBe(0);
    }
    expect(retry('knip.processes')).toBe(1);
    writeFileSync(
      local,
      "export * from './extra.js'; export const local = 42;",
    );
    expect((await run('fixed', 'source'))('knip.processes')).toBe(1);
    writeFileSync(
      config,
      "export default {source:{knip:true},proof:{allowlist:[{glob:'examples/**/*.ts', reason:'examples'}]}};",
    );
    const policy = await run('policy', 'source');
    expect(policy('knip.processes')).toBe(isDaemonEnabled ? 2 : 0);
    expect(policy('scope.checked')).toBe(0);
    expect(policy('ownership.checked')).toBe(0);
    expect(policy('ipc-projects')).toBe(0);

    // Root knip.json change clears all daemon Knip governance marks and caches.
    writeFileSync(
      file('knip.json'),
      JSON.stringify({ ignoreWorkspaces: ['packages/pkg-b'] }),
    );
    const shrink = await run('shrink', 'source');
    expect(shrink('knip.targets')).toBe(1);
    expect(shrink('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(shrink('knip.processes')).toBe(isDaemonEnabled ? 1 : 0);
    rmSync(file('knip.json'));
    const expand = await run('expand', 'source');
    expect(expand('knip.targets')).toBe(2);
    expect(expand('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(expand('knip.processes')).toBe(isDaemonEnabled ? 2 : 1);
  },
);

it.each([false, true])(
  'tracks an exported Knip entry outside direct membership and keeps its peer cached (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('limina.config.mjs'),
      'export default {source:{knip:true}};',
    );
    for (const name of ['reader.ts', 'local.ts'])
      rmSync(file('packages', 'pkg-a', 'src', name));
    writeFileSync(
      file('packages', 'pkg-b', 'src', 'index.ts'),
      "export * from './reader.js';",
    );
    writeFileSync(
      file('packages', 'pkg-a', 'package.json'),
      JSON.stringify({
        name: '@verdict/pkg-a',
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts', './script': './scripts/use.ts' },
        dependencies: { '@verdict/pkg-b': 'workspace:*' },
      }),
    );
    mkdirSync(file('packages', 'pkg-a', 'scripts'));
    const entry = file('packages', 'pkg-a', 'scripts', 'use.ts');
    const used = "export * from '@verdict/pkg-b';";
    const unused = 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY';
    writeFileSync(entry, used);
    expect((await run('initial', 'source'))('knip.processes')).toBe(2);
    expect((await run('warm', 'source'))('knip.processes')).toBe(0);
    writeFileSync(entry, 'export const value = 1;');
    const edited = await run('changed', 'source', unused);
    expect(edited('knip.processes')).toBe(1);
    if (!isDaemonEnabled) expect(edited('knip.plans-reused')).toBe(2);
    expect(edited('scope.checked')).toBe(0);
    writeFileSync(entry, used);
    expect((await run('restored', 'source'))('knip.processes')).toBe(1);
    rmSync(entry);
    expect((await run('removed', 'source', unused))('knip.processes')).toBe(1);
  },
);

it.each([false, true])(
  'rechecks only the consumer of a declared Vite HTML entry (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('limina.config.mjs'),
      "export default {source:{knip:{workspaces:{'@verdict/pkg-a':{cache:{dependencies:['./index.html']}}}}}};",
    );
    const vite = createRequire(import.meta.url).resolve('vite/package.json');
    symlinkSync(path.dirname(vite), file('node_modules', 'vite'), 'junction');
    const manifest = file('packages', 'pkg-a', 'package.json');
    const app = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(
      manifest,
      JSON.stringify({ ...app, devDependencies: { vite: '*' } }),
    );
    writeFileSync(
      file('packages', 'pkg-b', 'src', 'index.ts'),
      "export * from './reader.js';",
    );
    const html = file('packages', 'pkg-a', 'index.html');
    writeFileSync(html, '<script type="module" src="/src/reader.ts"></script>');
    expect((await run('cold', 'source'))('knip.processes')).toBe(2);
    writeFileSync(file('packages', 'pkg-a', 'notes.json'), '{}');
    expect((await run('unrelated', 'source'))('knip.reused')).toBe(2);
    writeFileSync(html, '<script type="module" src="/src/local.ts"></script>');
    const changed = await run(
      'changed',
      'source',
      'LIMINA_SOURCE_UNUSED_MODULE',
    );
    expect(changed('knip.processes')).toBe(1);
    expect(changed('knip.reused')).toBe(1);
    expect(changed('scope.checked')).toBe(0);
  },
);

it.each([false, true])(
  'clears Knip cache and reruns packages with cache: false while reusing siblings (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    for (const name of ['pkg-a', 'pkg-b']) {
      writeFileSync(
        file('packages', name, 'src', 'index.ts'),
        "export * from './reader.js';",
      );
    }
    const configPath = file('limina.config.mjs');
    writeFileSync(configPath, 'export default {source:{knip:true}};');
    expect((await run('seed', 'source'))('knip.processes')).toBe(2);

    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: workspace.root,
    });
    const packageACacheDirectory = resolveKnipPackageCacheDirectory({
      configPath,
      namespace,
      packageDirectory: file('packages', 'pkg-a'),
    });
    const packageBCacheDirectory = resolveKnipPackageCacheDirectory({
      configPath,
      namespace,
      packageDirectory: file('packages', 'pkg-b'),
    });
    if (isDaemonEnabled) {
      expect(existsSync(packageACacheDirectory)).toBe(true);
      expect(existsSync(packageBCacheDirectory)).toBe(true);
    } else {
      mkdirSync(packageACacheDirectory, { recursive: true });
      writeFileSync(path.join(packageACacheDirectory, 'stale.json'), '{}');
    }

    writeFileSync(
      configPath,
      "export default {source:{knip:{workspaces:{'@verdict/pkg-a':{cache:false}}}}};",
    );
    const firstUncached = await run('uncached-first', 'source');
    expect(firstUncached('knip.processes')).toBe(isDaemonEnabled ? 2 : 1);
    expect(firstUncached('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(existsSync(packageACacheDirectory)).toBe(false);
    if (isDaemonEnabled) {
      expect(existsSync(packageBCacheDirectory)).toBe(true);
    }

    const secondUncached = await run('uncached-second', 'source');
    expect(secondUncached('knip.processes')).toBe(1);
    expect(secondUncached('knip.reused')).toBe(1);
    expect(existsSync(packageACacheDirectory)).toBe(false);
  },
);

it('retains package Knip cache invalidation across an intervening graph check with prewarm enabled', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  for (const name of ['pkg-a', 'pkg-b']) {
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  }
  const run = async (label: string, domain: 'graph' | 'source') => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: workspace.root,
      args: [domain, 'check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'true' },
      fixtureName: 'knip-prewarm-invalidation',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const profile = await readAnalysisProfile(output);
    return (metric: string) =>
      profileMetric(profile, `governance.source.${metric}`);
  };
  const knipCacheDirectories = () => {
    const base = file('.limina', 'cache', 'knip-v1');
    const [configDirectory] = readdirSync(base);
    const configRoot = path.join(base, configDirectory!);
    return readdirSync(configRoot).map((entry) => path.join(configRoot, entry));
  };

  expect((await run('cold', 'source'))('knip.processes')).toBe(2);
  const directories = knipCacheDirectories();
  expect(directories).toHaveLength(2);
  const sentinels = directories.map((directory) => {
    const sentinel = path.join(directory, 'sentinel.txt');
    writeFileSync(sentinel, 'preserve');
    return sentinel;
  });

  // Invalidate pkg-a's source tsconfig, consume the batch via graph check,
  // then make an ordinary source edit before running source check.
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        noEmit: true,
        strict: true,
        strictNullChecks: true,
        types: [],
        lib: ['es5'],
      },
      include: ['src/**/*.ts'],
    }),
  );
  await run('intervening-graph', 'graph');
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'local.ts'),
    'export const local = 99;',
  );
  const after = await run('after-source', 'source');
  expect(after('knip.reused')).toBe(1);
  expect(after('knip.processes')).toBe(1);
  expect(after('knip.members-transferred')).toBe(1);
  // pkg-a's cache must still be cleared despite the intervening graph check;
  // pkg-b's cache sentinel stays intact.
  expect(sentinels.filter((sentinel) => existsSync(sentinel))).toHaveLength(1);
});

it('keeps Knip aliases scoped to the importing Source Config, including missing mappings', async () => {
  const workspace = verdictWorkspace(['pkg-a']);
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  const project = (...parts: string[]) => file('packages', 'pkg-a', ...parts);
  const put = (name: string, content: string) =>
    writeFileSync(project('src', name), content);
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:true,runtimeModules:['...','local-x','local-x/*']}};",
  );
  writeFileSync(
    project('package.json'),
    JSON.stringify({
      name: '@verdict/pkg-a',
      type: 'module',
      exports: { './a': './src/index.ts', './b': './src/reader.ts' },
    }),
  );
  const route = (names: string[]) =>
    writeFileSync(
      project('tsconfig.json'),
      JSON.stringify({
        files: [],
        references: names.map((name) => ({ path: `./tsconfig.${name}.json` })),
      }),
    );
  const configure = (
    name: string,
    entry: string,
    target: string,
    key: string,
  ) =>
    writeFileSync(
      project(`tsconfig.${name}.json`),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          types: [],
          lib: ['es5'],
          paths: { [key]: [`./src/${target}`] },
        },
        files: [`src/${entry}`, `src/${target}`],
      }),
    );
  const denied = 'LIMINA_SOURCE_UNUSED_MODULE';
  const unused = () => {
    const snapshot = JSON.parse(
      readFileSync(file('.limina', 'source-check', 'last-run.json'), 'utf8'),
    );
    return snapshot.issues
      .map((item: { filePath: string }) => item.filePath)
      .sort((a: string, b: string) => a.localeCompare(b));
  };
  const source = "export { local } from 'local-x/foo';";
  put('another.ts', 'export const local=2;');
  route(['a', 'b']);
  configure('a', 'index.ts', 'local.ts', 'local-x/*');
  configure('b', 'reader.ts', 'another.ts', 'local-x/foo');
  put('index.ts', source);
  put('reader.ts', source);
  expect((await run('both', 'source'))('knip.processes')).toBe(1);
  put('reader.ts', 'export const local=1;');
  await run('single', 'source', denied);
  expect(unused()).toEqual(['packages/pkg-a/src/another.ts']);
  configure('a', 'index.ts', 'local.ts', 'local-x/foo');
  put('reader.ts', source);
  await run('same-key', 'source');
  route(['b', 'a']);
  await run('reversed', 'source');
  configure('b', 'reader.ts', 'another.ts', 'other');
  put('index.ts', 'export const local=1;');
  await run('unmapped', 'source', denied);
  expect(unused()).toEqual([
    'packages/pkg-a/src/another.ts',
    'packages/pkg-a/src/local.ts',
  ]);
});

it.each([false, true])(
  'retries only failed import rules after a first-run policy violation (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    function configure(isAllowed: boolean, reason?: string) {
      const source = {
        forbidCrossPackageRelativeImports: true,
        runtimeModules: isAllowed ? ['fixture-runtime'] : [],
        rules: reason
          ? [
              {
                from: 'tsconfig.json',
                deny: [{ dep: 'fixture-runtime', reason }],
              },
            ]
          : [],
      };
      writeFileSync(
        file('limina.config.mjs'),
        `export default ${JSON.stringify({ source })};`,
      );
    }
    async function resolutions(label: string) {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    }
    writeFileSync(
      file('src', 'index.ts'),
      "import './local.js';\nimport 'fixture-runtime';",
    );
    writeFileSync(file('src', 'local.ts'), 'export {};');
    configure(false);
    const missing = 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED';
    const first = await run('first', 'source', missing);
    expect(first('relative.checked')).toBe(1);
    expect(first('authority.checked')).toBe(1);
    expect(await resolutions('first')).toBeGreaterThan(0);
    const repeat = await run('repeat', 'source', missing);
    expect(await resolutions('repeat')).toBe(0);
    expect(repeat('relative.checked')).toBe(0);
    expect(repeat('region.checked')).toBe(0);
    expect(repeat('authority.checked')).toBe(1);
    expect(repeat('checks')).toBe(first('checks'));
    configure(true);
    const allowed = await run('allowed', 'source');
    expect(await resolutions('allowed')).toBe(0);
    expect(allowed('relative.checked')).toBe(0);
    expect(allowed('authority.checked')).toBe(1);
    configure(true, 'policy rule');
    const denied = 'LIMINA_SOURCE_DEPENDENCY_DENIED';
    const deny = await run('denied', 'source', denied);
    expect(deny('rules.checked')).toBe(2);
    configure(true, 'new reason');
    const renamed = await run('renamed', 'source', denied);
    expect(renamed('rules.checked')).toBe(1);
    expect(renamed('authority.checked')).toBe(0);
    expect(renamed('relative.checked')).toBe(0);
    expect(await resolutions('renamed')).toBe(0);
    configure(false);
    const revoked = await run('revoked', 'source', missing);
    expect(revoked('authority.checked')).toBe(1);
    expect(revoked('rules.checked')).toBe(0);
    expect(revoked('relative.checked')).toBe(0);
    expect(await resolutions('revoked')).toBe(0);
  },
);

it.each([false, true])(
  'checks only affected exports and deny selections with unchanged importers (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace(['pkg-a', 'pkg-b', 'pkg-c']);
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const manifest = (name: string, fields: object) =>
      writeFileSync(
        file('packages', name, 'package.json'),
        JSON.stringify({
          name: `@verdict/${name}`,
          type: 'module',
          private: true,
          ...fields,
        }),
      );
    const provider = (local: string | null, other: string | null) =>
      manifest('pkg-b', {
        exports: { './*': './src/*.ts', './local': local, './other': other },
      });
    const entry = './src/local.ts';
    provider(entry, null);
    manifest('pkg-a', { dependencies: { '@verdict/pkg-b': 'workspace:*' } });
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export { local } from '@verdict/pkg-b/local';",
    );
    writeFileSync(
      file('packages', 'pkg-a', 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          paths: { '@verdict/pkg-b/*': ['../pkg-b/src/*.ts'] },
        },
        include: ['src/**/*.ts'],
      }),
    );
    const cold = await run('cold', 'source');
    expect(cold('exports.checked')).toBe(1);
    provider(entry, './src/index.ts');
    const unrelated = await run('unrelated', 'source');
    expect(unrelated('exports.checked')).toBe(0);
    expect(unrelated('ipc-projects')).toBe(0);
    provider(null, './src/index.ts');
    const blocked = await run(
      'blocked',
      'source',
      'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED',
    );
    expect(blocked('exports.checked')).toBe(1);
    expect(blocked('scope.checked')).toBe(0);
    if (isDaemonEnabled) expect(blocked('ipc-projects')).toBe(1);
    provider(entry, './src/index.ts');
    await run('restored', 'source');
    const restrict = (name: string) =>
      writeFileSync(
        file('limina.config.mjs'),
        `export default {source:{rules:[{from:'packages/${name}/tsconfig.json',deny:[{dep:'@verdict/pkg-b',reason:'no package imports'}]}]}};`,
      );
    restrict('pkg-c');
    const allowed = await run('allowed', 'source');
    expect(allowed('rules.checked')).toBe(1);
    if (isDaemonEnabled) expect(allowed('ipc-projects')).toBe(1);
    const resolutions = async (label: string) => {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    expect(await resolutions('allowed')).toBe(0);
    restrict('pkg-a');
    const denied = await run(
      'denied',
      'source',
      'LIMINA_SOURCE_DEPENDENCY_DENIED',
    );
    expect(await resolutions('denied')).toBe(0);
    if (isDaemonEnabled) expect(denied('ipc-projects')).toBe(2);
    expect(denied('rules.checked')).toBe(2);
    expect(denied('exports.checked')).toBe(0);
    expect(denied('ownership.checked')).toBe(0);
  },
);

it.each([false, true])(
  'shares TypeScript classification under tsgo and still rechecks physical resources (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace(['pkg-a']);
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    mkdirSync(file('node_modules', '@typescript'));
    symlinkSync(
      path.dirname(
        createRequire(import.meta.url).resolve(
          '@typescript/native-preview/package.json',
        ),
      ),
      file('node_modules', '@typescript', 'native-preview'),
      'junction',
    );
    writeFileSync(
      file('limina.config.mjs'),
      'export default {regions:{checkers:{auto:{useTsgo:true}}}};',
    );
    const sourcePath = (name: string) => file('packages', 'pkg-a', 'src', name);
    const entry = "import './theme.css';\nexport * from './reader.js';\n";
    writeFileSync(sourcePath('index.ts'), entry);
    writeFileSync(sourcePath('theme.d.ts'), "declare module '*.css';\n");
    writeFileSync(sourcePath('theme.css'), 'body {}');
    const observe = async (label: string, issue?: string) => {
      await run(label, 'source', issue);
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(profileMetric(profile, 'typescript-resolution.calls'), label).toBe(
        0,
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    expect(await observe('initial')).toBeGreaterThan(0);
    expect(await observe('warm')).toBe(0);
    writeFileSync(sourcePath('index.ts'), `${entry}export const n = 1;\n`);
    expect(await observe('body')).toBe(0);
    rmSync(sourcePath('theme.css'));
    await observe('missing', 'LIMINA_SOURCE_RESOURCE_MODULE_NOT_FOUND');
    writeFileSync(sourcePath('theme.css'), 'body {}');
    await observe('restored');
  },
);

it.each([false, true])(
  'uses current Source Config observations for unchanged requests and resolves a retargeted import once (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const initial = await run('initial', 'source');
    const reader = file('packages', 'pkg-a', 'src', 'reader.ts');
    const observe = async (label: string, calls: number, programs = 0) => {
      const outcome = await run(label, 'source');
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(profileMetric(profile, 'source-config.live-parse.calls')).toBe(0);
      expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(
        calls,
      );
      if (!isDaemonEnabled) {
        const creations = profile.work.filter(
          (work) => work.op === 'native-program-create',
        );
        expect(creations, label).toHaveLength(programs);
      }
      expect(outcome('region.checked')).toBe(calls);
      expect(outcome('checks')).toBe(initial('checks'));
    };
    await run('primed', 'source');
    await observe('noop', 0);
    writeFileSync(
      reader,
      "export { local } from './local.js'; export const n = 5;",
    );
    await observe('body', 0, 1);
    writeFileSync(
      reader,
      "export { value_pkg_a } from './index.js'; export const n = 5;",
    );
    await observe('retargeted', 1, 1);
    await observe('retargeted-warm', 0);
    if (!isDaemonEnabled) {
      const cache = file('.limina', 'cache', 'source-analysis-v1');
      const [bucket] = readdirSync(cache);
      const index = path.join(cache, bucket!, 'index.liminainfo');
      writeFileSync(index, 'broken');
      await observe('corrupt-index', 0, 2);
      await observe('repaired', 0);
    }
    expect(existsSync(file('.limina', 'cache', 'analysis-v2'))).toBe(false);
  },
);

it('keeps the invalid output field visible when Source repeats a Proof preparation failure', async () => {
  const workspace = fixture();
  const config = workspace.file('tsconfig.json');
  const input = JSON.parse(readFileSync(config, 'utf8'));
  input.liminaOptions = { outputs: { rootDir: 9 } };
  writeFileSync(config, JSON.stringify(input));
  const run = governanceRun(workspace, true);
  await run('invalid-proof', 'proof', 'liminaOptions.outputs.rootDir');
  await run('invalid-source', 'source', 'liminaOptions.outputs.rootDir');
  input.liminaOptions.outputs.rootDir = 'src';
  writeFileSync(config, JSON.stringify(input));
  await run('fixed-source', 'source');
});

it.each([false, true])(
  'keeps standalone Source on source inputs and reserves output work for a later build (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file, root } = workspace;
    writeFileSync(
      file('limina.config.mjs'),
      "export default {pipelines:{only:['source:check']}};",
    );
    const write = (target: string) =>
      writeFileSync(
        file('src', 'index.ts'),
        `export { value } from "./local.js";\nconst util = require("${target}");\n`,
      );
    const config = {
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        rootDir: 'src',
        outDir: 'lib',
      },
      include: ['src/**/*.ts'],
      liminaOptions: { outputs: { rootDir: 'src', outDir: 'lib' } },
    };
    writeFileSync(file('tsconfig.json'), JSON.stringify(config));
    writeFileSync(file('src', 'local.ts'), 'export const value = 1;');
    writeFileSync(file('src', 'util.ts'), 'export const util = 2;');
    write('./util.js');
    const run = governanceRun(workspace, isDaemonEnabled);
    const inspect = async (label: string, calls: number, issue?: string) => {
      const result = await run(label, 'source', issue);
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(
        profileMetric(profile, 'native.module-resolution.calls'),
        label,
      ).toBe(calls);
      if (label === 'warm' || label === 'body')
        expect(
          profileMetric(profile, 'source-config.live-parse.calls'),
          label,
        ).toBe(0);
      expect(profile.graphs.some((graph) => graph.purpose === 'complete')).toBe(
        false,
      );
      expect(
        profile.work.some(
          (work) => work.op === 'graph.validate.declaration-contexts',
        ),
      ).toBe(false);
      return result;
    };
    await inspect('initial', 2);
    await inspect('warm', 0);
    writeFileSync(file('src', 'local.ts'), 'export const value = 3;');
    expect((await inspect('body', 0))('region.checked')).toBe(0);
    write('missing-runtime');
    await inspect('denied', 1, 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED');
    await inspect(
      'still-denied',
      0,
      'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    );
    write('./util.js');
    await inspect('restored', 1);
    const cache = file('.limina', 'cache', 'analysis-v2');
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
    const output = file('.limina', 'profiles', 'build');
    const build = await runLimina({
      cwd: root,
      fixtureName: 'governance-output',
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      args: ['graph', 'prepare', '--profile-output', output],
    });
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const prepared = await readAnalysisProfile(output);
    expect(prepared.graphs.some((graph) => graph.purpose === 'complete')).toBe(
      true,
    );
    expect(existsSync(file('.limina', 'manifest.json'))).toBe(true);

    const [name] = readdirSync(cache);
    const index = path.join(cache, name!, 'index.liminainfo');
    const original = readFileSync(index);
    // The build can restore a compiler context with no runtime queries.
    // Keep its baseline, then reuse new Source reads beside it.
    await run('after-build', 'source');
    await inspect('after-build-warm', 0);
    writeFileSync(file('src', 'local.ts'), 'export const value = 4;');
    await inspect('after-build-body', 0);
    const location = file('.limina', 'profiles', 'only');
    const only = await runLimina({
      cwd: root,
      fixtureName: 'source-only',
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      args: ['check', 'only', '--profile-output', location],
    });
    expect(only.code, only.stdout + only.stderr).toBe(0);
    const named = await readAnalysisProfile(location);
    expect(named.graphs.some((graph) => graph.purpose === 'complete')).toBe(
      false,
    );
    expect(readFileSync(index)).toEqual(original);
  },
);

it.each([false, true])(
  'replays direct Checker config reads and refreshes only changed selectors or inherited inputs (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const base = file('packages', 'pkg-a', 'base.json');
    const config = file('packages', 'pkg-a', 'tsconfig.json');
    const include = (pattern: string) =>
      writeFileSync(base, JSON.stringify({ include: [pattern] }));
    include('src/**/*.ts');
    writeFileSync(
      config,
      JSON.stringify({
        extends: './base.json',
        compilerOptions: { types: [], lib: ['es5'], module: 'NodeNext' },
      }),
    );
    // Discovery only needs the output declaration. Looking up its target
    // before the compiler scope is known would reparse pkg-b on every edit.
    const sibling = file('packages', 'pkg-b', 'tsconfig.json');
    const siblingConfig = JSON.parse(readFileSync(sibling, 'utf8'));
    writeFileSync(
      sibling,
      JSON.stringify({
        ...siblingConfig,
        liminaOptions: { outputs: { rootDir: 'src', outDir: 'lib' } },
      }),
    );
    const parses = async (label: string) =>
      profileMetric(
        await readAnalysisProfile(file('.limina', 'profiles', label)),
        'source-config.live-parse.calls',
      );
    const before = await run('before', 'proof');
    expect(before('covered')).toBe(6);
    expect(await parses('before')).toBe(2);
    const added = file('packages', 'pkg-a', 'src', 'new.ts');
    writeFileSync(added, 'export const x = 3;');
    const more = await run('new', 'proof');
    expect(more('covered')).toBe(7);
    expect(more('membership.compared')).toBe(1);
    expect(await parses('new')).toBe(1);
    if (isDaemonEnabled) {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', 'new'),
      );
      // Only the directory with the new file needs a fresh listing.
      expect(
        profileMetric(profile, 'workspace.descriptor.source-candidates'),
      ).toBe(4);
      expect(
        profileMetric(profile, 'workspace.descriptor.source-candidates-reused'),
      ).toBe(3);
    }
    include('src/index.ts');
    const changed = await run(
      'changed',
      'proof',
      'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
    );
    expect(changed('covered')).toBe(4);
    expect(await parses('changed')).toBe(1);
    if (isDaemonEnabled) {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', 'changed'),
      );
      expect(
        profileMetric(profile, 'workspace.descriptor.source-candidates'),
      ).toBe(0);
      expect(
        profileMetric(profile, 'workspace.descriptor.source-candidates-reused'),
      ).toBe(7);
    }
    include('src/**/*.ts');
    rmSync(added);
    const final = await run('restored', 'proof');
    expect(final('covered')).toBe(6);
    expect(await parses('restored')).toBe(1);
    await run('noop', 'proof');
    expect(await parses('noop')).toBe(0);
  },
);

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
    1,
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

it('rejects conflicting direct implementations in Core before executing Source rules', async () => {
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
  const latest = await execute(root, [
    'check',
    '--issues',
    '--format',
    'json',
    '--invocation',
    readdirSync(file('.limina', 'check', 'invocations'))[0]!.replace(
      /\.json$/u,
      '',
    ),
  ]);
  expect(JSON.parse(latest).issues).toContainEqual(
    expect.objectContaining({
      code: 'LIMINA_GRAPH_DUPLICATE_SOURCE_OWNER',
      filePath: 'packages/pkg-a/src/index.ts',
    }),
  );
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'governance.source.import-authority.checked'),
  ).toBe(0);
  expect(profileMetric(profile, 'governance.source.ipc-projects')).toBe(0);
});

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

it('accepts multiple leaves without imposing a separate default configuration role', async () => {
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
  expect(result.code, result.stderr + result.stdout).toBe(0);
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
  // Only A used the declaration. B's import of C and C's clean project still qualify.
  expect(profileMetric(profile, 'governance.source.dirty-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.source.hit-projects')).toBe(2);
  expect(profileMetric(profile, 'governance.source.ipc-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.source.authority.checked')).toBe(1);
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
      12,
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
    expect(profileMetric(cold, 'governance.proof.coverage.reused')).toBe(0);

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
    expect(profileMetric(clean, 'governance.proof.coverage.reused')).toBe(1);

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
    expect(profileMetric(edited, 'governance.proof.coverage.reused')).toBe(1);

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
    expect(profileMetric(forced, 'governance.proof.coverage.reused')).toBe(0);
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

it.each([
  ['@verdict/pkg-b/missing', 'LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED'],
  ['@verdict/pkg-b/js', 'missing-type-entry'],
  ['@verdict/pkg-b/outside', 'LIMINA_GRAPH_WORKSPACE_IMPORT_OUTSIDE_GRAPH'],
])(
  'checks workspace imports without a derived edge for %s',
  async (specifier, diagnostic) => {
    const { root, file } = verdictWorkspace();
    const consumer = file('packages', 'pkg-a', 'package.json');
    const manifest = JSON.parse(readFileSync(consumer, 'utf8'));
    writeFileSync(
      consumer,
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
      file('packages', 'pkg-b', 'package.json'),
      JSON.stringify({
        name: '@verdict/pkg-b',
        private: true,
        type: 'module',
        exports: { './js': './index.js', './outside': './outside.ts' },
      }),
    );
    for (const name of ['index.js', 'outside.ts']) {
      writeFileSync(file('packages', 'pkg-b', name), 'export const value = 1;');
    }
    const source = file('packages', 'pkg-a', 'src', 'index.ts');
    const original = readFileSync(source, 'utf8');
    await execute(root, ['graph', 'check']);
    writeFileSync(source, `export { value } from '${specifier}';`);
    const check = (isDaemonEnabled: boolean) =>
      runLimina({
        cwd: root,
        args: ['graph', 'check', '--verbose'],
        env: { ...environment, LIMINA_DAEMON: String(isDaemonEnabled) },
        fixtureName: 'daemon',
      });
    for (const isDaemonEnabled of [true, true, false]) {
      const result = await check(isDaemonEnabled);
      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stderr).toContain(specifier);
    }
    writeFileSync(source, original);
    await execute(root, ['graph', 'check']);
  },
);

it('rejects a source config with no inputs even when the reference edges stay unchanged', async () => {
  const { root, file } = verdictWorkspace();
  const sourceConfig = file('packages', 'pkg-a', 'tsconfig.json');
  const original = readFileSync(sourceConfig, 'utf8');
  await execute(root, ['graph', 'check']);
  writeFileSync(
    sourceConfig,
    JSON.stringify({ ...JSON.parse(original), include: ['missing/**/*.ts'] }),
  );
  const result = await runLimina({
    cwd: root,
    args: ['graph', 'check', '--verbose'],
    env: environment,
    fixtureName: 'daemon',
  });
  expect(result.code, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain('TS18003');
  writeFileSync(sourceConfig, original);
  await execute(root, ['graph', 'check']);
});

it('replays unmatched graph rule warnings once on a project reference cache hit', async () => {
  const { root, file } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    `export default { graph: { rules: [{
      from: 'absent/**/tsconfig.json',
      deny: { refs: [{ path: 'other/**/tsconfig.json', reason: 'denied' }] }
    }] } };`,
  );
  const profile = file('.limina', 'profiles', 'warm');
  for (const profileArguments of [[], ['--profile-output', profile]]) {
    const result = await runLimina({
      cwd: root,
      args: ['graph', 'check', ...profileArguments],
      env: environment,
      fixtureName: 'daemon',
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(
      result.stderr.match(
        /Graph rule pattern .+ matched 0 active source configs\./g,
      ),
    ).toEqual([
      'Graph rule pattern "absent/**/tsconfig.json" at graph.rules[0].from matched 0 active source configs.',
      'Graph rule pattern "other/**/tsconfig.json" at graph.rules[0].deny.refs[0].path matched 0 active source configs.',
    ]);
  }
  const skipped = await readAnalysisProfile(profile);
  expect(
    profileMetric(skipped, 'governance.graph.project-references.hit'),
  ).toBe(1);
});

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
  expect(graphResult.stderr).toMatch(
    /import: packages[\\/]pkg-a[\\/]src[\\/]index\.ts:1/,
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
