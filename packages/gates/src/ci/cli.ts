import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { ArtifactSource } from './artifacts.ts';
import {
  createArtifact,
  ownUpload,
  restoreArtifact,
  selectArtifact,
  waitForNativeBuild,
  waitForOwnUpload,
} from './artifacts.ts';
import { admitPlan, files, fixedNode, fullPlan, selected } from './contract.ts';
import { assertHead, contractHash } from './git.ts';
import { GitHub } from './github.ts';
import {
  invariant,
  message,
  outputs,
  readJson,
  requiredEnvironment,
  writeJson,
} from './io.ts';
import { finalize, identity, prepare } from './planner.ts';
import { admitRelease } from './release.ts';
import { status } from './status.ts';
import type { ArtifactManifest, JobReceipt, StepState } from './types.ts';

async function main(): Promise<void> {
  const [command, ...arguments_] = process.argv.slice(2);
  if (command === 'load-plan') {
    const expected = process.env.CI_PLAN_HASH;
    const directory = '.reports/ci/plans';
    const matches = existsSync(directory)
      ? readdirSync(directory).flatMap((name) => {
          const file =
            name === 'plan.json'
              ? path.join(directory, name)
              : path.join(directory, name, 'plan.json');
          if (!existsSync(file)) return [];
          const raw = readJson<{ planHash?: unknown }>(file);
          return raw.planHash === expected ? [admitPlan(raw)] : [];
        })
      : [];
    if (matches.length === 1) writeJson(files.plan, matches[0]);
    else {
      invariant(
        !expected && process.env.CI_JOB !== 'status',
        'Frozen Plan unavailable; rerun all jobs',
      );
      const id = identity();
      const rolling = process.env.ROLLING_NODE || '24.15.0';
      writeJson(
        files.plan,
        fullPlan(
          id,
          contractHash(id.targetSha, rolling),
          rolling,
          'Missing remote Plan: execution fallback only',
        ),
      );
    }
    return;
  }
  if (command === 'prepare') {
    await prepare();
    return;
  }
  if (command === 'finalize') {
    finalize();
    return;
  }
  if (command === 'publish') {
    const [phase] = arguments_;
    invariant(
      arguments_.length === 0 ||
        (arguments_.length === 1 && phase === 'approved'),
      'Unexpected publication arguments',
    );
    outputs({ tag: await admitRelease(phase === 'approved') });
    return;
  }
  if (command === 'status') {
    await status();
    return;
  }
  const plan = admitPlan(readJson(files.plan));
  const job = requiredEnvironment('CI_JOB');
  const tuple = requiredEnvironment('CI_TUPLE');
  const shard = process.env.CI_SHARD || 'all';
  const attempt = Number(requiredEnvironment('GITHUB_RUN_ATTEMPT'));
  switch (command) {
    case 'admit': {
      assertHead(plan.targetSha);
      invariant(
        plan.mode !== 'obsolete' &&
          plan.runId === Number(requiredEnvironment('GITHUB_RUN_ID')) &&
          plan.repository === requiredEnvironment('GITHUB_REPOSITORY') &&
          plan.targetSha === requiredEnvironment('GITHUB_SHA') &&
          plan.contractHash === contractHash(plan.targetSha, plan.rollingNode),
        'Plan admission failed',
      );
      const steps = selected(plan, job, tuple, shard);
      outputs({
        ...Object.fromEntries(steps.map((step) => ['run_' + step, 'true'])),
      });

      break;
    }
    case 'artifact-create': {
      invariant(arguments_[0] === 'native', 'Unknown artifact kind');
      createArtifact(plan, arguments_[0], job, tuple, attempt);

      break;
    }
    case 'artifact-select-upload': {
      const name = requiredEnvironment('CI_UPLOADED_NAME');
      const source = ownUpload(
        plan,
        job,
        tuple,
        attempt,
        requiredEnvironment('CI_UPLOADED_ID'),
        name,
      );
      // Use a fresh client for each read to avoid replaying a cached list.
      await waitForOwnUpload(source.id, name, () =>
        GitHub.forPlan(plan).artifacts(plan.runId),
      );
      writeJson('.reports/ci/artifact-source.json', source);
      outputs({ artifact_id: String(source.id) });

      break;
    }
    case 'artifact-select': {
      invariant(arguments_[0] === 'native', 'Unknown artifact kind');
      // Each GitHub client memoizes its Jobs API responses.
      if (job === 'validation' && tuple === 'darwin-' + fixedNode)
        await waitForNativeBuild(tuple, () =>
          GitHub.forPlan(plan).jobs(plan.runId, attempt),
        );
      await selectArtifact(GitHub.forPlan(plan), plan, arguments_[0], tuple);

      break;
    }
    case 'artifact-restore': {
      restoreArtifact(
        plan,
        readJson<ArtifactSource>('.reports/ci/artifact-source.json'),
      );

      break;
    }
    case 'receipt': {
      const artifacts = existsSync('.reports/ci/consumed.json')
        ? readJson<ArtifactManifest[]>('.reports/ci/consumed.json')
        : [];
      const receipt: JobReceipt = {
        schema: 1,
        repository: plan.repository,
        runId: plan.runId,
        executionAttempt: attempt,
        job,
        tuple,
        shard,
        targetSha: plan.targetSha,
        planHash: plan.planHash,
        contractHash: plan.contractHash,
        steps: JSON.parse(requiredEnvironment('CI_STEPS')) as Record<
          string,
          StepState
        >,
        artifacts,
        createdAt: new Date().toISOString(),
      };
      writeJson(files.receipt, receipt);

      break;
    }
    default:
      throw new Error('Unknown CI command: ' + command);
  }
}
try {
  await main();
} catch (error) {
  process.stderr.write(message(error) + '\n');
  process.exitCode = 1;
}
