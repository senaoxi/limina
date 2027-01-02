import { projects } from '@limina/ecosystem-ci';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { replayFile } from './daemon-replay';
import { measurePairs, type WalltimeRun } from './paired-walltime';
import {
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
  readAnalysisCacheIndexState,
} from './walltime-harness';

test('daemon replay confines edits to regular files in a disposable workspace', (t) => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-replay-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'copy');
  mkdirSync(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'file.ts'), '');
  const shared = path.join(temporary, 'outside.ts');
  writeFileSync(shared, '');
  linkSync(shared, path.join(root, 'shared.ts'));
  symlinkSync(temporary, path.join(root, 'link'), 'junction');
  for (const file of [
    '../outside.ts',
    'dir/../../outside.ts',
    '/root.ts',
    'link/outside.ts',
    'shared.ts',
    'src',
    'file.ts/child.ts',
    'nested/node_modules/a.ts',
    '.git/config',
    '.limina/cache/file',
  ])
    assert.throws(() => replayFile(root, file), {
      code: 'ERR_ASSERTION',
      message: file,
    });
  assert.equal(replayFile(root, 'file.ts'), path.join(root, 'file.ts'));
  assert.equal(
    replayFile(root, 'src/new.ts'),
    path.join(root, 'src', 'new.ts'),
  );
});

function writeAnalysisCacheIndex(
  fixtureRoot: string,
  revision: string,
  blockKeys: readonly string[] = ['b1'],
): void {
  const indexPath = path.join(
    fixtureRoot,
    '.limina/cache/analysis-v2/fixture-hash/index.liminainfo',
  );
  mkdirSync(path.dirname(indexPath), { recursive: true });
  const blocks = Object.fromEntries(
    blockKeys.map((key) => [key, { bytes: 12 }]),
  );
  writeFileSync(
    indexPath,
    JSON.stringify({
      header: { revision },
      storage: { blocks },
    }),
  );
}

function writeCheckSnapshot(
  fixtureRoot: string,
  overrides: {
    readonly issues?: unknown[];
    readonly result?: string;
    readonly startedAt?: string;
    readonly status?: string;
    readonly tasks?: {
      readonly issueTask: string;
      readonly label: string;
      readonly state: string;
    }[];
  } = {},
): void {
  const snapshotPath = path.join(fixtureRoot, '.limina/check/last-run.json');
  mkdirSync(path.dirname(snapshotPath), { recursive: true });
  writeFileSync(
    snapshotPath,
    JSON.stringify({
      command: 'limina check',
      createdAt: '2026-12-11T00:00:00.000Z',
      issues: overrides.issues ?? [],
      run: {
        command: 'limina check',
        createdAt: '2026-12-11T00:00:00.000Z',
        result: overrides.result ?? 'passed',
        startedAt: overrides.startedAt ?? '2026-12-11T00:00:01.000Z',
        tasks: overrides.tasks ?? [
          {
            issueTask: 'graph:check',
            label: 'graph:check',
            state: 'passed',
          },
        ],
      },
      status: overrides.status ?? 'completed',
      version: 12,
    }),
  );
}

test('observeGraphPrepareArtifacts validates generated configs and detects warm cache revision drift', (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-graph-prepare-oracle-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));

  const configPath = path.join(
    work,
    '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.dts.json',
  );
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, '{"references":[]}\n');
  writeAnalysisCacheIndex(work, 'rev-1', ['b1', 'b2']);

  const cold = observeGraphPrepareArtifacts(work);
  assert.equal(cold.generatedConfigCount, 1);
  assert.equal(cold.cacheRevision, 'rev-1');
  assert.equal(cold.cacheBlockCount, 2);

  // Unchanged warm graph prepare must pass.
  const warm = observeGraphPrepareArtifacts(work, cold);
  assert.equal(warm.generatedGraphDigest, cold.generatedGraphDigest);
  assert.equal(warm.cacheRevision, cold.cacheRevision);

  // Silent cache republish on warm run must fail.
  writeAnalysisCacheIndex(work, 'rev-2', ['b1', 'b2']);
  assert.throws(
    () => observeGraphPrepareArtifacts(work, cold),
    /republished analysis cache/u,
  );

  // Generated tsconfig drift on warm run must fail.
  writeAnalysisCacheIndex(work, 'rev-1', ['b1', 'b2']);
  writeFileSync(configPath, '{"references":[{"path":"../core"}]}\n');
  assert.throws(
    () => observeGraphPrepareArtifacts(work, cold),
    /altered generated tsconfig artifacts/u,
  );
});

