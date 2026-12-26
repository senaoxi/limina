import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { parse } from 'yaml';
import {
  fullPlan,
  jobName,
  matrices,
  requirements,
  stepName,
  unitMatrix,
} from './contract.ts';
import type { Tuple } from './types.ts';

interface Step {
  id?: string;
  name?: string;
  env?: Record<string, string>;
  run?: string;
  uses?: string;
  if?: string;
  'continue-on-error'?: boolean;
  with?: Record<string, unknown>;
}
interface Job {
  name: string;
  env?: Record<string, string>;
  'runs-on'?: string;
  needs?: string[];
  if?: string;
  strategy?: { 'fail-fast': boolean; 'max-parallel'?: string; matrix: string };
  steps: Step[];
}
interface Workflow {
  on: { push: object; pull_request: object };
  jobs: Record<string, Job>;
  concurrency: { group: string; 'cancel-in-progress': string };
  env: Record<string, string>;
}
function workflow(): Workflow {
  return parse(
    readFileSync(
      new URL('../../../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    ),
  ) as Workflow;
}
it('routes every planned execution to a real Job/Step and preserves independent Step conditions', () => {
  const value = workflow();
  const required = requirements('24.22.1');
  const conditions: string[] = [];
  for (const items of Object.values(required))
    for (const execution of items) {
      const job = value.jobs[execution.job];
      assert.ok(job, execution.job);
      for (const key of [...execution.prerequisites, execution.step]) {
        const matches = job.steps.filter(
          (step) => step.name === stepName(key) && step.id === key,
        );
        assert.equal(
          matches.length,
          1,
          jobName(execution.job, execution.tuple, execution.shard) + ':' + key,
        );
        assert.notEqual(matches[0]!['continue-on-error'], true);
      }
    }
  const unit = value.jobs['limina-unit']!.steps.find(
    (step) => step.id === 'limina_unit',
  )!;
  assert.equal(
    unit.env?.VITEST_MAX_WORKERS,
    "${{ matrix.os == 'macos-15-intel' && '3' || '2' }}",
  );
  assert.equal(
    value.jobs['limina-unit']!.steps.find((step) => step.id === 'migrate_unit')
      ?.env?.VITEST_MAX_WORKERS,
    '2',
  );
  const validation = value.jobs.validation!;
  assert.ok(validation.name.includes('matrix.shard'));
  assert.equal(validation.env?.CI_SHARD, '${{ matrix.shard }}');
  const integration = validation.steps.find(
    (step) => step.id === 'limina_integration',
  )!;
  assert.ok(
    integration.run?.includes(
      "--maxWorkers=${{ matrix.os == 'macos-15-intel' && '4' || '3' }} ",
    ),
  );
  const units = value.jobs['limina-unit-mac-intel']!;
  assert.ok(units.if?.includes("needs.plan.outputs.migrate_unit == 'true'"));
  assert.ok(!value.jobs['limina-unit']!.if?.includes('migrate_unit'));
  assert.deepEqual(
    units.steps.find((step) => step.id === 'migrate_unit'),
    validation.steps.find((step) => step.id === 'migrate_unit'),
  );
  for (const key of [
    'core_checker',
    'package_validation',
    'migrate_unit',
    'tooling',
    'limina_integration',
    'migrate_integration',
  ]) {
    const step = validation.steps.find((entry) => entry.id === key)!;
    assert.ok(step.if?.includes('!cancelled()'));
    for (const prerequisite of ['checkout', 'setup', 'admit', 'restore'])
      assert.ok(
        step.if?.includes(`steps.${prerequisite}.outcome == 'success'`),
      );
    assert.ok(step.if?.includes(`steps.admit.outputs.run_${key} == 'true'`));
    conditions.push(step.if!.replace(`run_${key}`, 'run_domain'));
  }
  assert.equal(new Set(conditions).size, 1);
  assert.deepEqual(value.jobs['repository-gates']!.needs, ['plan']);
  assert.deepEqual(value.jobs['native-build']!.needs, ['plan']);
  assert.deepEqual(value.jobs['native-build-mac-arm']!.needs, ['plan']);
  assert.ok(
    value.jobs['native-build-mac-arm']!.if?.includes(
      "needs.plan.outputs.mac_arm == 'true'",
    ),
  );
  assert.deepEqual(value.jobs['native-build-mac-intel']!.needs, ['plan']);
  assert.ok(
    value.jobs['native-build-mac-intel']!.if?.includes(
      "needs.plan.outputs.mac_intel == 'true'",
    ),
  );
  assert.deepEqual(units.needs, ['plan', 'native-build-mac-intel']);
  assert.ok(
    units.if?.includes(
      "!cancelled() && needs.native-build-mac-intel.result == 'success'",
    ),
  );
  assert.deepEqual(value.jobs['validation-mac-intel']!.needs, ['plan']);
  assert.equal(
    validation.steps.find((step) => step.id === 'select_artifact')?.run,
    'node packages/gates/src/ci/cli.ts artifact-select native',
  );
  assert.ok(
    value.jobs['validation-mac-intel']!.if?.includes(
      "needs.plan.outputs.mac_intel_validation == 'true'",
    ),
  );
  for (const [name, suffix] of [
    ['native-build', '-mac-arm'],
    ['native-build', '-mac-intel'],
    ['limina-unit', '-mac-intel'],
    ['validation', '-mac-intel'],
  ] as const) {
    const standalone = value.jobs[name + suffix]!;
    const standard = value.jobs[name]!;
    assert.equal(standalone.name, standard.name);
    assert.deepEqual(standalone.env, standard.env);
    assert.deepEqual(standalone.steps, standard.steps);
  }
  assert.ok(
    value.jobs['native-build']!.if?.includes(
      "needs.plan.outputs.native == 'true'",
    ),
  );
  for (const name of [
    'limina-unit',
    'validation',
    'platform-smoke',
    'windows-behavior',
    'vue-compatibility',
    'docs',
  ]) {
    assert.deepEqual(value.jobs[name]!.needs, ['plan', 'native-build']);
    assert.ok(value.jobs[name]!.if?.includes('!cancelled()'));
    assert.ok(!value.jobs[name]!.if?.includes('needs.repository-gates'));
    assert.ok(
      !value.jobs[name]!.if?.includes("needs.native-build.result == 'success'"),
    );
  }
});
it('smokes the uploaded Arm artifact before collecting the producer receipt', () => {
  const { jobs } = workflow();
  const arm = jobs['native-build-mac-arm']!.steps;
  const smoke = jobs['platform-smoke']!.steps;
  const start = arm.findIndex((step) => step.id === 'upload_artifact');
  const steps = arm.slice(start + 1, start + 5);
  assert.deepEqual(
    steps.map((step) => step.id),
    ['select_artifact', 'download_native', 'restore', 'smoke'],
  );
  assert.equal(arm[start + 5]?.id, 'collect_receipt');
  assert.deepEqual(steps[0]!.env, {
    CI_UPLOADED_ID: '${{ steps.upload_artifact.outputs.artifact-id }}',
    CI_UPLOADED_NAME: '${{ steps.manifest.outputs.artifact_name }}',
  });
  for (const step of steps) {
    assert.equal(
      step.if,
      "${{ success() && steps.admit.outputs.run_smoke == 'true' }}",
    );
    if (step.id === 'select_artifact') continue;
    const original = smoke.find((other) => other.id === step.id);
    assert.deepEqual(step, { ...original, if: step.if });
  }
  assert.ok(!jobs['platform-smoke-mac-arm']);
});
it('never removes CI from the trigger, keeps Status stable and fails matrix expansion safely', () => {
  const value = workflow();
  assert.equal('paths' in value.on.push, false);
  assert.equal('paths' in value.on.pull_request, false);
  const status = value.jobs.status!;
  assert.equal(status.name, 'CI Status');
  assert.equal(status.if, '${{ always() }}');
  assert.deepEqual(
    new Set(status.needs),
    new Set(Object.keys(value.jobs).filter((job) => job !== 'status')),
  );
  assert.ok(status.steps.some((step) => step.run?.endsWith('cli.ts status')));
  assert.equal(
    JSON.stringify(status).includes('contains(needs.*.result'),
    false,
  );
  for (const job of Object.values(value.jobs))
    if (job.strategy) {
      assert.equal(job.strategy['fail-fast'], false);
      assert.match(
        job.strategy.matrix,
        /fromJSON\(needs\.plan\.outputs\.[a-z_]+ \|\| '\{"include":\[/,
      );
    }
  const plan = fullPlan(
    {
      repository: 'example/ci',
      repositoryId: 1,
      workflowId: 2,
      runId: 3,
      originAttempt: 1,
      event: 'push',
      ref: 'refs/heads/main',
      targetSha: 'a'.repeat(40),
      ancestryTrusted: true,
      forced: false,
    },
    'b'.repeat(64),
    '24.22.1',
    'fixture',
  );
  const output = matrices(plan);
  assert.equal(JSON.parse(output.validation_matrix!).include.length, 6);
  assert.equal(JSON.parse(output.unit_matrix!).include.length, 12);
  assert.equal(JSON.parse(output.smoke_matrix!).include.length, 4);
  assert.equal(JSON.parse(output.native_matrix!).include.length, 6);
  assert.equal(output.mac_arm, 'true');
  assert.equal(output.mac_intel, 'true');
  assert.equal(output.mac_intel_validation, 'true');
  for (const [name, limit, width] of [
    ['limina-unit', 6, 12],
    ['platform-smoke', 2, 4],
    ['windows-behavior', 1, 2],
  ] as const) {
    assert.equal(
      value.jobs[name]!.strategy?.['max-parallel'],
      "${{ needs.plan.outputs.mode == 'full' && " +
        limit +
        ' || ' +
        width +
        ' }}',
    );
  }
  const macNode22: Tuple = {
    key: 'darwin-22.22.3',
    platform: 'darwin',
    node: '22.22.3',
    os: 'macos-15-intel',
  };
  const macNode24: Tuple = {
    key: 'darwin-24.15.0',
    platform: 'darwin',
    node: '24.15.0',
    os: 'macos-15',
  };
  for (const [jobId, outputName, expected] of [
    ['native-build', 'native_matrix', []],
    ['native-build-mac-intel', 'mac_intel_matrix', [macNode22]],
    ['native-build-mac-arm', 'mac_arm_matrix', [macNode24]],
    ['limina-unit', 'unit_matrix', []],
    ['validation', 'validation_matrix', []],
    [
      'limina-unit-mac-intel',
      'mac_intel_unit_matrix',
      [
        { ...macNode22, shard: '1-3' },
        { ...macNode22, shard: '2-3' },
        { ...macNode22, shard: '3-3' },
      ],
    ],
    [
      'validation-mac-intel',
      'mac_intel_validation_matrix',
      [
        { ...macNode22, shard: 'checks' },
        { ...macNode22, shard: 'integration' },
      ],
    ],
    ['platform-smoke', 'smoke_matrix', []],
  ] as const) {
    const job = value.jobs[jobId]!;
    assert.equal(job['runs-on'], '${{ matrix.os }}');
    if (jobId.includes('-mac-'))
      assert.equal(job.strategy?.['max-parallel'], undefined);
    assert.ok(
      job.strategy?.matrix.includes(`needs.plan.outputs.${outputName} `),
    );
    const matrixSources = {
      plan: output[outputName],
      fallback: /\|\| '([^']+)'\)/u.exec(job.strategy?.matrix ?? '')?.[1],
    };
    for (const [source, json] of Object.entries(matrixSources)) {
      const label = `${jobId} ${source} matrix`;
      assert.ok(json, label);
      const matrix = JSON.parse(json) as { include: Tuple[] };
      if (outputName === 'mac_arm_matrix')
        assert.deepEqual(matrix.include, [macNode24], label);
      if (jobId.endsWith('-mac-intel'))
        assert.deepEqual(matrix.include, expected, label);
      if (jobId === 'limina-unit' && source === 'fallback')
        assert.deepEqual(
          matrix.include,
          unitMatrix('24.15.0').filter(({ platform }) => platform !== 'darwin'),
          label,
        );
      if (jobId === 'native-build')
        assert.deepEqual(
          matrix.include.filter(({ key }) => key === 'linux-22.22.3'),
          [
            {
              key: 'linux-22.22.3',
              platform: 'linux',
              node: '22.22.3',
              os: 'ubuntu-latest',
            },
          ],
          label,
        );
      assert.deepEqual(
        matrix.include.filter(({ platform }) => platform === 'darwin'),
        expected,
        label,
      );
    }
  }
  assert.ok(value.env.AFFECTED_CI?.includes("|| 'shadow'"));
});
it('pins local Git classification, isolates recovery concurrency and checks release receipts', () => {
  const value = workflow();
  const filters = value.jobs.plan!.steps.filter((step) =>
    step.uses?.startsWith('dorny/paths-filter@'),
  );
  assert.equal(filters.length, 10);
  for (const filter of filters) {
    assert.equal(
      filter.uses,
      'dorny/paths-filter@ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d',
    );
    assert.equal(filter.with?.token, '');
    assert.equal(filter.with?.['list-files'], 'json');
    assert.equal(filter.with?.['predicate-quantifier'], 'some-with-excludes');
  }
  for (const group of [
    'CI-release-',
    'CI-pr-',
    'CI-retry-',
    'CI-push-main',
    'CI-schedule-main',
    'CI-dispatch-',
  ])
    assert.ok(value.concurrency.group.includes(group));
  assert.ok(
    value.concurrency['cancel-in-progress'].includes('github.run_attempt == 1'),
  );
  assert.ok(
    value.concurrency.group.startsWith(
      "${{ github.event_name == 'push' && startsWith(github.event.head_commit.message, 'release:') && format('CI-release-{0}', github.run_id)",
    ),
  );
  assert.ok(
    value.concurrency['cancel-in-progress'].includes(
      "!startsWith(github.event.head_commit.message, 'release:')",
    ),
  );
  const publication = parse(
    readFileSync(
      new URL('../../../../.github/workflows/publish-npm.yml', import.meta.url),
      'utf8',
    ),
  ) as { jobs: { publish: Job } };
  const steps = publication.jobs.publish.steps;
  const gate = steps.findIndex((step) =>
    step.run?.includes('cli.ts publish .reports/release/ci.json'),
  );
  const publish = steps.findIndex((step) =>
    step.run?.includes('scripts/release/publish-approved.ts'),
  );
  assert.ok(gate > 0 && gate < publish);
  assert.ok(
    steps.some((step) =>
      step.run?.includes('-f branch=main -f event=push -f per_page=1'),
    ),
  );
});
