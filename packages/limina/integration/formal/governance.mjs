import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config/loader.ts';
import { EpochInputs } from '../../src/core/analysis-cache/epoch-inputs.ts';
import { ChangeJournal } from '../../src/daemon/change-journal.ts';
import { createLiminaArtifactNamespace } from '../../src/domain/artifacts/namespace.ts';
import {
  readVerdictCache,
  verdictCacheRevision,
  writeVerdictCache,
} from '../../src/governance/verdict-cache.ts';
import {
  bindHydratedGraph,
  governancePublication,
  readGovernanceFacts,
} from '../../src/preflight/daemon-bridge.ts';
import { AnalysisInputDriftError } from '../../src/utils/analysis-input-drift.ts';
import { readAnalysisInput } from '../../src/utils/analysis-input.ts';
import { ResidentAnalysis } from '../../src/utils/resident-analysis.ts';

assert.ok(process.argv[2], 'provide a fresh output directory');
const isChild = process.argv[3] === '--competing-writer';
if (!isChild) mkdirSync(process.argv[2]);
const root = realpathSync.native(process.argv[2]);
const source = path.join(root, 'index.ts');
const configPath = path.join(root, 'limina.config.mjs');
if (!isChild) {
  writeFileSync(
    path.join(root, 'package.json'),
    '{"name":"verdict-replay","private":true}',
  );
  writeFileSync(configPath, 'export default {};');
  writeFileSync(source, 'export const value = 1;');
}
const config = await loadConfig({ cwd: root, configPath, command: 'check' });
const namespace = createLiminaArtifactNamespace({
  rootDir: root,
  generation: 1,
});
const scope = () => ({ config, enabled: true, namespace });
const row = (digest) => ({
  projects: {},
  cycles: { digest, checks: 1, findings: [] },
});
const read = (binding) => readVerdictCache(binding, 'graph');
const write = (binding, digest) =>
  writeVerdictCache(binding, 'graph', row(digest));

function compete(digest) {
  return execFileSync(
    process.execPath,
    [
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      root,
      '--competing-writer',
      digest,
    ],
    { encoding: 'utf8' },
  );
}

// An edge can disappear while the provider is edited again. Hold collection
// after staging the new subscription and let a later edit overtake it.
async function replayProjectQueue() {
  const journal = new ChangeJournal();
  const observed = new Set();
  const resident = new ResidentAnalysis((file) => observed.add(file));
  const consumers = new Map([[source, new Set(['provider', 'app'])]]);
  const provider = new Map([[source, new Set(['provider'])]]);
  const stage = (index) =>
    resident.retainSchedule('projects', 'order', 32, index);
  const edit = () => {
    journal.record(source, 'updated');
    resident.invalidate(source);
  };
  resident.run(() => stage(consumers), 'prepare');
  assert.deepEqual([...observed], [source]);
  edit();
  const captured = journal.version;
  const gate = Promise.withResolvers();
  const delayed = resident.run(async () => {
    resident.borrow('projects');
    stage(provider);
    await gate.promise;
  }, 'prepare');
  edit();
  gate.resolve();
  await delayed;
  assert.deepEqual(journal.since(captured).files, [source]);
  const afterRace = [...resident.pendingProjects('projects')];
  assert.deepEqual(afterRace, ['provider', 'app']);
  resident.run(() => stage(provider), 'prepare');
  assert.equal(resident.pendingProjects('projects').size, 0);
  edit();
  const afterCommit = [...resident.pendingProjects('projects')];
  assert.deepEqual(afterCommit, ['provider']);
  return { afterRace, afterCommit };
}

