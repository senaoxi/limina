import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  ownUpload,
  readArtifactFile,
  selectArtifact,
  verifyArtifactSelection,
  waitForNativeBuild,
  waitForOwnUpload,
} from './artifacts.ts';
import { classification, classificationBudget } from './classification.ts';
import {
  admitPlan,
  artifactName,
  domains,
  fullPlan,
  jobName,
  matrices,
  policy,
  requirements,
  seal,
  selected,
  stepName,
  tuples,
  unitMatrix,
  validationTuples,
} from './contract.ts';
import {
  actualResult,
  audit,
  evaluateDomain,
  executionOrigin,
  latestActual,
} from './evidence.ts';
import {
  contractHash,
  diff,
  gitText,
  isAncestor,
  nul,
  parseDiff,
} from './git.ts';
import { GitHub } from './github.ts';
import { History } from './history.ts';
import { digest, hashObject } from './io.ts';
import { finalize, prepare } from './planner.ts';
import { admitRelease } from './release.ts';
import { currentAudit, validatePublication } from './status.ts';
import type {
  ApiJob,
  ApiRun,
  JobReceipt,
  Plan,
  RunView,
  Tuple,
} from './types.ts';

const identity = {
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
};
function plan(): Plan {
  return fullPlan(identity, 'b'.repeat(64), '24.22.1', 'test');
}
it('forces release pushes through full validation even after main advances', async (context) => {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), 'affected-release-push-'),
  );
  const previous = process.cwd();
  const environment = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: '',
    GITHUB_REPOSITORY: identity.repository,
    GITHUB_REPOSITORY_ID: String(identity.repositoryId),
    GITHUB_RUN_ID: String(identity.runId),
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW_REF:
      identity.repository + '/.github/workflows/ci.yml@refs/heads/main',
    GITHUB_OUTPUT: path.join(directory, 'outputs'),
    GH_TOKEN: 'local-fixture',
    ROLLING_NODE: '24.22.1',
    AFFECTED_CI: 'enabled',
  };
  const before = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  let headReads = 0;
  let currentHead = '';
  context.mock.method(
    GitHub.prototype,
    'run',
    async () => successfulView().run,
  );
  context.mock.method(GitHub.prototype, 'get', async () => {
    headReads++;
    return { object: { sha: currentHead } };
  });
  context.mock.method(History.prototype, 'resolve', async () => {
    assert.fail(
      'Forced release and obsolete ordinary pushes must not query checkpoints',
    );
  });
  try {
    Object.assign(process.env, environment);
    execFileSync('git', ['init', '-q'], { cwd: directory });
    process.chdir(directory);
    for (const [commitMessage, release, stale] of [
      ['release: limina@1.0.0, migrate@1.0.0', true, false],
      ['release: limina@1.0.1, migrate@1.0.1', true, true],
      ['Release: retain GitHub expression case semantics', true, true],
      ['docs: mention release: in the subject', false, true],
      ['docs: ordinary change\n\nrelease: body only', false, true],
      [' release: leading whitespace', false, true],
      ['release(scope): scoped type is not the prefix', false, true],
    ] as const) {
      execFileSync(
        'git',
        [
          '-c',
          'user.name=CI Test',
          '-c',
          'user.email=ci@example.invalid',
          'commit',
          '--allow-empty',
          '--cleanup=verbatim',
          '-q',
          '-F',
          '-',
        ],
        { input: commitMessage, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const target = gitText(['rev-parse', 'HEAD']);
      process.env.GITHUB_SHA = target;
      currentHead = stale ? 'f'.repeat(40) : target;
      headReads = 0;
      await prepare();
      finalize();
      const value = admitPlan(
        JSON.parse(readFileSync('.reports/ci/plan.json', 'utf8')),
      );
      assert.equal(value.targetSha, target);
      assert.equal(value.forced, release, commitMessage);
      assert.equal(value.mode, release ? 'full' : 'obsolete', commitMessage);
      assert.equal(headReads, release ? 0 : 1, commitMessage);
      if (!release) continue;
      assert.equal(value.reason, 'Forced full validation');
      assert.ok(
        domains.every((domain) => value.domains[domain].mode === 'run'),
      );
      assert.deepEqual(value.nativeTuples, tuples(value.rollingNode));
      assert.deepEqual(value.diffs, []);
      assert.equal(value.proposal, undefined);
    }
  } finally {
    process.chdir(previous);
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
function successfulView(value = plan()): RunView {
  const jobs: ApiJob[] = [];
  const receipts: JobReceipt[] = [];
  const inventory = requirements(value.rollingNode);
  for (const items of Object.values(inventory))
    for (const item of items) {
      const name = jobName(item.job, item.tuple, item.shard);
      let job = jobs.find((candidate) => candidate.name === name);
      if (!job) {
        job = {
          id: jobs.length + 100,
          run_id: value.runId,
          run_attempt: 1,
          name,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-11-10T01:00:00Z',
          completed_at: '2026-11-10T01:02:00Z',
          steps: [],
        };
        jobs.push(job);
        receipts.push({
          schema: 1,
          repository: value.repository,
          runId: value.runId,
          executionAttempt: 1,
          job: item.job,
          tuple: item.tuple,
          shard: item.shard,
          targetSha: value.targetSha,
          planHash: value.planHash,
          contractHash: value.contractHash,
          steps: {},
          artifacts: [],
          createdAt: '2026-11-10T01:02:00Z',
        });
      }
      const receipt = receipts.find(
        (candidate) =>
          candidate.job === item.job &&
          candidate.tuple === item.tuple &&
          candidate.shard === item.shard,
      )!;
      for (const key of [...item.prerequisites, item.step]) {
        if (job.steps.every((step) => step.name !== stepName(key)))
          job.steps.push({
            name: stepName(key),
            number: job.steps.length + 1,
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-11-10T01:00:01Z',
            completed_at: '2026-11-10T01:01:00Z',
          });
        receipt.steps[key] = { outcome: 'success', conclusion: 'success' };
      }
      if (
        item.artifact &&
        receipt.artifacts.every((artifact) => artifact.kind !== item.artifact)
      )
        receipt.artifacts.push({
          schema: 1,
          kind: item.artifact,
          repository: value.repository,
          runId: value.runId,
          producerAttempt: 1,
          producerJob: 'native-build',
          targetSha: value.targetSha,
          planHash: value.planHash,
          contractHash: value.contractHash,
          tuple: item.tuple,
          os: 'linux',
          arch: 'x64',
          node: '22.22.3',
          pnpm: '12.10.1',
          lockHash: 'c'.repeat(64),
          files: [],
          digest: 'd'.repeat(64),
        });
    }
  const run: ApiRun = {
    id: value.runId,
    workflow_id: 2,
    path: '.github/workflows/ci.yml',
    head_sha: value.targetSha,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    created_at: '2026-11-10T01:00:00Z',
    run_started_at: '2026-11-10T01:00:00Z',
    updated_at: '2026-11-10T01:02:00Z',
    repository: { id: 1, full_name: value.repository },
  };
  const source = { jobs, attempts: new Map([[1, jobs]]), receipts };
  return { ...source, run, plan: value, audit: audit(value, source, 1) };
}
function fail(view: RunView, key: string, conclusion = 'failure'): void {
  for (const job of view.jobs)
    for (const step of job.steps)
      if (step.name === stepName(key)) {
        step.conclusion = conclusion;
        job.conclusion = 'failure';
        const receipt = view.receipts.find(
          (entry) => jobName(entry.job, entry.tuple, entry.shard) === job.name,
        )!;
        receipt.steps[key] = { outcome: conclusion, conclusion };
      }
}
it('rejects cancelled macOS shards even when the enclosing aggregate reports success', () => {
  const view = successfulView();
  assert.equal(audit(view.plan, view, 1).state, 'candidate');
  for (const job of view.jobs)
    if (job.name.startsWith('CI limina-unit / darwin-'))
      job.conclusion = 'cancelled';
  assert.equal(view.run.conclusion, 'success'); // the misleading aggregate is deliberately unchanged
  const result = audit(view.plan, view, 1);
  assert.equal(result.state, 'failure');
  assert.equal(result.domains.limina_unit.errors.length, 3);
  assert.equal(result.domains.integration.status, 'success');
});
it('rejects missing Arm smoke coverage after a cancelled build', () => {
  const view = successfulView();
  const tuple = 'darwin-24.15.0';
  const job = view.jobs.find(
    (entry) => entry.name === jobName('native-build', tuple),
  )!;
  job.conclusion = 'cancelled';
  job.steps = [];
  view.receipts = view.receipts.filter((receipt) => receipt.tuple !== tuple);
  const result = audit(view.plan, view, 1);
  assert.equal(result.state, 'failure');
  assert.equal(result.domains.core.status, 'failure');
  assert.equal(result.domains.smoke.status, 'failure');
  assert.equal(result.domains.limina_unit.status, 'success');
});
it('rejects a missing download or a different producer attempt even if the Arm build passed', () => {
  const tuple = 'darwin-24.15.0';
  for (const key of ['download_native', 'smoke', 'attempt']) {
    const view = successfulView();
    const receipt = view.receipts.find(
      (item) => item.tuple === tuple && item.job === 'native-build',
    )!;
    if (key === 'attempt') receipt.artifacts[0]!.producerAttempt++;
    else delete receipt.steps[key];
    const result = audit(view.plan, view, 1);
    assert.equal(result.domains.core.status, 'success', key);
    assert.equal(result.domains.smoke.status, 'failure', key);
    assert.equal(result.state, 'failure', key);
  }
});
it('binds a native smoke upload to the planned producer, attempt, tuple and digest', () => {
  const value = plan();
  const tuple = 'darwin-24.15.0';
  const name = artifactName('native', 2, tuple) + '-' + 'c'.repeat(64);
  const select = (
    job = 'native-build',
    key = tuple,
    attempt = 2,
    id = '87',
    upload = name,
  ) => ownUpload(value, job, key, attempt, id, upload);
  assert.deepEqual(select(), {
    id: 87,
    selectionHash: hashObject({ id: 87, name }),
    producerAttempt: 2,
    producerJob: 'native-build',
    tuple,
    kind: 'native',
  });
  assert.throws(
    () => select('platform-smoke'),
    /Unexpected native smoke upload/,
  );
  assert.throws(
    () => select('native-build', tuple, 1),
    /Unexpected native smoke upload/,
  );
  assert.throws(
    () => select('native-build', tuple, 2, '0'),
    /Invalid uploaded artifact ID/,
  );
  assert.throws(
    () => select('native-build', tuple, 2, '87', name.slice(0, -1)),
    /Unexpected native smoke upload/,
  );
  const intel = 'darwin-22.22.3';
  assert.throws(
    () =>
      select(
        'native-build',
        intel,
        2,
        '87',
        artifactName('native', 2, intel) + '-' + 'c'.repeat(64),
      ),
    /Unexpected native smoke upload/,
  );
});
it('checks the selected ID and the full upload name against the restored manifest', () => {
  const view = successfulView();
  const tuple = 'darwin-24.15.0';
  const manifest = view.receipts.find(
    (item) => item.tuple === tuple && item.job === 'native-build',
  )!.artifacts[0]!;
  manifest.digest = hashObject({ ...manifest, digest: '' });
  const name = artifactName('native', 1, tuple) + '-' + manifest.digest;
  const source = ownUpload(view.plan, 'native-build', tuple, 1, '87', name);
  verifyArtifactSelection(source, manifest);
  assert.throws(
    () => verifyArtifactSelection({ ...source, id: 88 }, manifest),
    /Artifact selection mismatch/,
  );
  const other = { ...manifest, lockHash: 'e'.repeat(64), digest: '' };
  other.digest = hashObject(other);
  assert.throws(
    () => verifyArtifactSelection(source, other),
    /Artifact selection mismatch/,
  );
  assert.throws(
    () =>
      verifyArtifactSelection(source, { ...other, digest: manifest.digest }),
    /Manifest digest mismatch/,
  );
});
it('reads the inventory mode and bytes from a regular file and rejects links', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ci-inventory-'));
  try {
    const file = path.join(directory, 'entry');
    writeFileSync(file, 'native', { mode: 0o755 });
    const entry = readArtifactFile(file);
    assert.equal(entry.bytes.toString(), 'native');
    if (process.platform !== 'win32') {
      assert.equal(entry.mode & 0o700, 0o700);
      const link = path.join(directory, 'link');
      symlinkSync(file, link);
      assert.throws(() => readArtifactFile(link), /ELOOP|regular file/);
    }
    assert.throws(() => readArtifactFile(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
it('waits for the exact upload to appear in the run artifact list before smoke', async () => {
  const upload = {
    id: 87,
    name: 'native-digest',
    expired: false,
    created_at: '',
  };
  const unrelated = { ...upload, id: 90, name: 'other' };
  const reads = [[unrelated], [], [unrelated, upload]];
  const delays: number[] = [];
  const pause = (ms: number) => {
    delays.push(ms);
    return Promise.resolve();
  };
  await waitForOwnUpload(
    upload.id,
    upload.name,
    () => Promise.resolve(reads.shift()!),
    pause,
  );
  assert.deepEqual(delays, [500, 1000]);
  assert.equal(reads.length, 0);
  await waitForOwnUpload(
    upload.id,
    upload.name,
    () => Promise.resolve([upload]),
    pause,
  );
  assert.equal(delays.length, 2);

  for (const invalid of [
    [{ ...upload, id: 88 }],
    [{ ...upload, name: 'wrong' }],
    [{ ...upload, expired: true }],
    [upload, upload],
  ]) {
    await assert.rejects(
      waitForOwnUpload(
        upload.id,
        upload.name,
        () => Promise.resolve(invalid),
        pause,
      ),
      /Unexpected native upload/,
    );
  }
  assert.equal(delays.length, 2);
  delays.length = 0;
  await assert.rejects(
    waitForOwnUpload(upload.id, upload.name, () => Promise.resolve([]), pause),
    /Native upload is still unavailable/,
  );
  assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000]);
});
it('waits for the exact Intel producer before attempting artifact selection', async () => {
  const tuple = 'darwin-22.22.3';
  const jobs = successfulView().jobs;
  const producer = jobs.find(
    (job) => job.name === jobName('native-build', tuple),
  )!;
  const waiting = { ...producer, status: 'queued', conclusion: null };
  const history = [
    jobs.filter((job) => job !== producer),
    [waiting],
    [{ ...waiting, status: 'in_progress' }],
    [producer],
  ];
  const delays: number[] = [];
  const pause = (ms: number) => {
    delays.push(ms);
    return Promise.resolve();
  };
  await waitForNativeBuild(
    tuple,
    () => Promise.resolve(history.shift()!),
    pause,
  );
  assert.equal(history.length, 0);
  assert.deepEqual(delays, [5000, 10_000, 15_000]);
  for (const conclusion of ['failure', 'cancelled', 'skipped'])
    await assert.rejects(
      waitForNativeBuild(
        tuple,
        () => Promise.resolve([{ ...producer, conclusion }]),
        pause,
      ),
      /did not succeed/,
    );
  await assert.rejects(
    waitForNativeBuild(
      tuple,
      () => Promise.resolve([producer, producer]),
      pause,
    ),
    /Ambiguous/,
  );
  await assert.rejects(
    waitForNativeBuild(tuple, () => Promise.resolve([]), pause),
    /Missing/,
  );
  delays.length = 0;
  await assert.rejects(
    waitForNativeBuild(tuple, () => Promise.resolve([waiting]), pause),
    /polling budget/,
  );
  assert.equal(delays.length, 59);
  assert.equal(Math.max(...delays), 60_000);
});
it('requires separate validation receipts for checks and integration on the same tuple', () => {
  const view = successfulView();
  const tuple = 'win32-22.22.3';
  assert.equal(view.audit.state, 'candidate');
  view.receipts = view.receipts.filter(
    (receipt) =>
      !(
        receipt.job === 'validation' &&
        receipt.tuple === tuple &&
        receipt.shard === 'integration'
      ),
  );
  const result = audit(view.plan, view, 1);
  assert.equal(result.state, 'failure');
  assert.equal(result.domains.integration.status, 'failure');
  assert.equal(result.domains.core.status, 'success');
});
it('requires Intel migration evidence even when the colocated Limina shard passed', () => {
  const view = successfulView();
  const intel = view.receipts.find(
    (receipt) =>
      receipt.job === 'limina-unit' &&
      receipt.tuple === 'darwin-22.22.3' &&
      receipt.shard === '3-3',
  )!;
  assert.equal(intel.steps.migrate_unit?.outcome, 'success');
  delete intel.steps.migrate_unit;
  const result = audit(view.plan, view, 1);
  assert.equal(result.state, 'failure');
  assert.equal(result.domains.migrate_unit.status, 'failure');
  assert.equal(result.domains.limina_unit.status, 'success');
});
it('rejects a missing tuple, shard, step, receipt and masked continue-on-error independently', () => {
  const mutations = [
    (view: RunView) => {
      view.jobs.splice(
        view.jobs.findIndex((job) => job.name.startsWith('CI limina-unit')),
        1,
      );
    },
    (view: RunView) => {
      view.jobs
        .find((job) => job.name.startsWith('CI validation'))!
        .steps.pop();
    },
    (view: RunView) => {
      view.receipts.pop();
    },
    (view: RunView) => {
      view.receipts.find(
        (receipt) => receipt.steps.core_checker,
      )!.steps.core_checker!.outcome = 'failure';
    },
  ];
  for (const mutate of mutations) {
    const view = successfulView();
    mutate(view);
    assert.equal(audit(view.plan, view, 1).state, 'failure');
  }
});
it('keeps repository gates mandatory when independent product checks succeed', () => {
  const missing = successfulView();
  missing.jobs = missing.jobs.filter(
    (job) => job.name !== jobName('repository-gates', 'linux-22.22.3'),
  );
  assert.equal(audit(missing.plan, missing, 1).state, 'failure');
  for (const step of ['gates', 'format', 'lint']) {
    const view = successfulView();
    fail(view, step);
    view.run.conclusion = 'failure';
    const result = audit(view.plan, view, 1);
    assert.equal(result.state, 'failure');
    assert.equal(result.domains.repository_gates.status, 'failure');
    assert.equal(actualResult(view, 'core')?.status, 'success');
  }
});
it('keeps independent successful domains after Core, Migrate and Tooling failures', () => {
  for (const [step, failedDomain, independent] of [
    ['core_checker', 'core', 'migrate_unit'],
    ['migrate_unit', 'migrate_unit', 'tooling'],
    ['tooling', 'tooling', 'integration'],
  ] as const) {
    const view = successfulView();
    fail(view, step);
    assert.equal(
      evaluateDomain(view.plan, failedDomain, view).status,
      'failure',
    );
    assert.equal(
      evaluateDomain(view.plan, independent, view).status,
      'success',
    );
  }
  const view = successfulView();
  fail(view, 'restore');
  assert.equal(
    evaluateDomain(view.plan, 'integration', view).status,
    'failure',
  );
});
it('rejects required producer failures even when Core is unaffected, without advancing partial Core success', () => {
  const value = plan();
  value.mode = 'incremental';
  value.domains.core = {
    mode: 'unaffected',
    proof: {
      checkpoint: {
        domain: 'core',
        successfulSha: 'c'.repeat(40),
        runId: 2,
        viewAttempt: 1,
        contractHash: value.contractHash,
        planHash: 'd'.repeat(64),
        executions: [],
        completedAt: '2026-11-09T01:00:00Z',
      },
      diffDigest: 'e'.repeat(64),
      classificationDigest: 'f'.repeat(64),
      paths: ['docs/en/guide.md'],
      filters: {},
    },
  };
  const view = successfulView(seal(value));
  assert.equal(audit(view.plan, view, 1).state, 'candidate');
  assert.equal(actualResult(view, 'core'), undefined);
  fail(view, 'native_build');
  assert.equal(evaluateDomain(view.plan, 'docs', view).status, 'success');
  assert.equal(audit(view.plan, view, 1).state, 'failure');
  assert.equal(actualResult(view, 'core')?.status, 'failure');
  const delayed = successfulView();
  fail(delayed, 'upload_artifact');
  for (const job of delayed.jobs)
    for (const step of job.steps)
      if (step.name === stepName('upload_artifact'))
        step.completed_at = '2026-11-10T03:00:00Z';
  assert.equal(actualResult(delayed, 'core')?.at, '2026-11-10T03:00:00Z');
  const uploadFailure = successfulView();
  uploadFailure.jobs.find((job) =>
    job.name.startsWith('CI native-build /'),
  )!.conclusion = 'failure';
  assert.equal(audit(uploadFailure.plan, uploadFailure, 1).state, 'failure');
});
it('traces reused Jobs by original execution instead of their new API Job IDs', () => {
  const view = successfulView();
  const original = view.jobs[0]!;
  const copied = { ...structuredClone(original), id: 9000, run_attempt: 2 };
  const attempts = new Map([
    [1, [original]],
    [2, [copied]],
  ]);
  assert.equal(executionOrigin(copied, attempts).attempt, 1);
  assert.equal(executionOrigin(copied, attempts).job.id, original.id);
  assert.throws(() => executionOrigin(copied, new Map()), /Unknown execution/);
  assert.throws(
    () => executionOrigin(copied, new Map([[1, [original, original]]])),
    /Ambiguous/,
  );
});
it('allows a fresh rerun-all plan beyond the history budget without guessing retained producer origins', async (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-recovery-'));
  const previous = process.cwd();
  const token = process.env.GH_TOKEN;
  const output = process.env.GITHUB_OUTPUT;
  process.env.GH_TOKEN = 'local-fixture';
  process.env.GITHUB_OUTPUT = path.join(directory, 'outputs');
  try {
    process.chdir(directory);
    const value = seal({ ...plan(), originAttempt: 31 });
    const view = successfulView(value);
    const producer = view.jobs.find(
      (job) => job.name === jobName('native-build', 'darwin-22.22.3'),
    )!;
    const visited: number[] = [];
    const api = new GitHub('example/ci');
    context.mock.method(api, 'run', async () => ({
      ...view.run,
      run_attempt: 31,
    }));
    context.mock.method(api, 'jobs', async (_run: number, attempt: number) => {
      visited.push(attempt);
      return [producer];
    });
    const upload = {
      id: 99,
      name: 'ci-native-a31-darwin-22.22.3-all-' + 'c'.repeat(64),
      expired: false,
    };
    let entry: unknown = upload;
    context.mock.method(api, 'artifacts', async () => [entry]);
    await selectArtifact(api, value, 'native', 'darwin-22.22.3');
    assert.deepEqual(visited, [31]);
    const source = '.reports/ci/artifact-source.json';
    const original = readFileSync(source, 'utf8');
    assert.equal(JSON.parse(original).id, 99);
    assert.equal(
      JSON.parse(original).selectionHash,
      hashObject({ id: 99, name: upload.name }),
    );
    await context.test(
      'rejects malformed API records before publishing the artifact ID',
      async () => {
        for (const id of [
          0,
          -1,
          0.5,
          Number.MAX_SAFE_INTEGER + 1,
          '99',
          true,
          [99],
          undefined,
        ]) {
          entry = { ...upload, id };
          await assert.rejects(
            selectArtifact(api, value, 'native', 'darwin-22.22.3'),
            /Invalid artifact ID/,
          );
        }
        entry = { ...upload, expired: undefined };
        await assert.rejects(
          selectArtifact(api, value, 'native', 'darwin-22.22.3'),
          /Missing or ambiguous native artifact/,
        );
        assert.equal(readFileSync(source, 'utf8'), original);
        assert.equal(
          readFileSync(process.env.GITHUB_OUTPUT!, 'utf8'),
          'artifact_id=99\n',
        );
      },
    );
    entry = upload;
    // Same timestamps outside the admitted source window cannot be guessed as a31.
    await assert.rejects(
      selectArtifact(
        api,
        seal({ ...value, originAttempt: 1 }),
        'native',
        'darwin-22.22.3',
      ),
      /Missing or ambiguous native artifact/,
    );
  } finally {
    process.chdir(previous);
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
    if (output === undefined) delete process.env.GITHUB_OUTPUT;
    else process.env.GITHUB_OUTPUT = output;
    rmSync(directory, { recursive: true, force: true });
  }
});
it('does not let skipped runs hide a later actual failure or overwrite independent success', () => {
  const a = successfulView();
  const b = successfulView();
  fail(b, 'limina_unit');
  for (const job of b.jobs)
    for (const step of job.steps) step.completed_at = '2026-11-10T02:01:00Z';
  const c = successfulView();
  fail(c, 'limina_unit', 'skipped');
  const success = actualResult(a, 'limina_unit')!;
  const failure = actualResult(b, 'limina_unit')!;
  assert.equal(actualResult(c, 'limina_unit'), undefined);
  assert.equal(latestActual([success, failure])?.status, 'failure');
  assert.equal(latestActual([success])?.status, 'success');
  assert.equal(
    latestActual([success, failure, { ...success, at: '2026-11-10T03:01:00Z' }])
      ?.status,
    'success',
  );
  b.run.conclusion = 'failure';
  assert.equal(actualResult(b, 'integration')?.status, 'success');
  a.run.conclusion = 'cancelled';
  assert.equal(actualResult(a, 'limina_unit'), undefined);
  const untrusted = successfulView();
  untrusted.attempts.clear();
  assert.throws(
    () => actualResult(untrusted, 'limina_unit'),
    /Unknown execution source/,
  );
  c.plan = seal({ ...c.plan, mode: 'obsolete' });
  assert.equal(audit(c.plan, c, 1).state, 'obsolete');
});
it('seals complete physical coverage and rejects plan inventory tampering', () => {
  const value = plan();
  const checks = [
    'core_checker',
    'package_validation',
    'migrate_unit',
    'tooling',
  ];
  const integration = ['limina_integration', 'migrate_integration'];
  for (const tuple of ['win32-22.22.3', 'darwin-22.22.3']) {
    assert.deepEqual(
      selected(value, 'validation', tuple, 'checks'),
      tuple === 'darwin-22.22.3'
        ? ['core_checker', 'package_validation', 'tooling']
        : checks,
    );
    assert.deepEqual(
      selected(value, 'validation', tuple, 'integration'),
      integration,
    );
    assert.deepEqual(selected(value, 'validation', tuple, 'all'), []);
  }
  assert.deepEqual(selected(value, 'validation', 'linux-22.22.3', 'all'), [
    ...checks,
    ...integration,
  ]);
  assert.deepEqual(selected(value, 'limina-unit', 'darwin-22.22.3', '3-3'), [
    'limina_unit',
    'migrate_unit',
  ]);
  assert.equal(tuples(value.rollingNode).length, 8);
  const units = Map.groupBy(unitMatrix(value.rollingNode), (row) => row.key);
  assert.equal(units.size, 6);
  for (const [key, rows] of units)
    assert.deepEqual(
      rows.map((row) => row.shard),
      key.startsWith('linux-')
        ? ['1-2', '2-2']
        : key.startsWith('darwin-')
          ? ['1-3', '2-3', '3-3']
          : ['1-4', '2-4', '3-4', '4-4'],
      key,
    );
  assert.equal(new Set(tuples('24.15.0').map((tuple) => tuple.key)).size, 7);
  assert.equal(admitPlan(value).mode, 'full');
  const altered = structuredClone(value);
  if (altered.domains.limina_unit.mode === 'run')
    altered.domains.limina_unit.required.pop();
  assert.throws(() => admitPlan(seal(altered)), /inventory/);
  const entries = Object.entries(matrices(value));
  for (const [key, encoded] of entries)
    if (key.endsWith('_matrix'))
      assert.ok(JSON.parse(encoded).include.length > 0);
});
function actionOutputs(
  paths: string[],
  classified: Record<string, string[]>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of ['all_files', ...Object.keys(policy)]) {
    const values = name === 'all_files' ? paths : classified[name] || [];
    result[name] = String(values.length > 0);
    result[name + '_count'] = String(values.length);
    result[name + '_files'] = JSON.stringify(values);
  }
  return result;
}
it('routes benchmark-only changes to repository gates and core validation', () => {
  const paths = [
    'packages/limina/bench/analysis-cache-codec.bench.ts',
    'packages/ecosystem-ci/src/run.ts',
  ];
  const filters = parse(
    readFileSync(
      new URL('../../../../.github/ci/filters.yml', import.meta.url),
      'utf8',
    ),
  ) as Record<string, string[]>;
  const matched = paths.filter((file) =>
    filters.limina_bench?.some((glob) => path.posix.matchesGlob(file, glob)),
  );
  assert.deepEqual(matched, paths);
  const output = actionOutputs(paths, { limina_bench: matched });
  assert.deepEqual(classification(paths, output).affected, [
    'repository_gates',
    'core',
  ]);
});
it('audits actual paths independently of known filters and preserves unusual path bytes', () => {
  const paths = ['docs/a b.md', 'docs/tab\tline\n中文.md', '.agents/hidden.md'];
  const output = actionOutputs(paths, {
    docs_markdown: paths.slice(0, 2),
    repository_docs: paths.slice(2),
  });
  assert.deepEqual(classification(paths, output).affected, [
    'repository_gates',
    'docs',
  ]);
  assert.throws(
    () =>
      classification(
        [...paths, 'unknown/new'],
        actionOutputs([...paths, 'unknown/new'], { docs_markdown: paths }),
      ),
    /Unknown/,
  );
  assert.throws(() => classification(paths, {}), /inventory/);
  assert.throws(
    () => classification(paths, { ...output, all_files_files: '[]' }),
    /disagreement/,
  );
  assert.throws(
    () => classification(paths, { ...output, invented_files: '[]' }),
    /inventory/,
  );
  assert.throws(
    () =>
      classificationBudget([
        { paths: Array.from({ length: 1001 }, (_, index) => String(index)) },
      ]),
    /limit/,
  );
  assert.throws(
    () => classificationBudget([{ paths: ['x'.repeat(32_000)] }]),
    /limit/,
  );
});
it('uses net tree differences, both rename paths and baseline directory existence', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'affected-git-'));
  const run = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString('utf8')
      .trim();
  const commit = () => {
    run('add', '--all');
    run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return run('rev-parse', 'HEAD');
  };
  try {
    run('init', '-q');
    mkdirSync(path.join(cwd, 'docs'));
    writeFileSync(path.join(cwd, 'docs', 'old.md'), 'base');
    const a = commit();
    writeFileSync(path.join(cwd, 'docs', 'old.md'), 'failed');
    commit();
    writeFileSync(path.join(cwd, 'docs', 'old.md'), 'base');
    const reverted = commit();
    assert.deepEqual(diff(a, reverted, cwd).paths, []);
    const unusual = 'space tab\tline\n中文.md';
    // Windows also rejects control characters through update-index --index-info.
    // Build tree objects directly so the real diff retains the complete NUL path.
    const blob = run('rev-parse', a + ':docs/old.md');
    const tree = (entry: string) =>
      execFileSync('git', ['mktree', '-z'], {
        cwd,
        input: Buffer.from(entry + '\0'),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
        .toString('utf8')
        .trim();
    const documentation = tree('100644 blob ' + blob + '\t' + unusual);
    const root = tree('040000 tree ' + documentation + '\tdocs');
    const renamed = run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit-tree',
      root,
      '-p',
      reverted,
      '-m',
      'tree rename',
    );
    assert.deepEqual(diff(a, renamed, cwd).paths, [
      'docs/old.md',
      'docs/' + unusual,
    ]);
    mkdirSync(path.join(cwd, 'docs', 'new'));
    writeFileSync(path.join(cwd, 'docs', 'new', 'a.md'), 'new');
    const added = commit();
    assert.throws(() => diff(a, added, cwd), /New directory/);
    assert.equal(isAncestor(added, a, cwd), false);
    assert.throws(() => nul(Buffer.from([0xff, 0])), /encoded data/);
    assert.throws(
      () => parseDiff(Buffer.from('R100\0old\0new\0')),
      /Malformed/,
    );
    assert.throws(() => parseDiff(Buffer.from('T\0docs/a\0')), /Unsupported/);
    assert.equal(gitText(['rev-parse', 'HEAD'], cwd), added);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
it('proves a merge second-parent ancestor is not a base-history checkpoint', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'affected-merge-'));
  const run = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString('utf8')
      .trim();
  const commit = () => {
    run('add', '--all');
    run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return run('rev-parse', 'HEAD');
  };
  try {
    run('init', '-q');
    writeFileSync(path.join(cwd, 'base'), 'a');
    commit();
    run('checkout', '-qb', 'feature');
    writeFileSync(path.join(cwd, 'head'), 'b');
    const head = commit();
    run('checkout', '-qb', 'base', 'HEAD~1');
    writeFileSync(path.join(cwd, 'base'), 'c');
    const base = commit();
    run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'merge',
      '--no-ff',
      '-qm',
      'synthetic',
      head,
    );
    const merge = run('rev-parse', 'HEAD');
    assert.equal(isAncestor(head, merge, cwd), true);
    assert.equal(isAncestor(head, base, cwd), false);
    assert.equal(run('rev-parse', 'HEAD^1'), base);
    assert.equal(readFileSync(path.join(cwd, 'head'), 'utf8'), 'b');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('closes same-SHA history without a created/success filter and keeps later failure barriers', async (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-history-'));
  const previous = process.cwd();
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'local-fixture';
  const run = (...arguments_: string[]) =>
    execFileSync('git', arguments_, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  const commit = (content: string) => {
    writeFileSync(path.join(directory, 'file'), content);
    run('add', '--all');
    run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return run('rev-parse', 'HEAD');
  };
  try {
    run('init', '-q');
    const a = commit('a');
    const b = commit('b');
    const current = commit('a');
    process.chdir(directory);
    const make = (targetSha: string, runId: number, ordinal: number) => {
      const value = fullPlan(
        { ...identity, targetSha, runId },
        contractHash(targetSha, '24.22.1'),
        '24.22.1',
        'fixture',
      );
      const view = successfulView(value);
      const completed = new Date(
        Date.now() - 3_600_000 + ordinal * 60_000,
      ).toISOString();
      for (const job of view.jobs)
        for (const step of job.steps) step.completed_at = completed;
      view.run.created_at = completed;
      return view;
    };
    const original = make(a, 10, 0);
    const priorSuccess = make(b, 11, 1);
    const laterFailure = make(b, 12, 2);
    fail(laterFailure, 'limina_unit');
    laterFailure.run.created_at = new Date(
      Date.now() - 60 * 86_400_000,
    ).toISOString();
    const skipped = make(b, 13, 3);
    fail(skipped, 'limina_unit', 'skipped');
    const views = [original, priorSuccess, laterFailure, skipped];
    const target = fullPlan(
      { ...identity, targetSha: current, runId: 99 },
      contractHash(current, '24.22.1'),
      '24.22.1',
      'current',
    );
    const api = new GitHub('example/ci');
    const queries: Record<string, string>[] = [];
    context.mock.method(api, 'runs', async (query: Record<string, string>) => {
      queries.push(query);
      return views
        .filter((view) =>
          query.head_sha
            ? view.run.head_sha === query.head_sha
            : view !== laterFailure,
        )
        .map((view) => view.run);
    });
    const history = new History(api, target);
    context.mock.method(
      history,
      'view',
      async (record: ApiRun) =>
        views.find((view) => view.run.id === record.id)!,
    );
    const result = await history.resolve();
    assert.equal(result.checkpoints.limina_unit.successfulSha, a);
    assert.equal(result.mustRun.has('limina_unit'), true);
    assert.equal(result.checkpoints.integration.successfulSha, b);
    assert.equal(result.mustRun.has('integration'), false);
    assert.deepEqual(diff(a, current).paths, []); // A known failure still forces execution after a revert.
    assert.ok(
      queries.some(
        (query) =>
          query.head_sha === b && !('created' in query) && !('status' in query),
      ),
    );
    laterFailure.run.status = 'in_progress';
    await assert.rejects(history.resolve(), /incomplete/);
  } finally {
    process.chdir(previous);
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
    rmSync(directory, { recursive: true, force: true });
  }
});
it('bounds concurrent history reads through body consumption and releases failed reads', async (context) => {
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'local-fixture';
  try {
    const api = new GitHub('example/ci');
    let active = 0;
    let peak = 0;
    context.mock.method(api, 'response', async (endpoint: string) => {
      peak = Math.max(peak, ++active);
      if (endpoint.endsWith('/zip')) {
        await nextTurn();
        active--;
        throw new Error('artifact unavailable');
      }
      const response = Response.json({
        total_count: 0,
        jobs: [],
        artifacts: [],
      });
      const json = response.json.bind(response);
      response.json = async () => {
        await nextTurn();
        active--;
        return json();
      };
      return response;
    });
    const runs = Array.from({ length: 4 }, (_, index) => index + 1);
    await Promise.all(
      runs.flatMap((id) => [
        api.artifacts(id),
        assert.rejects(
          api.jsonArtifact(
            {
              id,
              name: 'plan',
              expired: false,
              created_at: new Date().toISOString(),
            },
            'plan.json',
          ),
          /artifact unavailable/,
        ),
        ...Array.from({ length: 25 }, (_, index) => api.jobs(id, index + 1)),
      ]),
    );
    assert.equal(active, 0);
    assert.ok(peak > 1 && peak <= 8, `observed ${peak} concurrent reads`);
    assert.deepEqual(await api.jobs(5, 1), []);
  } finally {
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
  }
});

it('paginates API evidence and fails closed on record limits, truncation and timeouts', async (context) => {
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'local-fixture';
  try {
    const api = new GitHub('example/ci');
    const visited: string[] = [];
    context.mock.method(api, 'get', async (suffix: string) => {
      visited.push(suffix);
      return {
        total_count: 101,
        jobs: suffix.endsWith('page=1')
          ? Array.from({ length: 100 }, (_, index) => ({ id: index }))
          : [{ id: 100 }],
      };
    });
    assert.equal(
      (await api.pages('/actions/runs/1/attempts/1/jobs', 'jobs')).length,
      101,
    );
    assert.equal(visited.length, 2);
    const limited = new GitHub('example/ci');
    context.mock.method(limited, 'get', async () => ({
      total_count: 1001,
      jobs: [],
    }));
    await assert.rejects(limited.pages('/jobs', 'jobs'), /limit/);
    const truncated = new GitHub('example/ci');
    context.mock.method(truncated, 'get', async () => ({
      total_count: 1,
      jobs: [],
    }));
    await assert.rejects(truncated.pages('/jobs', 'jobs'), /Truncated/);
    assert.throws(() => new GitHub('example/ci', -1).remaining(), /exhausted/);
  } finally {
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
  }
});

it('retries transient API pagination drift with fresh pages and still fails closed when persistent', async (context) => {
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'local-fixture';
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
  }));
  try {
    // Single-page overlap: total_count lags behind items during concurrent artifact upload.
    const overlapping = new GitHub('example/ci');
    let overlapCalls = 0;
    context.mock.method(overlapping, 'response', async () => {
      overlapCalls++;
      return Response.json({
        total_count: overlapCalls === 1 ? 2 : 3,
        artifacts: [{ id: 1 }, { id: 2 }, { id: 3 }],
      });
    });
    const recovered = await overlapping.artifacts(1);
    assert.equal(recovered.length, 3);
    assert.equal(overlapCalls, 2);

    // Multi-page drift: total_count changes on page 2, then duplicate ID across pages, then consistent.
    const drifting = new GitHub('example/ci');
    const driftEndpoints: string[] = [];
    let driftAttempt = 0;
    context.mock.method(drifting, 'response', async (endpoint: string) => {
      driftEndpoints.push(endpoint);
      const isPageOne = endpoint.endsWith('page=1');
      if (isPageOne) driftAttempt++;
      if (isPageOne) {
        return Response.json({ total_count: 101, artifacts: pageOne });
      }
      if (driftAttempt === 1) {
        return Response.json({
          total_count: 102,
          artifacts: [{ id: 101 }, { id: 102 }],
        });
      }
      return Response.json({
        total_count: 101,
        artifacts: [{ id: driftAttempt === 2 ? 100 : 101 }],
      });
    });
    assert.equal((await drifting.artifacts(2)).length, 101);
    assert.equal(driftAttempt, 3);
    assert.equal(driftEndpoints.length, 6);

    // Persistent overlap still fails closed once retries are exhausted.
    const persistent = new GitHub('example/ci');
    context.mock.method(persistent, 'response', async () =>
      Response.json({ total_count: 1, artifacts: [{ id: 1 }, { id: 2 }] }),
    );
    await assert.rejects(persistent.artifacts(3), /Overlapping API pages/);
  } finally {
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
  }
});

it('binds current CI Status to its workflow and reads execution receipts in bounded batches', async (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-release-'));
  const previous = process.cwd();
  const token = process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const attempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GH_TOKEN = 'local-fixture';
  process.env.GITHUB_REPOSITORY = 'example/ci';
  process.env.GITHUB_RUN_ATTEMPT = '1';
  try {
    execFileSync('git', ['init', '-q'], { cwd: directory });
    writeFileSync(path.join(directory, 'source'), 'release fixture');
    execFileSync('git', ['add', '--all'], { cwd: directory });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=CI Test',
        '-c',
        'user.email=ci@example.invalid',
        'commit',
        '-qm',
        'fixture',
      ],
      { cwd: directory },
    );
    process.chdir(directory);
    const targetSha = gitText(['rev-parse', 'HEAD']);
    const value = fullPlan(
      { ...identity, targetSha },
      contractHash(targetSha, '24.22.1'),
      '24.22.1',
      'release',
    );
    const view = successfulView(value);
    const source = structuredClone(view.jobs[0]!);
    view.jobs.push(
      { ...source, id: 500, name: 'Plan' },
      { ...source, id: 501, name: 'CI Status' },
    );
    const artifacts = view.receipts.map((item, index) => ({
      id: index + 1,
      name: artifactName('receipt', 1, item.job + '-' + item.tuple, item.shard),
      expired: false,
      created_at: value.createdAt,
    }));
    let active = 0;
    let peak = 0;
    context.mock.method(GitHub.prototype, 'run', async () => view.run);
    context.mock.method(GitHub.prototype, 'artifacts', async () => artifacts);
    context.mock.method(GitHub.prototype, 'jobs', async () => view.jobs);
    context.mock.method(
      GitHub.prototype,
      'jsonArtifact',
      async ({ id }: { id: number }) => {
        peak = Math.max(peak, ++active);
        if (id === 1) await new Promise<void>((done) => setImmediate(done));
        else await Promise.resolve();
        active--;
        return view.receipts[id - 1];
      },
    );
    await assert.rejects(
      currentAudit({ ...value, repository: 'different/ci' }),
      /Plan repository mismatch/,
    );
    const workflowId = view.run.workflow_id;
    view.run.workflow_id = 0;
    await assert.rejects(currentAudit(value), /Invalid Workflow ID/);
    view.run.workflow_id = workflowId;
    const receipt = await currentAudit(value);
    assert.equal(receipt.workflowId, workflowId);
    assert.equal(receipt.viewAttempt, 1);
    assert.ok(peak > 1 && peak <= 4, 'Expected bounded parallel receipt reads');
    assert.deepEqual(receipt.jobs, view.receipts);
  } finally {
    process.chdir(previous);
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
    if (repo === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = repo;
    if (attempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = attempt;
    rmSync(directory, { recursive: true, force: true });
  }
});

async function releaseFixture(context: TestContext) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-release-pr-'));
  const previous = process.cwd();
  const event = path.join(directory, 'event.json');
  const environment = {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: event,
    GITHUB_REF: 'refs/pull/42/merge',
    GITHUB_SHA: '',
    GITHUB_REPOSITORY: identity.repository,
    GITHUB_REPOSITORY_ID: String(identity.repositoryId),
    GITHUB_RUN_ID: String(identity.runId),
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW_REF:
      identity.repository + '/.github/workflows/ci.yml@refs/pull/42/merge',
    GITHUB_OUTPUT: path.join(directory, 'outputs'),
    GH_TOKEN: 'local-fixture',
    ROLLING_NODE: '24.22.1',
    AFFECTED_CI: 'enabled',
  };
  const before = Object.fromEntries(
    Object.keys(environment).map((key) => [key, process.env[key]]),
  );
  context.after(() => {
    process.chdir(previous);
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  process.chdir(directory);
  const tree = (version: string) => {
    for (const name of ['limina', 'migrate']) {
      const folder = path.join('packages', name);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, 'package.json'),
        JSON.stringify({ name, version }),
      );
    }
    writeFileSync('packages/limina/CHANGELOG.md', 'Release ' + version);
    gitText(['add', 'packages']);
    return gitText(['write-tree']);
  };
  const commit = (tree: string, subject: string, ...parents: string[]) =>
    gitText([
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit-tree',
      tree,
      '-m',
      subject,
      ...parents.flatMap((parent) => ['-p', parent]),
    ]);
  gitText(['init', '-q']);
  const branch = 'release/limina-v1.0.0-123-1';
  const title = 'release: limina@1.0.0, migrate@1.0.0';
  const baseSha = commit(tree('0.9.0'), 'base');
  const releaseTree = tree('1.0.0');
  const releaseSha = commit(releaseTree, title + ' (#42)', baseSha);
  gitText(['update-ref', 'HEAD', releaseSha]);
  // Publication cannot rely on the temporary merge or deleted PR branch.
  gitText(['clone', '--quiet', '--no-local', '.', 'publication']);
  const headSha = commit(releaseTree, title, baseSha);
  const testedSha = commit(releaseTree, 'test merge', baseSha, headSha);
  gitText(['update-ref', 'HEAD', testedSha]);
  const source = { number: 42, baseSha, headSha, testedSha, releaseSha };

  Object.assign(process.env, environment, { GITHUB_SHA: testedSha });
  const run = {
    ...successfulView().run,
    head_sha: headSha,
    head_branch: branch,
    event: 'pull_request',
  };
  const getRun = context.mock.method(GitHub.prototype, 'run', async () => run);
  const history = context.mock.method(
    History.prototype,
    'resolve',
    async () => {
      throw new Error('No checkpoints');
    },
  );
  const freeze = async (reference: string) => {
    writeFileSync(
      event,
      JSON.stringify({
        action: 'synchronize',
        pull_request: {
          head: { sha: headSha, ref: reference },
          base: {
            sha: baseSha,
            ref: 'main',
            repo: { full_name: identity.repository },
          },
        },
      }),
    );
    await prepare();
    finalize();
    return admitPlan(JSON.parse(readFileSync('.reports/ci/plan.json', 'utf8')));
  };
  const ordinary = await freeze('feature/release/limina-v1');
  assert.equal(ordinary.testedCommit, undefined);
  assert.equal(history.mock.callCount(), 1);
  getRun.mock.mockImplementationOnce(async () => {
    throw new Error('Run unavailable');
  });
  await assert.rejects(freeze(branch), /Run unavailable/);
  const value = await freeze(branch);
  assert.equal(history.mock.callCount(), 1);
  assert.equal(value.mode, 'full');
  assert.equal(value.forced, true);
  assert.equal(
    value.testedCommit,
    execFileSync('git', ['cat-file', 'commit', 'HEAD']).toString('base64'),
  );
  getRun.mock.restore();
  history.mock.restore();

  const view = successfulView(value);
  view.run = run;
  const job = view.jobs[0]!;
  view.jobs.push(
    { ...job, id: 500, name: 'Plan' },
    { ...job, id: 501, name: 'CI Status' },
  );
  const artifacts = [
    {
      id: 1,
      name: artifactName('plan', 1),
      expired: false,
      created_at: value.createdAt,
    },
    {
      id: 2,
      name: artifactName('audit', 1),
      expired: false,
      created_at: value.createdAt,
    },
  ];
  context.mock.method(GitHub.prototype, 'artifacts', async () => artifacts);
  context.mock.method(
    GitHub.prototype,
    'jobs',
    async (_id: number, attempt: number) => view.attempts.get(attempt) ?? [],
  );
  context.mock.method(
    GitHub.prototype,
    'jsonArtifact',
    async ({ id }: { id: number }) => (id === 1 ? view.plan : view.audit),
  );
  process.chdir('publication');
  assert.throws(() => gitText(['cat-file', '-e', testedSha]));
  Object.assign(process.env, {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: releaseSha,
  });
  writeFileSync(
    event,
    JSON.stringify({ before: baseSha, after: releaseSha, forced: false }),
  );
  return { source, view, branch, title, artifacts };
}

it('admits only a checked release PR with a separate Release approval before npm', async (context) => {
  const { source, view, branch, title } = await releaseFixture(context);
  const repo = view.run.repository;
  const pull = {
    number: source.number,
    title,
    merged_at: '2026-12-01T12:00:00Z',
    merge_commit_sha: source.releaseSha,
    base: { ref: 'main', repo },
    head: { sha: source.headSha, ref: branch, repo },
  };
  const rule = { type: 'required_reviewers', reviewers: [{ type: 'User' }] };
  const approval = { state: 'approved', environments: [{ id: 55 }] };
  const routes = {
    pulls: [pull],
    rules: [rule],
    reviews: [approval],
    version: '1.0.0',
    security: {} as Partial<ApiRun>,
    codeqlMerge: source.testedSha,
  };
  context.mock.method(GitHub.prototype, 'get', async (path: string) => {
    if (path === '/commits/' + source.releaseSha + '/pulls')
      return routes.pulls;
    if (path === '/environments/Release')
      return { id: 55, protection_rules: routes.rules };
    if (path === '/actions/runs/' + identity.runId + '/approvals')
      return routes.reviews;
    if (path === '/contents/packages/limina/package.json?ref=main')
      return {
        content: Buffer.from(
          JSON.stringify({ version: routes.version }),
        ).toString('base64'),
      };
    const url = new URL(path, 'https://api.github.com');
    const workflow =
      /^\/actions\/workflows\/(ci|security|codeql)\.yml\/runs$/u.exec(
        url.pathname,
      )?.[1];
    assert.ok(workflow, path);
    assert.equal(url.searchParams.get('event'), 'pull_request');
    assert.equal(url.searchParams.get('head_sha'), source.headSha);
    assert.equal(url.searchParams.has('status'), false);
    const tested =
      workflow === 'codeql' ? routes.codeqlMerge : source.testedSha;
    return {
      workflow_runs: [
        {
          ...view.run,
          head_repository: repo,
          path: '.github/workflows/' + workflow + '.yml',
          display_title: 'Release PR #42 at ' + tested,
          ...(workflow === 'security' && routes.security),
        },
      ],
    };
  });
  routes.rules = [];
  await assert.rejects(admitRelease(false), /required reviewers/);
  routes.rules = [rule];
  routes.reviews = [];
  assert.equal(await admitRelease(false), 'limina/v1.0.0');
  await assert.rejects(admitRelease(true), /Missing Release approval/);
  routes.reviews = [{ ...approval, environments: [{ id: 56 }] }];
  await assert.rejects(admitRelease(true), /Missing Release approval/);
  routes.reviews = [approval];
  assert.equal(await admitRelease(true), 'limina/v1.0.0');
  routes.version = '1.1.0';
  await assert.rejects(admitRelease(true), /superseded/);
  routes.version = '1.0.0';
  routes.codeqlMerge = source.headSha;
  await assert.rejects(admitRelease(true), /disagree/);
  routes.codeqlMerge = source.testedSha;
  for (const bad of [
    { conclusion: 'failure' },
    { status: 'in_progress' },
    { event: 'push' },
    { head_sha: source.releaseSha },
    { head_branch: 'main' },
  ]) {
    routes.security = bad;
    await assert.rejects(admitRelease(true), /security.yml/);
  }
  let attempt = 0;
  routes.security = {
    get run_attempt() {
      return ++attempt;
    },
  };
  await assert.rejects(admitRelease(true), /checks changed/);
  routes.security = {};
  for (const pulls of [
    [],
    [pull, pull],
    [{ ...pull, merge_commit_sha: source.headSha }],
    [{ ...pull, head: { ...pull.head, ref: 'feature' } }],
  ]) {
    routes.pulls = pulls;
    await assert.rejects(admitRelease(false), /one merged release PR/);
  }
});

it('forces full CI for release PRs and binds the tested merge to the squash tree', async (context) => {
  const { source, view } = await releaseFixture(context);
  const api = new GitHub();
  await validatePublication(api, view.run, source);
  await assert.rejects(
    new History(api, view.plan).view({
      ...view.run,
      head_sha: source.testedSha,
    }),
    /Historical plan identity/,
  );
  for (const change of [
    { number: 43 },
    { baseSha: source.releaseSha },
    { headSha: source.baseSha },
    { testedSha: source.headSha },
  ]) {
    await assert.rejects(
      validatePublication(api, view.run, { ...source, ...change }),
      /PR identity/,
    );
  }
  await assert.rejects(
    validatePublication(api, view.run, {
      ...source,
      releaseSha: source.baseSha,
    }),
    /tree differs/,
  );
  const original = view.plan;
  const changePlan = (changes: Partial<Plan>) => {
    view.plan = seal({ ...original, ...changes });
    view.audit = successfulView(view.plan).audit;
  };
  changePlan({ baseHistorySha: source.releaseSha });
  await assert.rejects(
    validatePublication(api, view.run, {
      ...source,
      baseSha: source.releaseSha,
    }),
    /merge parents/,
  );
  changePlan({
    testedCommit: Buffer.concat([
      Buffer.from(original.testedCommit!, 'base64'),
      Buffer.from('changed'),
    ]).toString('base64'),
  });
  await assert.rejects(validatePublication(api, view.run, source), /merge SHA/);
  changePlan({ testedCommit: 'A'.repeat(100_000) });
  await assert.rejects(validatePublication(api, view.run, source), /oversized/);
  changePlan({ testedCommit: original.testedCommit + '!' });
  await assert.rejects(validatePublication(api, view.run, source), /encoding/);
  changePlan({ mode: 'incremental' });
  await assert.rejects(
    validatePublication(api, view.run, source),
    /full PR validation/,
  );
  changePlan({ contractHash: '0'.repeat(64) });
  await assert.rejects(
    validatePublication(api, view.run, source),
    /contract mismatch/,
  );
  changePlan({ workflowId: 0 });
  view.audit.workflowId = view.run.workflow_id;
  await assert.rejects(
    validatePublication(api, view.run, source),
    /PR identity/,
  );
});

it('requires the selected PR attempt, complete audit and successful CI Status', async (context) => {
  const { source, view, artifacts } = await releaseFixture(context);
  const api = new GitHub();
  const validate = () => validatePublication(api, view.run, source);
  const receipt = view.audit;
  for (const changed of [
    { viewAttempt: 2 },
    { contractHash: '0'.repeat(64) },
    { workflowId: 9 },
    { repositoryId: 9 },
    { ref: 'refs/heads/main' },
    { event: 'push' },
    { createdAt: '2000-01-01T00:00:00Z' },
    { createdAt: '2999-01-01T00:00:00Z' },
  ]) {
    view.audit = { ...receipt, ...changed };
    await assert.rejects(validate(), /mismatch|expired/);
  }
  view.audit = receipt;
  artifacts[1]!.expired = true;
  await assert.rejects(validate(), /Missing/);
  artifacts[1]!.expired = false;
  const status = view.jobs.find((job) => job.name === 'CI Status')!;
  status.run_attempt = 2;
  await assert.rejects(validate(), /CI Status/);
  status.run_attempt = 1;
  status.conclusion = 'cancelled';
  await assert.rejects(validate(), /CI Status/);
  status.conclusion = 'success';
  view.audit = { ...receipt, jobs: receipt.jobs.slice(1) };
  await assert.rejects(validate(), /inventory mismatch/);
  view.audit = structuredClone(receipt);
  view.audit.domains.smoke.executions.pop();
  await assert.rejects(validate(), /inventory mismatch/);
  view.audit = receipt;
  fail(view, 'limina_unit', 'cancelled');
  await assert.rejects(validate(), /inventory mismatch/);
});

it('accepts retained PR jobs only after CI Status runs again on the selected attempt', async (context) => {
  const { source, view, artifacts } = await releaseFixture(context);
  const api = new GitHub();
  const rerun = view.jobs.map((job) => ({
    ...job,
    id: job.id + 1000,
    run_attempt: 2,
  }));
  view.attempts.set(2, rerun);
  view.run.run_attempt = 2;
  view.audit.viewAttempt = 2;
  artifacts[1]!.name = artifactName('audit', 2);
  await assert.rejects(validatePublication(api, view.run, source), /CI Status/);
  const status = rerun.find((job) => job.name === 'CI Status')!;
  status.started_at = '2026-11-10T02:00:00Z';
  status.completed_at = '2026-11-10T02:02:00Z';
  await validatePublication(api, view.run, source);
});

it('loads the frozen plan from both single-artifact and multi-artifact download layouts', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-plan-'));
  const cli = new URL('cli.ts', import.meta.url);
  const value = plan();
  try {
    const plans = path.join(directory, '.reports', 'ci', 'plans');
    mkdirSync(plans, { recursive: true });
    writeFileSync(path.join(plans, 'plan.json'), JSON.stringify(value));
    const run = () =>
      execFileSync(process.execPath, [fileURLToPath(cli), 'load-plan'], {
        cwd: directory,
        env: { ...process.env, CI_PLAN_HASH: value.planHash },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    run();
    {
      const restored = readFileSync(
        path.join(directory, '.reports', 'ci', 'plan.json'),
        'utf8',
      );
      assert.equal(JSON.parse(restored).planHash, value.planHash);
    }
    mkdirSync(path.join(plans, 'ci-plan-a1-all-all'));
    renameSync(
      path.join(plans, 'plan.json'),
      path.join(plans, 'ci-plan-a1-all-all', 'plan.json'),
    );
    mkdirSync(path.join(plans, 'ci-plan-a2-all-all'));
    writeFileSync(
      path.join(plans, 'ci-plan-a2-all-all', 'plan.json'),
      JSON.stringify({ schema: 999, planHash: 'different-contract' }),
    );
    run();
    {
      const restored = readFileSync(
        path.join(directory, '.reports', 'ci', 'plan.json'),
        'utf8',
      );
      assert.equal(JSON.parse(restored).planHash, value.planHash);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('freezes a docs-only plan but normalizes Action failures and unknown paths to all domains', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'affected-finalize-'));
  const runGit = (...arguments_: string[]) =>
    execFileSync('git', arguments_, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  const commit = () => {
    runGit('add', '--all');
    runGit(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return runGit('rev-parse', 'HEAD');
  };
  try {
    runGit('init', '-q');
    mkdirSync(path.join(directory, 'docs'));
    writeFileSync(path.join(directory, 'docs', 'a.md'), 'base');
    const base = commit();
    writeFileSync(path.join(directory, 'docs', 'a.md'), 'target');
    const target = commit();
    const value = fullPlan(
      { ...identity, targetSha: target },
      'b'.repeat(64),
      '24.22.1',
      'fixture',
    );
    const checkpoints = Object.fromEntries(
      domains.map((domain) => [
        domain,
        {
          domain,
          successfulSha: base,
          runId: 1,
          viewAttempt: 1,
          contractHash: value.contractHash,
          planHash: 'c'.repeat(64),
          executions: [],
          completedAt: new Date().toISOString(),
        },
      ]),
    );
    const changed = diff(base, target, directory);
    const prepared = {
      plan: value,
      slots: [{ sha: base, ...changed }],
      checkpoints,
      mustRun: [] as (keyof Plan['domains'])[],
    };
    prepared.plan.diffs = [{ baseSha: base, ...changed }];
    const reportDirectory = path.join(directory, '.reports', 'ci');
    mkdirSync(reportDirectory, { recursive: true });
    const output = path.join(directory, 'outputs');
    const raw = actionOutputs(changed.paths, { docs_markdown: changed.paths });
    const invoke = (mode: string, outcome = 'success', filter = raw) => {
      writeFileSync(
        path.join(reportDirectory, 'preparation.json'),
        JSON.stringify(prepared),
      );
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('cli.ts', import.meta.url)), 'finalize'],
        {
          cwd: directory,
          env: {
            ...process.env,
            AFFECTED_CI: mode,
            GITHUB_OUTPUT: output,
            FILTER_OUTCOME_0: outcome,
            FILTER_0: JSON.stringify(filter),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const content = readFileSync(
        path.join(reportDirectory, 'plan.json'),
        'utf8',
      );
      return admitPlan(JSON.parse(content));
    };
    const incremental = invoke('enabled');
    assert.equal(incremental.mode, 'incremental');
    assert.equal(incremental.domains.docs.mode, 'run');
    assert.equal(incremental.domains.limina_unit.mode, 'unaffected');
    assert.deepEqual(
      incremental.nativeTuples.map((tuple) => tuple.key),
      ['linux-22.22.3'],
    );
    assert.equal(incremental.analysis?.docs?.paths[0], 'docs/a.md');
    const documentationJobs = matrices(incremental);
    assert.equal(documentationJobs.native, 'true');
    assert.deepEqual(
      JSON.parse(documentationJobs.native_matrix!).include,
      incremental.nativeTuples,
    );
    assert.deepEqual(
      selected(incremental, 'native-build', 'linux-22.22.3', 'all'),
      ['native_build'],
    );
    const view = successfulView(incremental);
    assert.equal(view.audit.state, 'candidate');
    view.jobs = view.jobs.filter(
      (job) => job.name !== jobName('native-build', 'linux-22.22.3'),
    );
    assert.equal(audit(incremental, view, 1).state, 'failure');
    assert.equal(documentationJobs.validation, 'false');
    assert.equal(documentationJobs.mac_arm, 'false');
    assert.equal(documentationJobs.mac_intel, 'false');
    assert.equal(documentationJobs.mac_intel_validation, 'false');
    assert.ok(
      JSON.parse(documentationJobs.validation_matrix!).include.length > 0,
    );
    for (const value of [
      invoke('shadow'),
      invoke('enabled', 'failure'),
      invoke('enabled', 'success', actionOutputs(changed.paths, {})),
    ]) {
      assert.equal(value.mode, 'full');
      assert.ok(
        Object.values(value.domains).every((domain) => domain.mode === 'run'),
      );
    }
    for (const [domain, group] of [
      ['integration', 'integration'],
      ['tooling', 'checks'],
    ] as const) {
      prepared.mustRun = [domain];
      const output = matrices(invoke('enabled'));
      assert.equal(output.validation, 'true');
      assert.equal(output.mac_intel, 'true');
      assert.equal(output.mac_intel_validation, 'true');
      assert.deepEqual(
        [
          ...JSON.parse(output.mac_intel_validation_matrix!).include,
          ...JSON.parse(output.validation_matrix!).include,
        ],
        validationTuples(value.rollingNode).map((tuple) => ({
          ...tuple,
          shard: tuple.platform === 'linux' ? 'all' : group,
        })),
      );
    }
    prepared.mustRun = ['migrate_unit'];
    const migration = invoke('enabled');
    assert.equal(migration.domains.limina_unit.mode, 'unaffected');
    assert.deepEqual(
      selected(migration, 'limina-unit', 'darwin-22.22.3', '3-3'),
      ['migrate_unit'],
    );
    const migrationJobs = matrices(migration);
    const intel = validationTuples(value.rollingNode).find(
      (tuple) => tuple.platform === 'darwin',
    )!;
    assert.equal(migrationJobs.mac_intel, 'true');
    assert.equal(migrationJobs.mac_intel_validation, 'false');
    assert.equal(migrationJobs.limina_unit, 'false');
    assert.equal(migrationJobs.migrate_unit, 'true');
    assert.deepEqual(JSON.parse(migrationJobs.mac_intel_unit_matrix!).include, [
      { ...intel, shard: '3-3' },
    ]);
    assert.ok(
      JSON.parse(migrationJobs.validation_matrix!).include.every(
        (row: Tuple) => row.platform !== 'darwin',
      ),
    );
    prepared.mustRun = ['smoke'];
    const isolated = invoke('enabled');
    const smoke = matrices(isolated);
    assert.deepEqual(
      new Set(selected(isolated, 'native-build', 'darwin-24.15.0', 'all')),
      new Set(['native_build', 'smoke']),
    );
    prepared.mustRun = ['core'];
    const core = invoke('enabled');
    assert.deepEqual(selected(core, 'native-build', 'darwin-24.15.0', 'all'), [
      'native_build',
    ]);
    assert.throws(
      () =>
        ownUpload(
          core,
          'native-build',
          'darwin-24.15.0',
          1,
          '87',
          'ci-native-a1-darwin-24.15.0-all-' + 'c'.repeat(64),
        ),
      /Unexpected native smoke upload/,
    );
    assert.equal(smoke.mac_arm, 'true');
    assert.equal(smoke.mac_intel, 'false');
    assert.deepEqual(
      JSON.parse(smoke.windows_matrix!).include.map((row: Tuple) => row.key),
      ['win32-22.22.3'],
    );
    assert.deepEqual(
      JSON.parse(smoke.mac_arm_matrix!).include.map((row: Tuple) => row.key),
      ['darwin-24.15.0'],
    );
    assert.ok(
      JSON.parse(smoke.native_matrix!).include.every(
        (row: Tuple) => row.platform !== 'darwin',
      ),
    );
    prepared.mustRun = [];
    const unchanged = diff(target, target, directory);
    prepared.slots = [{ sha: target, ...unchanged }];
    prepared.plan.diffs = [{ baseSha: target, ...unchanged }];
    for (const checkpoint of Object.values(checkpoints))
      checkpoint.successfulSha = target;
    const gatesOnly = invoke('enabled', 'success', actionOutputs([], {}));
    assert.deepEqual(gatesOnly.nativeTuples, []);
    assert.equal(matrices(gatesOnly).mac_arm, 'false');
    assert.equal(matrices(gatesOnly).mac_intel, 'false');
    assert.equal(matrices(gatesOnly).native, 'false');
    assert.ok(
      JSON.parse(matrices(gatesOnly).native_matrix!).include.length > 0,
    );
    assert.deepEqual(
      selected(gatesOnly, 'native-build', 'linux-22.22.3', 'all'),
      [],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('hashes control blobs identically to individual git show across duplicate and unusual paths', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'affected-contract-hash-'));
  const run = (...arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString('utf8')
      .trim();
  const makeTree = (entries: string[]) =>
    execFileSync('git', ['mktree', '-z'], {
      cwd,
      input: Buffer.from(entries.join('\0') + '\0'),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  const writeBlob = (content: string | Buffer) =>
    execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd,
      input: content,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  try {
    run('init', '-q');
    const sharedManifest = writeBlob('{"name":"shared","private":true}\n');
    const configBlob = writeBlob('export default { ok: true };\n');
    const binaryBlob = writeBlob(Buffer.from([0x00, 0xff, 0x0a, 0x41]));
    const ignoredBlob = writeBlob('ignored readme content\n');
    const scriptsTree = makeTree([
      `100644 blob ${configBlob}\ta b\tline\n中文.ts`,
      `100644 blob ${binaryBlob}\tbin.dat`,
    ]);
    const packageATree = makeTree([
      `100644 blob ${sharedManifest}\tpackage.json`,
    ]);
    const packageBTree = makeTree([
      `100644 blob ${sharedManifest}\tpackage.json`,
    ]);
    const packagesTree = makeTree([
      `040000 tree ${packageATree}\ta`,
      `040000 tree ${packageBTree}\tb`,
    ]);
    const rootTree = makeTree([
      `100644 blob ${sharedManifest}\tpackage.json`,
      `100644 blob ${ignoredBlob}\tREADME.md`,
      `040000 tree ${packagesTree}\tpackages`,
      `040000 tree ${scriptsTree}\tscripts`,
    ]);
    const target = run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit-tree',
      rootTree,
      '-m',
      'contract hash fixture',
    );
    const expectedFiles = [
      'package.json',
      'packages/a/package.json',
      'packages/b/package.json',
      'scripts/a b\tline\n中文.ts',
      'scripts/bin.dat',
    ].map((name) => [
      name,
      digest(
        execFileSync('git', ['show', `${target}:${name}`], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      ),
    ]);
    assert.equal(
      contractHash(target, '24.22.1', cwd),
      hashObject({ version: 1, rollingNode: '24.22.1', files: expectedFiles }),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('hashes distinct control blobs whose combined output exceeds one Git buffer', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'affected-large-contract-'));
  const run = (arguments_: string[]) =>
    execFileSync('git', arguments_, { cwd, encoding: 'utf8' }).trim();
  try {
    run(['init', '-q']);
    const content = Buffer.alloc(16 * 1024 * 1024);
    const files = Array.from({ length: 8 }, (_, index) => {
      content[0] = index;
      const name = `scripts/input-${index}`;
      // A synchronous 16 MiB stdin write can stall on macOS. Read the
      // same unfiltered bytes from one scratch file outside the index.
      writeFileSync(path.join(cwd, 'blob'), content);
      const oid = run(['hash-object', '-w', '--no-filters', 'blob']);
      run(['update-index', '--add', '--cacheinfo', '100644', oid, name]);
      return [name, digest(content)];
    });
    assert.equal(
      contractHash(run(['write-tree']), '24.22.1', cwd),
      hashObject({ version: 1, rollingNode: '24.22.1', files }),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('stops resolving older commits once every domain has a verified recent checkpoint', async (context) => {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), 'affected-history-stop-'),
  );
  const previous = process.cwd();
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'local-fixture';
  const run = (...arguments_: string[]) =>
    execFileSync('git', arguments_, {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  const commit = (content: string) => {
    writeFileSync(path.join(directory, 'file'), content);
    run('add', '--all');
    run(
      '-c',
      'user.name=CI Test',
      '-c',
      'user.email=ci@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return run('rev-parse', 'HEAD');
  };
  try {
    run('init', '-q');
    const commits: string[] = [];
    for (let index = 0; index < 8; index++) commits.push(commit(`v${index}`));
    process.chdir(directory);
    const oldest = commits[0]!;
    const recent = commits[6]!;
    const current = commits[7]!;
    const make = (targetSha: string, runId: number, ordinal: number) => {
      const value = fullPlan(
        { ...identity, targetSha, runId },
        contractHash(targetSha, '24.22.1'),
        '24.22.1',
        'fixture',
      );
      const view = successfulView(value);
      const completed = new Date(
        Date.now() - 3_600_000 + ordinal * 60_000,
      ).toISOString();
      for (const job of view.jobs)
        for (const step of job.steps) step.completed_at = completed;
      view.run.created_at = completed;
      return view;
    };
    const oldView = make(oldest, 10, 0);
    const recentView = make(recent, 11, 1);
    const views = [oldView, recentView];
    const target = fullPlan(
      { ...identity, targetSha: current, runId: 99 },
      contractHash(current, '24.22.1'),
      '24.22.1',
      'current',
    );
    const api = new GitHub('example/ci');
    const queriedShas: string[] = [];
    const loadedViews: number[] = [];
    context.mock.method(api, 'runs', async (query: Record<string, string>) => {
      if (query.head_sha) queriedShas.push(query.head_sha);
      return views
        .filter(
          (view) => !query.head_sha || view.run.head_sha === query.head_sha,
        )
        .map((view) => view.run);
    });
    const history = new History(api, target);
    context.mock.method(history, 'view', async (record: ApiRun) => {
      loadedViews.push(record.id);
      return views.find((view) => view.run.id === record.id)!;
    });
    const result = await history.resolve();
    for (const domain of domains)
      assert.equal(result.checkpoints[domain].successfulSha, recent);
    assert.equal(queriedShas.includes(oldest), false);
    assert.deepEqual(loadedViews, [recentView.run.id]);
  } finally {
    process.chdir(previous);
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
    rmSync(directory, { recursive: true, force: true });
  }
});