test('observeCheckSnapshot enforces passed tasks, semantic cache presence, and revision matching', (t) => {
  const work = mkdtempSync(path.join(tmpdir(), 'limina-check-oracle-'));
  t.after(() => rmSync(work, { force: true, recursive: true }));

  // All-disabled tasks must fail even when result is passed.
  writeCheckSnapshot(work, {
    tasks: [
      {
        issueTask: 'checker:typecheck',
        label: 'checker:typecheck',
        state: 'disabled',
      },
    ],
  });
  assert.throws(() => observeCheckSnapshot(work), /at least one passed task/u);

  // Semantic task without published persistent cache must fail.
  writeCheckSnapshot(work, {
    tasks: [
      {
        issueTask: 'graph:check',
        label: 'graph:check',
        state: 'passed',
      },
    ],
  });
  assert.throws(
    () => observeCheckSnapshot(work),
    /published persistent analysis cache/u,
  );

  // Command-only pipeline does not require semantic cache unless requested.
  writeCheckSnapshot(work, {
    tasks: [
      {
        issueTask: 'command',
        label: 'custom-command',
        state: 'passed',
      },
    ],
  });
  const commandOnly = observeCheckSnapshot(work);
  assert.equal(commandOnly.cacheRevision, null);
  assert.equal(commandOnly.passedTasks, 1);

  // Semantic task with published cache passes and validates expected revision.
  writeCheckSnapshot(work, {
    startedAt: '2026-12-11T00:00:02.000Z',
    tasks: [
      {
        issueTask: 'graph:check',
        label: 'graph:check',
        state: 'passed',
      },
    ],
  });
  writeAnalysisCacheIndex(work, 'rev-check-1');
  const semantic = observeCheckSnapshot(work, {
    expectedCacheRevision: 'rev-check-1',
    previousStartedAt: '2026-12-11T00:00:01.000Z',
  });
  assert.equal(semantic.cacheRevision, 'rev-check-1');
  assert.equal(readAnalysisCacheIndexState(work)?.indexCount, 1);

  assert.throws(
    () =>
      observeCheckSnapshot(work, {
        expectedCacheRevision: 'rev-other',
      }),
    /republished analysis cache/u,
  );
});

test('paired CLI runs use a compatible base for each suite and accept only full commit overrides', (t) => {
  const action = parseYaml(
    readFileSync(
      new URL(
        '../../../.github/actions/paired-walltime/action.yml',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const [resolve, checkout] = action.runs.steps;
  assert.equal(resolve.env.BASE_SHA, '${{ github.event.inputs.baseline }}');
  assert.equal(resolve.env.SUITE, '${{ inputs.suite }}');
  assert.equal(checkout.with.ref, `\${{ steps.${resolve.id}.outputs.sha }}`);
  if (process.platform === 'win32') return;

  const work = mkdtempSync(path.join(tmpdir(), 'limina-base-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = path.join(work, 'output');
  function select(sha: string, suite = 'pnpm') {
    execFileSync('bash', ['-c', resolve.run], {
      cwd: work,
      env: { BASE_SHA: sha, SUITE: suite, GITHUB_OUTPUT: output },
      stdio: 'pipe',
    });
  }
  select('');
  select('', 'vue');
  const override = 'a'.repeat(40);
  select(override);
  for (const invalid of [
    'main',
    'b9566b76',
    '0'.repeat(40),
    `${override}\nsha=main`,
  ]) {
    assert.throws(
      () => select(invalid),
      /Expected a full baseline commit SHA/u,
    );
  }
  assert.equal(
    readFileSync(output, 'utf8'),
    `sha=4f9baef6b7548a35cd4ffc32eb95301ad08c9da7\nsha=b9566b76713a556d48787b3620e9dd927367979d\nsha=${override}\n`,
  );
});

function workflow(name: string) {
  return parseYaml(
    readFileSync(
      new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    ),
  );
}

test('CodSpeed measures CPU only, with compatibility and manual timings in separate workflows', () => {
  const cpu = workflow('codspeed');
  assert.deepEqual(Object.keys(cpu.jobs), ['simulation']);
  const record = cpu.jobs.simulation.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('CodSpeedHQ/action@'),
  );
  assert.equal(record.with.mode, 'simulation');
  assert.equal(record.with.run, 'pnpm run bench');
  const downstream = Object.keys(projects);
  const manual = workflow('performance');
  assert.deepEqual(manual.on.workflow_dispatch.inputs.suite.options, [
    'all',
    'vue',
    ...downstream,
  ]);
  assert.deepEqual(Object.keys(manual.on), ['workflow_dispatch']);
  assert.ok(
    manual.jobs.compare.steps.some(
      (step: { uses?: string }) =>
        step.uses === './.github/actions/paired-walltime',
    ),
  );
  const ecosystem = workflow('ecosystem-ci');
  assert.deepEqual(ecosystem.on.workflow_dispatch.inputs.project.options, [
    'all',
    ...downstream,
  ]);
  assert.deepEqual(
    new Set(Object.keys(ecosystem.on)),
    new Set(['push', 'schedule', 'workflow_dispatch', 'workflow_call']),
  );
  const trigger = workflow('ecosystem-ci-trigger');
  assert.deepEqual(trigger.on, { issue_comment: { types: ['created'] } });
  assert.deepEqual(trigger.permissions, {});
  assert.equal(trigger.jobs.run.uses, './.github/workflows/ecosystem-ci.yml');
  assert.deepEqual(trigger.jobs.run.permissions, { contents: 'read' });
  assert.equal(trigger.jobs.run.secrets, undefined);
  for (const job of [trigger.jobs.request, trigger.jobs.report]) {
    assert.ok(job.steps.every((step: { uses?: string }) => !step.uses));
  }
  const checkout = ecosystem.jobs.test.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('actions/checkout@'),
  );
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.ref, '${{ inputs.candidate || github.sha }}');
  assert.equal(ecosystem.jobs.test.strategy['fail-fast'], false);
  for (const flow of [ecosystem, manual]) {
    assert.deepEqual(flow.permissions, { contents: 'read' });
    assert.doesNotMatch(
      JSON.stringify(flow),
      /CodSpeedHQ|--walltime|exec-harness/iu,
    );
  }
});

test('manual Vue timings invoke all six unprofiled cases directly', (t) => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const outputDirectory = mkdtempSync(
    path.join(tmpdir(), 'limina-vue-walltime-dry-'),
  );
  t.after(() => rmSync(outputDirectory, { force: true, recursive: true }));

  const stdout = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(repoRoot, 'packages/limina/bench/vue-incremental/run.ts'),
      '--local-walltime',
      '--dry-run',
      '--output',
      outputDirectory,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    },
  );
  const dryRunLines = stdout
    .split('\n')
    .filter((line) => line.startsWith('[dry-run] '));
  assert.equal(
    dryRunLines.length,
    6,
    `expected 6 walltime cases (2 graph prepare + 4 check); got:\n${stdout}`,
  );
  assert.ok(
    dryRunLines[0]!.includes('Vue graph prepare (cold)') &&
      dryRunLines[1]!.includes('Vue graph prepare (warm)') &&
      dryRunLines[2]!.includes('Vue check (cold)') &&
      dryRunLines[3]!.includes('Vue check (warm)'),
    `unexpected vue-walltime case sequence:\n${dryRunLines.join('\n')}`,
  );
  for (const line of dryRunLines) {
    assert.ok(
      line.includes(process.execPath) &&
        line.includes(path.join('bin', 'limina.js')),
      `expected the direct CLI: ${line}`,
    );
    assert.equal(
      line.includes('--profile'),
      false,
      `walltime command must not contaminate timed CLI run with --profile: ${line}`,
    );
  }
});