async function replay() {
  const journal = new ChangeJournal();
  journal.record(source, 'created');
  const captured = journal.version;
  const inputs = new EpochInputs();
  const fixed = Math.floor(Date.now() / 1000) - 10;
  utimesSync(source, fixed, fixed);
  inputs.run(() =>
    readAnalysisInput(source, () => readFileSync(source, 'utf8')),
  );
  await inputs.assertStable();
  const before = statSync(source, { bigint: true });
  writeFileSync(source, 'export const value = 2;');
  utimesSync(source, fixed, fixed);
  const after = statSync(source, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(journal.since(captured).files, []);
  await assert.rejects(inputs.assertStable(), AnalysisInputDriftError);
  journal.record(source, 'deleted');
  const secondReader = journal.version;
  journal.record(source, 'created');
  assert.deepEqual(journal.since(secondReader).files, [source]);
  assert.deepEqual(journal.since(captured).files, [source]);
  journal.record(undefined, 'unknown');
  assert.ok(journal.since(secondReader).overflow);

  const projectQueue = await replayProjectQueue();
  const original = await write(scope(), 'first');
  assert.ok(original);
  const stale = scope();
  const resident = new ResidentAnalysis(() => {
    // Deliberately omit watchers. The next read must see the competing writer.
  });
  resident.run(() => assert.deepEqual(read(stale), row('first')));
  assert.equal(verdictCacheRevision(stale, 'graph'), original);
  assert.equal(compete('competing'), 'published');
  assert.equal(await write(stale, 'stale'), undefined);
  const current = scope();
  resident.run(() => assert.deepEqual(read(current), row('competing')));
  assert.notEqual(verdictCacheRevision(current, 'graph'), original);

  const controller = new globalThis.AbortController();
  const cancelled = {
    ...scope(),
    async beforePublish() {
      assert.equal(compete('contended'), 'skipped');
      controller.abort();
    },
    assertCurrent: () => controller.signal.throwIfAborted(),
  };
  read(cancelled);
  await assert.rejects(write(cancelled, 'cancelled'), { name: 'AbortError' });
  assert.deepEqual(read(scope()), row('competing'));

  // Managed output validation can leave the command valid while retiring
  // only its pending verdict. The original bytes must still be authoritative.
  let isCurrent = true;
  const retired = {
    ...scope(),
    async beforePublish() {
      isCurrent = false;
    },
    canPublish: () => isCurrent,
  };
  read(retired);
  assert.equal(await write(retired, 'retired'), undefined);
  assert.equal(isCurrent, false);
  assert.deepEqual(read(scope()), row('competing'));

  // Exercise the real foreground adapter. The transport can lose an input
  // batch, return a detached reply, or disconnect after a successful rename.
  const { LiveGovernancePlan } = await import(
    '../../src/daemon/governance-planner.ts'
  );
  const graph = { purpose: 'complete' };
  const revision = verdictCacheRevision(current, 'graph');
  const checkedInputs = new EpochInputs();
  checkedInputs.run(() =>
    readAnalysisInput(source, () => readFileSync(source, 'utf8')),
  );
  const snapshot = {
    config,
    graph,
    generation: 1,
    preflight: {
      artifactNamespace: namespace,
      assertExecutionConfigurationStable() {
        assert.equal(readFileSync(configPath, 'utf8'), 'export default {};');
      },
    },
  };
  const project = { projectPath: configPath, declaration: {}, runtime: {} };
  const plan = {
    domain: 'graph',
    generation: 1,
    revision,
    snapshotId: 'active',
    planId: 'graph-plan',
    mode: 'full',
    changeVersion: journal.version,
    matches: [],
    work: [{ projectPath: configPath, reason: 'changed' }],
    metrics: {
      visited: 1,
      collected: 1,
      reused: 0,
      adopted: 0,
      validationUs: 0,
      planningUs: 0,
    },
  };
  const suspended = Promise.withResolvers();
  const race = new LiveGovernancePlan(snapshot, plan, () => suspended.promise, [
    project,
  ]);
  race.read(0);
  const first = race.complete();
  const second = race.complete();
  suspended.resolve();
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'rejected'],
  );
  const validate = (except, replay) =>
    checkedInputs.assertStable(except, replay);
  const partial = new LiveGovernancePlan(snapshot, plan, validate, [project]);
  await assert.rejects(partial.complete());
  assert.equal(partial.commit(revision), false);
  const live = new LiveGovernancePlan(snapshot, plan, validate, [project]);
  let deliveries = 'detached';
  let completions = 0;
  let acknowledgements = 0;
  let retained;
  bindHydratedGraph(graph, {
    config,
    generation: 1,
    snapshotId: 'active',
    managedOutputs: new Map(),
    client: {
      async planGovernance(request) {
        return {
          ...plan,
          configVersion: request.configVersion,
          generation: deliveries === 'detached' ? 0 : 1,
        };
      },
      async readPlanInputs({ offset }) {
        return deliveries === 'missing'
          ? { graphFacts: [], sourceFacts: [] }
          : live.read(offset);
      },
      async completeGovernance() {
        completions++;
        await live.complete();
      },
      async commitGovernance(request) {
        acknowledgements++;
        retained = live.commit(request.revision);
        throw new Error('lost optional receipt');
      },
    },
  });
  await assert.rejects(
    readGovernanceFacts(graph, 'graph', revision),
    /another snapshot/,
  );
  deliveries = 'missing';
  await assert.rejects(
    readGovernanceFacts(graph, 'graph', revision),
    /incomplete/,
  );
  deliveries = 'complete';
  const facts = await readGovernanceFacts(graph, 'graph', revision);
  assert.equal(facts.graphFacts[0].projectPath, configPath);
  const lost = {
    ...scope(),
    ...governancePublication(graph, 'graph'),
  };
  read(lost);
  const published = await write(lost, 'last');
  assert.equal(completions, 1);
  assert.equal(acknowledgements, 1);
  assert.equal(retained, true);
  assert.equal(live.commit(published), false);
  await assert.rejects(live.complete());
  assert.equal(race.commit(revision), false);
  const reopened = scope();
  assert.deepEqual(read(reopened), row('last'));
  assert.equal(verdictCacheRevision(reopened, 'graph'), published);
  writeFileSync(
    path.join(root, 'observations.json'),
    `${JSON.stringify(
      {
        original,
        competing: revision,
        published,
        completions,
        acknowledgements,
        retained,
        changes: journal.status(),
        projectQueue,
      },
      null,
      2,
    )}\n`,
  );
}

if (isChild) {
  const binding = scope();
  read(binding);
  process.stdout.write(
    (await write(binding, process.argv[4])) ? 'published' : 'skipped',
  );
} else {
  await replay();
}
