import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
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
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { liminaBinPath, runLimina } from '../helpers/run-limina';

it.each(['workspace-bound', 'committed', 'finish-approved', 'command-ended'])(
  'does not replay the Checker or publish twice after losing the %s reply',
  async (phase) => {
    const { root, file, status } = fixture();
    const lostReply = fileURLToPath(
      new URL('../helpers/daemon-lost-reply.mjs', import.meta.url),
    );
    const result = await runLimina({
      cwd: root,
      args: ['check'],
      entry: {
        executable: process.execPath,
        args: [lostReply, 'client', phase, liminaBinPath],
      },
      env: environment,
      fixtureName: 'daemon-lost-reply',
    });
    const isAborted = phase === 'finish-approved';
    expect(result.code, result.stderr + result.stdout).toBe(isAborted ? 1 : 0);
    if (isAborted) expect(result.stderr).toContain('Daemon disconnected');
    expect(await status()).toMatchObject({ running: true, requests: 1 });
    const events = readFileSync(file('events.log'), 'utf8')
      .trimEnd()
      .split('\n');
    expect(events).toHaveLength(3);
    expect(events).toEqual(
      expect.arrayContaining(['admitted', 'checker', phase]),
    );
    expect(readFileSync(file('calls'), 'utf8')).toBe('check\n');
    const latest = JSON.parse(
      readFileSync(file('.limina', 'check', 'latest-attempt.json'), 'utf8'),
    );
    expect(latest.sequence).toBe(1);
    const attempt = file(
      '.limina',
      'check',
      'attempts',
      latest.attemptId,
      'status.json',
    );
    expect(JSON.parse(readFileSync(attempt, 'utf8'))).toMatchObject({
      sequence: 1,
      status: isAborted ? 'aborted' : 'completed',
      inventoryPublished: !isAborted,
    });
    expect(existsSync(file('.limina', 'check', 'last-run.json'))).toBe(
      !isAborted,
    );
  },
);