test('paired walltime alternates execution and takes the median of matched ratios, including outliers', () => {
  const calls: string[] = [];
  const results = measurePairs(3, (round, arm) => {
    calls.push(arm);
    const elapsedMs = (arm === 'base' ? [100, 200, 1000] : [120, 900, 500])[
      round - 1
    ]!;
    return {
      environment: {
        codeHash: arm,
        instrument: 'local-walltime',
        node: process.versions.node,
      },
      cases: [{ caseId: 'cold', name: 'Cold', elapsedMs }],
    };
  });
  assert.deepEqual(calls, ['base', 'head', 'head', 'base', 'base', 'head']);
  assert.equal(results.cases[0].medianRatio, 1.2);
  assert.equal(results.cases[0].mixedDirection, true);
  assert.equal(results.sameBuild, false);
  assert.equal(results.cases[0].baseMedianMs, 200);
  assert.equal(results.cases[0].headMedianMs, 500);
});

test('paired walltime rejects incomplete, incomparable and zero-duration observations', () => {
  const sample = {
    environment: {
      codeHash: 'same',
      fixtureCommit: 'original',
      instrument: 'local-walltime',
      node: process.versions.node,
    },
    cases: [{ caseId: 'cold', name: 'Cold', elapsedMs: 100 }],
  };
  const run = (other: WalltimeRun) =>
    measurePairs(1, (_, arm) => (arm === 'base' ? sample : other));
  assert.equal(run(sample).cases[0].medianRatio, 1);
  assert.equal(run(sample).sameBuild, true);
  assert.throws(
    () =>
      run({
        ...sample,
        environment: { ...sample.environment, instrument: 'profiled' },
      }),
    {
      code: 'ERR_ASSERTION',
      actual: 'profiled',
      expected: 'local-walltime',
    },
  );
  assert.throws(() => run({ ...sample, cases: [] }), /no walltime samples/u);
  assert.throws(
    () => run({ ...sample, cases: [{ ...sample.cases[0], elapsedMs: 0 }] }),
    /invalid elapsed/u,
  );
  assert.throws(
    () => run({ ...sample, cases: [{ ...sample.cases[0], caseId: 'warm' }] }),
    /walltime cases/u,
  );
  assert.throws(
    () =>
      run({
        ...sample,
        environment: { ...sample.environment, fixtureCommit: 'changed' },
      }),
    /fixture revision/u,
  );
  assert.throws(
    () =>
      measurePairs(3, (round) => ({
        ...sample,
        environment: { ...sample.environment, codeHash: String(round) },
      })),
    /CLI changed/u,
  );
});
