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
      steps?: {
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

test('codspeed.yml aligns vue-walltime, typescript-walltime diagnostics, and unprofiled exec-harness contract', (t) => {
  const workflow = readCodSpeedWorkflow();

  const vueJob = workflow.jobs['vue-walltime'];
  assert.ok(vueJob, 'codspeed.yml must define vue-walltime');
  assert.equal(
    vueJob['continue-on-error'],
    undefined,
    'vue-walltime must not silently ignore harness or oracle failures',
  );
  assert.ok(
    vueJob.if?.includes("github.event_name == 'workflow_dispatch'"),
    'vue-walltime must run on workflow_dispatch alongside other walltime jobs',
  );
  const vueUpload = vueJob.steps?.find((step) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(
    vueUpload?.with?.path?.includes('summary.json') &&
      vueUpload.with.path.includes('last-run.json'),
    'vue-walltime must upload summary.json and last-run.json',
  );

  const tsJob = workflow.jobs['typescript-walltime'];
  const tsUpload = tsJob?.steps?.find((step) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.ok(
    tsUpload?.with?.path?.includes('last-run.json') &&
      tsUpload.with.path.includes('checker-build-diagnostic.log'),
    'typescript-walltime must upload check failure diagnostics',
  );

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
