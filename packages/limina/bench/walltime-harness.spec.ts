import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { measurePairs, type WalltimeRun } from './paired-walltime';
import {
  observeCheckSnapshot,
  observeGraphPrepareArtifacts,
  readAnalysisCacheIndexState,
} from './walltime-harness';

interface CodSpeedWorkflow {
  jobs: Record<
    string,
    {
      'continue-on-error'?: boolean;
      if?: string;
      permissions?: Record<string, string>;
      steps?: {
        'continue-on-error'?: boolean;
        name?: string;
        run?: string;
        uses?: string;
        with?: Record<string, string>;
      }[];
    }
  >;
}

function readCodSpeedWorkflow(): CodSpeedWorkflow {
  return parseYaml(
    readFileSync(
      new URL('../../../.github/workflows/codspeed.yml', import.meta.url),
      'utf8',
    ),
  ) as CodSpeedWorkflow;
}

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
      version: 11,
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

test('paired CLI runs default to the Limina 0.6.0 release and accept only full commit overrides', (t) => {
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
  assert.equal(checkout.with.ref, `\${{ steps.${resolve.id}.outputs.sha }}`);
  if (process.platform === 'win32') return;

  const work = mkdtempSync(path.join(tmpdir(), 'limina-base-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = path.join(work, 'output');
  function select(sha: string) {
    execFileSync('bash', ['-c', resolve.run], {
      cwd: work,
      env: { BASE_SHA: sha, GITHUB_OUTPUT: output },
      stdio: 'pipe',
    });
  }
  select('');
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
    `sha=b9566b76713a556d48787b3620e9dd927367979d\nsha=${override}\n`,
  );
});

test('each CLI suite preserves the same-runner comparison before recording an independent HEAD trend', () => {
  const { jobs } = readCodSpeedWorkflow();
  const simulation = jobs.simulation.steps?.find((step) =>
    step.uses?.startsWith('CodSpeedHQ/action@'),
  );
  assert.equal(simulation?.with?.mode, 'simulation');
  for (const suite of ['vue', 'typescript', 'astro', 'xyflow', 'pnpm']) {
    const job =
      jobs[suite === 'astro' ? 'astro-check-walltime' : `${suite}-walltime`];
    assert.ok(
      job.if?.includes(
        'github.event.pull_request.head.repo.full_name == github.repository',
      ),
    );
    assert.ok(job.if?.includes("github.event_name == 'workflow_dispatch'"));
    assert.equal(job['continue-on-error'], undefined);
    assert.equal(job.permissions?.['id-token'], 'write');
    const steps = job.steps!;
    if (suite !== 'vue') {
      const checkout = steps.find(
        (step) =>
          step.uses?.startsWith('actions/checkout@') && step.with?.repository,
      )?.with;
      const repo = suite === 'typescript' ? 'TypeScript' : suite;
      assert.equal(checkout?.repository, `senaoxi/${repo}`);
      assert.match(checkout.ref, /^[0-9a-f]{40}$/u);
      const help = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          path.join(import.meta.dirname, suite, 'run.ts'),
          '--help',
        ],
        { encoding: 'utf8' },
      );
      assert.ok(help.includes(`${checkout.repository}@${checkout.ref}`));
    }
    const paired = steps.find(
      (step) => step.uses === './.github/actions/paired-walltime',
    );
    assert.ok(paired);
    assert.equal(paired.with?.suite, suite);
    assert.equal(paired['continue-on-error'], undefined);
    const upload = steps.find((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    );
    assert.ok(upload && steps.indexOf(upload) > steps.indexOf(paired));
    const trends = steps.filter(
      (step) => step.uses === './.github/actions/walltime-trend',
    );
    assert.equal(trends.length, 1);
    const [trend] = trends;
    assert.ok(steps.indexOf(trend) > steps.indexOf(upload));
    assert.equal(trend['continue-on-error'], true);
    const driver = suite === 'vue' ? 'vue-incremental' : suite;
    const fixture =
      suite === 'vue'
        ? ''
        : ` --suite ${suite === 'astro' ? 'check' : 'all'} --fixture "$RUNNER_TEMP/${suite}-fixture"`;
    assert.equal(
      trend.with?.run,
      `pnpm run bench:${driver} --walltime${fixture}`,
    );
    for (const artifact of [
      'comparison.json',
      'summary.json',
      'last-run.json',
      'checker-build-diagnostic.log',
    ]) {
      assert.ok(
        upload?.with?.path?.includes(artifact),
        `${suite} must retain ${artifact}`,
      );
    }
  }
});

test('CodSpeed records unprofiled HEAD walltime outside the paired samples', () => {
  const action = parseYaml(
    readFileSync(
      new URL(
        '../../../.github/actions/walltime-trend/action.yml',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const [record] = action.runs.steps;
  assert.match(record.uses, /^CodSpeedHQ\/action@/u);
  assert.equal(record.env.CODSPEED_PROFILER_ENABLED, 'false');
  assert.equal(record.with.mode, 'walltime');
  assert.equal(
    record.with.run,
    '${{ inputs.run }} --output "$RUNNER_TEMP/$GITHUB_JOB/trend"',
  );
});

test('Vue can also run unprofiled under exec-harness with PATH isolation', (t) => {
  // Dry-run vue-incremental --walltime to verify unprofiled exec-harness with PATH isolation and Layer 2 cases.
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
      '--walltime',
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
      line.includes('codspeed exec-harness') &&
        line.includes('/usr/bin/env PATH='),
      `walltime command must use createBenchmarkCliEntry PATH isolation: ${line}`,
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
        environment: { ...sample.environment, instrument: 'codspeed-walltime' },
      }),
    {
      code: 'ERR_ASSERTION',
      actual: 'codspeed-walltime',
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
