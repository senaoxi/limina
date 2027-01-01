import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import {
  environment,
  fixture,
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { liminaBinPath, runLimina } from '../helpers/run-limina';

async function runCli(
  cwd: string,
  arguments_: readonly string[],
  extraEnvironment?: NodeJS.ProcessEnv,
) {
  return runLimina({
    cwd,
    args: arguments_,
    env: { ...environment, ...extraEnvironment },
    fixtureName: 'daemon-profile-ui',
  });
}

async function waitForPrewarmCommit(
  cwd: string,
  previousCompleted: number,
  extraEnvironment?: NodeJS.ProcessEnv,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await runCli(
      cwd,
      ['daemon', 'status', '--json'],
      extraEnvironment,
    );
    expect(result.code, result.stderr).toBe(0);
    const status = JSON.parse(result.stdout) as {
      prewarm?: { completed: number; active: boolean };
    };
    if (
      status.prewarm !== undefined &&
      status.prewarm.completed > previousCompleted &&
      !status.prewarm.active
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for background prewarm batch to commit.');
}

it('renders the four-stage daemon Flow UI on warm check, preserves graph export stdout and 7 Core facts, and keeps LIMINA_PROFILE=1 silent', async () => {
  const { root, file } = fixture();
  const outCold = file('.limina', 'profiles', 'cold');
  const outWarm = file('.limina', 'profiles', 'warm');

  const cold = await runCli(root, ['check', '--profile-output', outCold], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(cold.code, cold.stdout + cold.stderr).toBe(0);
  expect(cold.stderr).toContain('1. Regions');
  expect(cold.stderr).toContain('4. Governance rules');

  const warm = await runCli(root, ['check', '--profile-output', outWarm], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(warm.code, warm.stdout + warm.stderr).toBe(0);
  expect(warm.stderr).not.toContain('Analysis cache: unavailable');
  expect(warm.stderr).not.toContain('Project inventory not-started');
  expect(warm.stderr).not.toContain('Complete graph preparation not observed');
  expect(warm.stderr).toContain('bind warm (batch requested & consumed)');
  expect(warm.stderr).toContain('1. Regions');
  expect(warm.stderr).toContain(
    '0 pending journal changes at bind (reused active daemon snapshot)',
  );
  expect(warm.stderr).toContain('2. Source config parsing & semantic work');
  expect(warm.stderr).toContain('3. Governance data structures');
  expect(warm.stderr).toContain('derived-reference-graph · reused');
  expect(warm.stderr).toContain('4. Governance rules');
  expect(warm.stderr).toContain('graph:routes · cache: daemon hit');
  expect(warm.stderr).toContain('proof:source-coverage · cache: daemon hit');
  expect(warm.stderr).toContain('source:import-authority · cache: daemon hit');

  const warmProfile = await readAnalysisProfile(outWarm);
  expect(warmProfile.schemaVersion).toBe(2);
  expect(warmProfile.incremental).toBeUndefined();

  // graph export --profile keeps stdout byte-identical and reports all 7 dependency-graph Core facts (incl. config).
  const plainExport = await runCli(root, [
    'graph',
    'export',
    '--view',
    'source',
  ]);
  const profiledExport = await runCli(root, [
    'graph',
    'export',
    '--view',
    'source',
    '--profile',
  ]);
  expect(plainExport.code, plainExport.stderr).toBe(0);
  expect(profiledExport.code, profiledExport.stderr).toBe(0);
  expect(profiledExport.stdout).toBe(plainExport.stdout);
  const coreFactsLine = profiledExport.stderr
    .split('\n')
    .find((line) => line.includes('Core facts (from SubscriptionPlan):'));
  expect(coreFactsLine).toBeDefined();
  for (const product of [
    'workspace',
    'config',
    'membership',
    'occurrence',
    'native',
    'framework',
    'runtime-only',
  ]) {
    expect(coreFactsLine).toContain(product);
  }

  const silent = await runCli(root, ['check'], {
    LIMINA_PROFILE: '1',
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(silent.code, silent.stdout + silent.stderr).toBe(0);
  expect(silent.stderr).toBe('');
});

it('preserves prior background prewarm attribution across an interleaved standalone proof check', async () => {
  const { root, file, status } = fixture();
  const prewarmEnvironment = { LIMINA_DAEMON_PREWARM_DEBOUNCE_MS: '50' };
  const initial = await runCli(root, ['check'], prewarmEnvironment);
  expect(initial.code, initial.stdout + initial.stderr).toBe(0);
  const before = (await status()) as { prewarm: { completed: number } };

  writeFileSync(file('src', 'index.ts'), 'export const value: number = 99;\n');
  await waitForPrewarmCommit(
    root,
    before.prewarm.completed,
    prewarmEnvironment,
  );

  // Interleaved standalone proof check does not request batch analysis and must not swallow prewarm attribution.
  const proof = await runCli(
    root,
    ['proof', 'check', '--profile'],
    prewarmEnvironment,
  );
  expect(proof.code, proof.stdout + proof.stderr).toBe(0);
  expect(proof.stderr).toContain('batch analysis not requested');
  expect(proof.stderr).toContain(
    'Prior background prewarm (not consumed by this command): unobserved',
  );

  // Subsequent check consumes the batch and must still disclose the prior background prewarm.
  const check = await runCli(root, ['check', '--profile'], prewarmEnvironment);
  expect(check.code, check.stdout + check.stderr).toBe(0);
  expect(check.stderr).toContain('Prior background prewarm: unobserved');
  expect(check.stderr).toContain(
    'Prior background prewarm project work: unobserved',
  );
});

it('separates live config parsing from proof membership reuse and handles proof config reset without a baseline batch', async () => {
  const { root, file } = fixture();
  const first = await runCli(root, ['proof', 'check'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(first.code, first.stdout + first.stderr).toBe(0);

  // Edit compiler option `strict`: forces live config parse while membership stays reused.
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: false,
      },
      include: ['src/**/*.ts'],
    }),
  );
  const strictEdit = await runCli(root, ['proof', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(strictEdit.code, strictEdit.stdout + strictEdit.stderr).toBe(0);
  expect(strictEdit.stderr).toContain('Live config parses: 1 config');
  expect(strictEdit.stderr).toContain('tsconfig.json · project · parsed');
  expect(strictEdit.stderr).toContain(
    'Proof membership projection: 0 updated, 1 reused, 0 removed',
  );
  expect(strictEdit.stderr).toContain('proof-ancestor-entry not subscribed');

  // Edit limina.config.mjs proof setting: triggers config reset with batch analysis not requested.
  writeFileSync(
    file('limina.config.mjs'),
    'export default { proof: { requireAncestorEntry: true } };\n',
  );
  const configReset = await runCli(root, ['proof', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(configReset.code, configReset.stdout + configReset.stderr).toBe(0);
  expect(configReset.stderr).toContain('config reset');
  expect(configReset.stderr).toContain(
    'Config reset (batch analysis not requested for this command; foreground batches: 0)',
  );
});

it('reports shared source-checkpoint timing separately, marks directory-only manifest updates unchanged, detects package removal, and respects cache:false', async () => {
  const { root, file } = verdictWorkspace(['pkg-a', 'pkg-b', 'pkg-c']);

  const warmSeed = await runCli(root, ['source', 'check'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(warmSeed.code, warmSeed.stdout + warmSeed.stderr).toBe(0);

  // Dual-project body edits trigger a shared source-checkpoint without changing manifest slices.
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'local.ts'),
    'export const local = 2;\n',
  );
  writeFileSync(
    file('packages', 'pkg-b', 'src', 'local.ts'),
    'export const local = 3;\n',
  );
  const checkpoint = await runCli(root, ['source', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(checkpoint.code, checkpoint.stdout + checkpoint.stderr).toBe(0);
  expect(checkpoint.stderr).toContain(
    'Shared source-checkpoint delta: 2 affected configs',
  );
  expect(checkpoint.stderr).toContain(
    'packages/pkg-a/tsconfig.json · incremental (source-checkpoint · timing shared above)',
  );
  expect(checkpoint.stderr).toContain(
    'packages/pkg-b/tsconfig.json · incremental (source-checkpoint · timing shared above)',
  );
  expect(checkpoint.stderr).toContain(
    'source-projects-manifest · unchanged (0 added, 0 removed, 0 modified',
  );
  expect(checkpoint.stderr).toContain('directory version advanced');

  // Removing a workspace package reports removed > 0, updated status, and retired memos.
  rmSync(file('packages', 'pkg-c'), { recursive: true, force: true });
  const removed = await runCli(root, ['source', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(removed.code, removed.stdout + removed.stderr).toBe(0);
  expect(removed.stderr).toMatch(
    /source-projects-manifest · updated \(\d+ added, [1-9]\d* removed/u,
  );
  expect(removed.stderr).toMatch(/[1-9]\d* retired memos?/u);

  // cache: false must never claim downstream cache preserved and executes rules on client.
  writeFileSync(
    file('limina.config.mjs'),
    'export default { cache: false };\n',
  );
  const noCacheWarm = await runCli(root, ['source', 'check'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(noCacheWarm.code, noCacheWarm.stdout + noCacheWarm.stderr).toBe(0);
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'local.ts'),
    'export const local = 4;\n',
  );
  const noCache = await runCli(root, ['source', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(noCache.code, noCache.stdout + noCache.stderr).toBe(0);
  expect(noCache.stderr).toContain('cache disabled');
  expect(noCache.stderr).not.toContain('downstream cache preserved');
  expect(noCache.stderr).toContain('source:tsconfig-scope · cache: miss');
});

it('counts receipt RPCs on local verdict reuse after daemon restart and sanitizes external extends paths', async () => {
  const { root, file } = verdictWorkspace(['pkg-a', 'pkg-b']);
  const externalTemplate = path.join(
    tmpdir(),
    'limina-external-extends-secret-',
  );
  const externalDirectory = realpathSync.native(mkdtempSync(externalTemplate));
  onTestFinished(() => {
    rmSync(externalDirectory, { recursive: true, force: true });
  });
  const externalBase = path.join(
    externalDirectory,
    'tsconfig.external-secret.json',
  );
  writeFileSync(
    externalBase,
    JSON.stringify({
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        strict: true,
        noEmit: true,
      },
    }),
  );
  const relativeExtends = path
    .relative(file('packages', 'pkg-a'), externalBase)
    .split(path.sep)
    .join('/');
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.json'),
    JSON.stringify({
      extends: relativeExtends,
      include: ['src/**/*.ts'],
    }),
  );

  // Seed disk verdicts + daemon.
  const seed = await runCli(root, ['source', 'check'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(seed.code, seed.stdout + seed.stderr).toBe(0);

  // Restart daemon to clear in-memory memo cache while retaining disk verdicts.
  const stop = await runCli(root, ['daemon', 'stop']);
  expect(stop.code, stop.stderr).toBe(0);

  const outReuse = file('.limina', 'profiles', 'reuse');
  const reused = await runCli(
    root,
    ['source', 'check', '--profile-output', outReuse],
    { LIMINA_DAEMON_PREWARM: 'false' },
  );
  expect(reused.code, reused.stdout + reused.stderr).toBe(0);
  expect(reused.stderr).toContain(
    'source:tsconfig-scope · cache: local verdict hit (0 daemon + 2 local / 2)',
  );
  expect(reused.stderr).toContain('4 calls: 2 req + 2 receipt');
  expect(reused.stderr).not.toContain('limina-external-extends-secret');
  expect(reused.stderr).not.toContain('tsconfig.external-secret.json');

  // Verify JSON profile also never leaks the external path.
  const profileJson = readFileSync(
    path.join(
      outReuse,
      `${(await readAnalysisProfile(outReuse)).invocation.id}.json`,
    ),
    'utf8',
  );
  expect(profileJson).not.toContain('limina-external-extends-secret');
  expect(profileJson).not.toContain('tsconfig.external-secret.json');
});

it('reports dedicated Knip package selection and execution separately from memo skips', async () => {
  const { root, file } = verdictWorkspace(['pkg-a', 'pkg-b']);
  writeFileSync(
    file('limina.config.mjs'),
    'export default { source: { knip: true } };\n',
  );
  for (const name of ['pkg-a', 'pkg-b']) {
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';\n",
    );
  }
  const seed = await runCli(root, ['source', 'check'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(seed.code, seed.stdout + seed.stderr).toBe(0);

  // Body edit in pkg-a keeps regular Source memo rules skipped while Knip executes only pkg-a.
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'local.ts'),
    'export const local = 42;\n',
  );
  const edited = await runCli(root, ['source', 'check', '--profile'], {
    LIMINA_DAEMON_PREWARM: 'false',
  });
  expect(edited.code, edited.stdout + edited.stderr).toBe(0);
  expect(edited.stderr).toContain('source:routes · cache: daemon hit');
  expect(edited.stderr).toContain('source:tsconfig-scope · cache: daemon hit');
  expect(edited.stderr).toContain(
    'source:project-ownership · cache: daemon hit',
  );
  expect(edited.stderr).toContain('source:import-policy · cache: daemon hit');
  expect(edited.stderr).toContain(
    'source:import-authority · cache: daemon hit',
  );
  expect(edited.stderr).toContain(
    'knip selection: 1 pending, 1 reused / 2 targets',
  );
  expect(edited.stderr).toContain(
    'source:knip · packages: 1/2 reused, 1 executed',
  );
});

it('links changed inputs to configuration cache decisions, file work and subscribed slices without tracing', async () => {
  const { root, file } = verdictWorkspace(['alpha', 'beta', 'untouched']);
  const check = async () => {
    const result = await runCli(root, ['check', '--profile'], {
      LIMINA_DAEMON_PREWARM: 'false',
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return result.stderr;
  };
  await check();
  const warm = await check();
  for (const name of ['alpha', 'beta', 'untouched']) {
    expect(warm).toContain(`packages/${name}/tsconfig.json · snapshot reused`);
  }
  writeFileSync(
    file('packages', 'alpha', 'src', 'local.ts'),
    'export const local = 2;\n',
  );
  writeFileSync(
    file('packages', 'beta', 'src', 'new.ts'),
    'export const extra = 3;\n',
  );
  const edited = await check();
  expect(edited).toContain(
    'packages/alpha/tsconfig.json · config cache hit · full (lookup, root-changed)',
  );
  expect(edited).toContain(
    'packages/beta/tsconfig.json · config cache miss · incremental (root-added)',
  );
  expect(edited).toContain('root-query-changed');
  expect(edited).toContain(
    'packages/untouched/tsconfig.json · config cache hit · project reused',
  );
  expect(edited).toContain('root-changed · packages/alpha/src/local.ts');
  expect(edited).toContain('root-added · packages/beta/src/new.ts');
  expect(edited).toContain('packages/beta/src/new.ts · added');
  expect(edited).toContain(
    'packages/beta/src/local.ts · runtime dependency preparation',
  );
  expect(edited).toContain('source-tsconfig-scope · updated');
  expect(edited).toContain('source-import-policy · unchanged');
  expect(edited).toContain('source:tsconfig-scope · cache: partial');
  expect(edited).not.toMatch(/(?:[4-9]|\d{2,})\/3 projects/u);
});

it('keeps compiler diagnostics on the command error and out of the daemon profile', async () => {
  const { root, file } = fixture();
  const config = file('tsconfig.json');
  const base = file('invalid-profile-base.json');
  writeFileSync(
    base,
    JSON.stringify({ compilerOptions: { module: 'INVALID_PROFILE_MODULE' } }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      extends: './invalid-profile-base.json',
      include: ['src/**/*.ts'],
    }),
  );
  for (const command of ['graph', 'proof']) {
    const result = await runCli(root, [command, 'check', '--profile'], {
      LIMINA_DAEMON_PREWARM: 'false',
    });
    expect(result.code, result.stdout + result.stderr).toBe(1);
    const [error, report] = result.stderr.split('Limina Analysis Profile', 2);
    expect(error).toContain('invalid-profile-base.json');
    expect(report).toContain('1. Regions');
    expect(report).not.toContain('INVALID_PROFILE_MODULE');
    expect(report).not.toContain('TS6046');
  }
});

const startupFault = fileURLToPath(
  new URL('../helpers/daemon-startup-fault.mjs', import.meta.url),
);

it.each([
  'directory',
  'listen-sync',
  'listen-async',
  'publish-owner',
  'connect',
])(
  'keeps a permission failure at %s private to this invocation',
  async (phase) => {
    const { file, root, status, run } = fixture();
    const isConnect = phase === 'connect';
    if (isConnect) await run('graph', 'check');
    const before = await status();
    expect(before.running).toBe(isConnect);
    const stage = isConnect ? 'connect' : 'startup';
    for (const code of ['EACCES', 'EPERM']) {
      const isVerbose = code === 'EPERM';
      const directory = file('.limina', 'profiles', code);
      const {
        code: exitCode,
        stderr,
        stdout,
      } = await runLimina({
        cwd: root,
        env: environment,
        entry: {
          executable: process.execPath,
          args: [startupFault, 'parent', phase, code, liminaBinPath],
        },
        args: [
          'graph',
          'check',
          '--trace-incremental',
          '--profile-output',
          directory,
          ...(isVerbose ? ['--verbose'] : []),
        ],
        fixtureName: 'daemon-startup-permission',
      });
      expect(exitCode, stderr + stdout).toBe(0);
      const detail = isVerbose && !isConnect ? ` [${phase}]` : '';
      expect(stderr).toContain(
        `Daemon fallback (${stage}: permission-denied${detail}; ran locally)`,
      );
      expect(stderr + stdout).not.toContain('private fault detail');
      const profile = await readAnalysisProfile(directory);
      expect(profile.schemaVersion).toBe(2);
      expect(
        profileMetric(profile, `daemon.fallback.${stage}.permission-denied`),
      ).toBe(1);
      expect(
        profile.incremental?.local.events
          .filter(({ event }) => event.kind === 'daemon-fallback')
          .map(({ event }) => event),
      ).toEqual([
        { kind: 'daemon-fallback', stage, code: 'permission-denied' },
      ]);
      const after = await status();
      expect(after.running).toBe(before.running);
      expect(after.pid).toBe(before.pid);
      expect(after.requests).toBe(before.requests);
      expect(JSON.stringify(after)).not.toContain('permission-denied');
    }
    expect(readFileSync(file('calls'), 'utf8')).toBe(
      'graph\n'.repeat(isConnect ? 3 : 2),
    );
    if (isConnect) return;
    const replies = readFileSync(file('startup.log'), 'utf8')
      .trimEnd()
      .split('\n');
    expect(replies.map((line) => JSON.parse(line))).toEqual(
      Array.from({ length: 2 }, () => ({
        kind: 'startup-failed',
        phase,
        code: 'permission-denied',
      })),
    );
  },
);