it('keeps missing and unavailable inventory machine-readable on interactive stdout without a daemon', async () => {
  const { root, file, status } = fixture();
  const entry = terminalEntry(file('terminal.mjs'));
  const read = async (code: number, ...arguments_: string[]) => {
    const result = await runLimina({
      cwd: root,
      entry,
      env: interactiveEnvironment,
      args: ['check', '--issues', ...arguments_],
      fixtureName: 'inventory-output',
    });
    expect(result.code, result.stderr).toBe(code);
    return result.stdout;
  };
  expect(JSON.parse(await read(0, '--format', 'json'))).toMatchObject({
    status: 'missing',
    issues: [],
  });
  expect(await read(0, '--format=ndjson')).toBe('\n');
  mkdirSync(file('.limina', 'check'), { recursive: true });
  writeFileSync(file('.limina', 'check', 'latest-attempt.json'), '{');
  expect(JSON.parse(await read(1, '--format=json'))).toMatchObject({
    status: 'latest-attempt-corrupt',
  });
  expect(JSON.parse(await read(1, '--format', 'ndjson'))).toMatchObject({
    type: 'inventory-status',
    status: 'latest-attempt-corrupt',
  });
  expect(await status()).toMatchObject({ running: false });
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

function linkedVerdictWorkspace() {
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
  return { root, file };
}

function controlledDaemon(root: string, target: string, other?: string) {
  const helper = fileURLToPath(
    new URL('../helpers/controlled-daemon.mjs', import.meta.url),
  );
  const server = fileURLToPath(
    new URL('../../dist/daemon-process.js', import.meta.url),
  );
  const child = spawn(
    process.execPath,
    [helper, root, '', '', server, target, ...(other ? [other] : [])],
    {
      cwd: root,
      env: { ...process.env, ...environment },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  );
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exit = once(child, 'close');
  const stop = async () => {
    // Keep the control pipe open until the server has released its owner record.
    try {
      await execute(root, ['daemon', 'stop']);
    } catch (error) {
      if (child.exitCode === null && !child.signalCode) child.kill();
      const [code, signal] = await exit;
      throw new Error(
        `Controlled daemon stop failed (code=${code}, signal=${signal})\n${stderr}`,
        { cause: error },
      );
    }
    expect(await exit, stderr).toEqual([0, null]);
  };
  const lines = createInterface({ input: child.stdout! })[
    Symbol.asyncIterator
  ]();
  const control = async (action: 'probe' | 'release' | 'other') => {
    child.stdin!.write(`${action}\n`);
    expect((await lines.next()).value).toBe('ready');
  };
  const ready = Promise.race([once(child, 'message'), exit]);
  return { control, pid: child.pid, ready, stop };
}

const uncovered = 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE';
const unexported = 'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED';
it.each([
  ['check', 'silent', uncovered],
  ['proof', 'silent', uncovered],
  ['proof', 'mixed', uncovered],
  ['graph', 'silent', 'LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED'],
  ['source', 'silent', unexported],
  ['source', 'mixed', unexported],
] as const)(
  'uses current inputs for %s before watcher delivery (%s)',
  async (command, delivery, issue) => {
    const isImportEdit = command === 'graph' || command === 'source';
    const { root, file } = isImportEdit ? linkedVerdictWorkspace() : fixture();
    const target = isImportEdit
      ? file('packages', 'pkg-a', 'src', 'index.ts')
      : file('scripts', 'extra.ts');
    const other =
      delivery === 'mixed'
        ? file(isImportEdit ? 'packages/pkg-b/src/local.ts' : 'src/index.ts')
        : undefined;
    const good = "export { value_pkg_b } from '@verdict/pkg-b';";
    const bad = isImportEdit
      ? good.replace('pkg-b', 'pkg-b/missing')
      : 'export const extra = 1;';
    const save = (contents: string) => {
      writeFileSync(target, contents.padEnd(bad.length));
      if (isImportEdit) utimesSync(target, 1, 1);
    };
    if (isImportEdit) save(good);
    else mkdirSync(file('scripts'));

    const arguments_ = command === 'check' ? ['check'] : [command, 'check'];
    const status = async () =>
      JSON.parse(await execute(root, ['daemon', 'status', '--json']));
    const check = async (expected: 0 | 1, ...flags: string[]) => {
      const result = await runLimina({
        cwd: root,
        env: environment,
        args: [...arguments_, ...flags],
        fixtureName: 'daemon-before-delivery',
      });
      const text = result.stdout + result.stderr;
      expect(result.code, text).toBe(expected);
      if (expected) expect(text).toContain(issue);
      else expect(text).not.toContain(issue);
      if (command !== 'check') return;
      const report = JSON.parse(
        await execute(root, ['check', '--issues', '--format', 'json']),
      );
      expect(report.run.result).toBe(expected ? 'failed' : 'passed');
      if (expected) expect(report.issues).toMatchObject([{ code: issue }]);
      else expect(report.issues).toEqual([]);
    };
    const { control, pid, ready, stop } = controlledDaemon(root, target, other);
    const deliverOtherEdit = async () => {
      if (!other) return;
      appendFileSync(other, '\n// unrelated edit\n');
      await control('other');
    };
    try {
      expect((await ready)[0]).toBe('ready');
      await check(0);
      await control('probe');
      const before = await status();
      expect(before.pid).toBe(pid);
      await check(0);
      expect((await status()).prewarm.attempts).toBe(before.prewarm.attempts);

      save(bad);
      await deliverOtherEdit();
      await check(1);
      await control('release');
      await control('release');
      await check(1);
      if (isImportEdit) save(good);
      else rmSync(target);
      await deliverOtherEdit();
      await check(0);
      await control('release');
      await check(0);
      if (command === 'check') {
        writeFileSync(target, 'export const extra = 2;');
        await check(1, '--force');
      }
      expect(await status()).toMatchObject({
        pid,
        requests: command === 'check' ? 7 : 6,
      });
    } finally {
      await stop();
    }
  },
);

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

it.each(['check', 'graph', 'source'])(
  'rejects a newly matching broken package before idle %s preparation can commit',
  async (lane) => {
    const { root, file } = verdictWorkspace(['pkg-a']);
    // The new package itself cannot wake the old subscription here. A body
    // edit in A must not certify its old workspace, even on the Source path.
    writeFileSync(
      file('limina.config.mjs'),
      `export default { regions: { scope: { exclude: [
      { kind: 'workspace-package', include: ['.'], reason: 'Packages only.' }
    ] } } };`,
    );
    const arguments_ = lane === 'check' ? ['check'] : [lane, 'check'];
    const status = async () =>
      JSON.parse(await execute(root, ['daemon', 'status', '--json']));
    await execute(root, arguments_);
    const before = await status();
    mkdirSync(file('packages', 'new'));
    writeFileSync(file('packages', 'new', 'package.json'), '{"name":"new"}');
    writeFileSync(
      file('packages', 'new', 'tsconfig.json'),
      '{"extends":"./missing.json"}',
    );
    writeFileSync(
      file('packages', 'new', 'index.ts'),
      'export const value = 2;',
    );
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      'export const value_pkg_a: number = 2;',
    );
    let idle = await status();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (
        idle.prewarm.failed > before.prewarm.failed ||
        idle.prewarm.completed > before.prewarm.completed
      )
        break;
      idle = await status();
    }
    expect(idle.prewarm.failed).toBeGreaterThan(before.prewarm.failed);
    expect(idle.prewarm).toMatchObject({
      completed: before.prewarm.completed,
      consumedThrough: before.prewarm.consumedThrough,
      pending: true,
    });
    expect(idle.lastBatch.status).toBe('failed');
    const invalid = await runLimina({
      cwd: root,
      args: arguments_,
      env: environment,
      fixtureName: 'daemon-member-rejection',
    });
    expect(invalid.code).toBe(1);
    expect(invalid.stdout + invalid.stderr).toContain('TS5083');
    rmSync(file('packages', 'new'), { recursive: true });
    await execute(root, arguments_);
    expect(await status()).toMatchObject({
      pid: before.pid,
      prewarm: { pending: false },
    });
  },
);

it.each([false, true])(
  'admits new members independently of lockfile invalidation with the root excluded (declared %s)',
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
        fixtureName: 'daemon-workspace-members',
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
    await check(true);
    const admitted = await status();
    expect(admitted.pid).toBe(before.pid);
    expect(admitted.configResets).toBe(before.configResets);
    expect(admitted.journal.version).toBeGreaterThan(before.journal.version);
    expect(admitted.prewarm.attempts).toBeGreaterThan(before.prewarm.attempts);
    // An unrelated edit must not lose the new package's finding.
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'more.ts'),
      'export const more = true;',
    );
    await check(true);
    writeFileSync(
      file('package-lock.json'),
      '{"lockfileVersion":3,"packages":{"":{},"packages/new":{}}}',
    );
    await check(true);
    expect((await status()).configResets).toBe(
      before.configResets + Number(declared),
    );
    await check(true, true);
    rmSync(file('packages', 'new'), { recursive: true });
    await check(false);
    await check(false);
    expect(await status()).toMatchObject({
      pid: before.pid,
      watch: { missingRoots: 0, degraded: false },
    });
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

it('discards the old analysis after the Checker changes a managed declaration and still diagnoses its consumers', async () => {
  const { root, file } = linkedVerdictWorkspace();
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

it('routes standalone checker build through the shared daemon, ignores soft graph.rules denials, and rejects declaration cycles', async () => {
  const { root, file } = linkedVerdictWorkspace();
  const status = async () =>
    JSON.parse(await execute(root, ['daemon', 'status', '--json']));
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
