import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config/loader.ts';
import { transferConfig } from '../../src/config/transfer.ts';
import { EpochInputs } from '../../src/core/analysis-cache/epoch-inputs.ts';
import { ChangeJournal } from '../../src/daemon/change-journal.ts';
import { DaemonComputeClient } from '../../src/daemon/compute-client.ts';
import { DaemonComputeService } from '../../src/daemon/compute-service.ts';
import { messages } from '../../src/daemon/protocol.ts';
import { WorkspaceSession } from '../../src/daemon/session.ts';
import { LiveFactSet } from '../../src/daemon/snapshot-facts.ts';
import { createLiminaArtifactNamespace } from '../../src/domain/artifacts/namespace.ts';
import {
  canUseVerdictCache,
  readVerdictCache,
  verdictCacheRevision,
  writeVerdictCache,
} from '../../src/governance/verdict-cache.ts';
import {
  AnalysisCacheStore,
  publishDetachedAnalysisCache,
} from '../../src/preflight/analysis-cache-store.ts';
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
    '{"name":"verdict-replay","private":true,"type":"module","packageManager":"npm@11.6.1"}',
  );
  writeFileSync(
    path.join(root, 'package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{}}}',
  );
  writeFileSync(
    path.join(root, 'tsconfig.json'),
    '{"compilerOptions":{"module":"NodeNext","types":[],"noLib":true},"files":["index.ts"]}',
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

// Consume the validation right before the first await. A second request must
// fail both while the first is suspended and after the first has returned.
async function challengeValidation(graph, manifest, rows) {
  const suspended = Promise.withResolvers();
  const snapshot = {
    graph,
    preflight: {
      assertExecutionConfigurationStable() {
        assert.equal(readFileSync(configPath, 'utf8'), 'export default {};');
      },
    },
  };
  const live = new LiveFactSet(
    snapshot,
    manifest,
    () => suspended.promise,
    rows,
  );
  await assert.rejects(live.complete(), /incomplete/i);
  live.read(0);
  const first = live.complete();
  const second = live.complete();
  suspended.resolve();
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['fulfilled', 'rejected'],
  );
  assert.match(results[1].reason.message, /repeated/i);
  await assert.rejects(live.complete(), /repeated/i);
}

async function publishAnalysis(service, prepared) {
  const { cachePublication: publication, snapshotId } = prepared;
  assert.equal(publication.kind, 'write');
  const { published, publishedIndexBytes } = await publishDetachedAnalysisCache(
    {
      namespace,
      publication,
      async assertCurrent() {
        const [result] = await service.validateInputs({
          mode: 'graph',
          snapshotId,
        });
        assert.ok(result.ok, result.errorMessage);
      },
    },
  );
  assert.ok(published && publishedIndexBytes);
  const index = new AnalysisCacheStore({
    namespace,
    configPath: config.configPath,
    identity: publication.identity,
  }).path;
  assert.deepEqual(readFileSync(index), publishedIndexBytes);
  return { index, publishedIndexBytes };
}

// Only the detached analysis index has an optional receipt. Deliver the real
// frame to the service and drop its response after it retains the snapshot.
async function loseAnalysisReply(service, prepared, signal) {
  const { snapshotId } = prepared;
  const { index, publishedIndexBytes } = await publishAnalysis(
    service,
    prepared,
  );
  const outgoing = new PassThrough();
  const incoming = new PassThrough();
  const client = new DaemonComputeClient(outgoing, messages(incoming), signal);
  const requests = messages(outgoing);
  const acknowledgement = client.commitPublication({
    snapshotId,
    publishedIndexBytes,
  });
  const { value: request } = await requests.next();
  assert.equal(request.kind, 'commit-publication');
  const retained = service.commitPublication(request);
  incoming.end();
  const received = await acknowledgement;
  outgoing.end();
  assert.equal((await requests.next()).done, true);
  assert.equal(received, false);
  assert.equal(retained, true);
  assert.equal(service.commitPublication(request), false);
  assert.deepEqual(readFileSync(index), publishedIndexBytes);
  return { retained, received };
}

async function replayFacts(service, session, signal) {
  const prepareRequest = {
    canPublish: true,
    config: transferConfig(config),
    force: false,
    profile: false,
    purpose: 'complete',
    subscriptionCapabilities: ['graph:check'],
  };
  const prepared = await service.prepare(prepareRequest, signal);
  const { graph, generation, snapshotId } = prepared;
  const projects = prepared.graphRoute.projectExtensionsByPath.keys().toArray();
  assert.equal(projects.length, 1);
  let fault = 'detached';
  let manifest;
  let validations = 0;
  bindHydratedGraph(graph, {
    config,
    generation,
    snapshotId,
    managedOutputs: new Map(),
    client: {
      async openFacts(request) {
        manifest = await service.openFacts(request, signal);
        for (const key of ['mode', 'verdict', 'revision']) {
          assert.equal(Object.hasOwn(manifest, key), false);
          assert.equal(Object.hasOwn(request, key), false);
        }
        if (fault === 'detached')
          return { ...manifest, generation: generation + 1 };
        if (fault === 'forged')
          return {
            ...manifest,
            projects: [],
            matches: [{ projectPath: projects[0], matchedDigest: 'unknown' }],
          };
        return manifest;
      },
      async readFactPage(request) {
        return fault === 'missing'
          ? { graphFacts: [], sourceFacts: [] }
          : service.readFactPage(request);
      },
      async validateFacts(request) {
        validations++;
        await service.validateFacts(request, signal);
      },
    },
  });
  const getFacts = (known) =>
    readGovernanceFacts(graph, 'graph', projects, known);
  await assert.rejects(getFacts(), /another snapshot/);
  await assert.rejects(
    readGovernanceFacts(graph, 'proof', []),
    /unsubscribed/i,
  );
  fault = 'forged';
  await assert.rejects(getFacts(), /unknown fact signature/i);
  fault = 'missing';
  await assert.rejects(getFacts(), /incomplete/i);
  await assert.rejects(service.validateFacts(manifest, signal), /incomplete/i);
  fault = undefined;
  const { graphFacts } = await getFacts();
  assert.deepEqual(
    graphFacts.map((row) => row.projectPath),
    projects,
  );
  await challengeValidation(graph, manifest, graphFacts);
  const original = manifest;
  const { digest, projectPath } = graphFacts[0];
  assert.ok(digest);
  const known = new Map([[projectPath, digest]]);
  const stale = { ...scope(), ...governancePublication(graph, 'graph') };
  assert.deepEqual(read(stale), row('competing'));
  const match = await getFacts(known);
  assert.deepEqual(match.graphFacts, [{ projectPath, matchedDigest: digest }]);
  await assert.rejects(
    service.validateFacts(original, signal),
    /no longer active/,
  );
  // Replacing a verdict cannot rebase the earlier client or retire current facts.
  assert.equal(compete('replacement'), 'published');
  assert.equal(await write(stale, 'stale-after-match'), undefined);
  const publication = { ...scope(), ...governancePublication(graph, 'graph') };
  assert.deepEqual(read(publication), row('replacement'));
  assert.equal(
    read({ ...scope(), enabled: canUseVerdictCache({ config, force: true }) }),
    undefined,
  );
  const published = await write(publication, 'last');
  assert.ok(published);
  assert.equal(validations, 1);
  await assert.rejects(service.validateFacts(manifest, signal), /repeated/i);
  const reopened = scope();
  assert.deepEqual(read(reopened), row('last'));
  assert.equal(verdictCacheRevision(reopened, 'graph'), published);
  const analysis = await loseAnalysisReply(service, prepared, signal);
  service.releaseSnapshot(snapshotId);
  assert.equal(service.status().activeHandles, 0);
  await assert.rejects(
    service.validateFacts(manifest, signal),
    /no longer active/,
  );
  // A different physical revision with the same JSON must not be acknowledged.
  const next = await service.prepare(
    { ...prepareRequest, force: true },
    signal,
  );
  const { index, publishedIndexBytes } = await publishAnalysis(service, next);
  appendFileSync(index, ' ');
  assert.equal(session.cache.generation, next.generation);
  const staleRetention = service.commitPublication({
    snapshotId: next.snapshotId,
    publishedIndexBytes,
  });
  assert.equal(staleRetention, false);
  service.releaseSnapshot(next.snapshotId);
  assert.equal(service.status().activeHandles, 0);
  return { published, validations, analysis: { ...analysis, staleRetention } };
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

  const session = new WorkspaceSession();
  const service = new DaemonComputeService({ root, session });
  let result;
  try {
    result = await replayFacts(
      service,
      session,
      new globalThis.AbortController().signal,
    );
  } finally {
    service.close();
    session.close();
  }
  writeFileSync(
    path.join(root, 'observations.json'),
    `${JSON.stringify(
      {
        original,
        competing: verdictCacheRevision(current, 'graph'),
        ...result,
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
