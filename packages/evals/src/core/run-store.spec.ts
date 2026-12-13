import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { initializationFiles, initializationTask } from '../tasks/I01.ts';
import { activation, evidenceKinds } from './attempt.test-helper.ts';
import { captureTaskSnapshot } from './capture-policy.ts';
import { canonicalTestDirectory } from './directory.test-helper.ts';
import { createExperiment, freezeTaskIdentity } from './experiment.ts';
import { contentIdentity } from './identity.ts';
import { validateMutations } from './mutation.ts';
import type { AttemptFacts } from './outcome.ts';
import {
  type AttemptRecord,
  type EvidenceReference,
  RunStore,
} from './run-store.ts';
import { captureSnapshot, sha256 } from './snapshot.ts';
import { fixedInputs, taskIdentities } from './task.test-helper.ts';

async function fixture(t: TestContext) {
  const root = await canonicalTestDirectory(t, 'eval-journal-');
  const source = path.join(root, 'source');
  mkdirSync(source);
  for (const [file, contents] of Object.entries(initializationFiles)) {
    const target = path.join(source, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  const snapshot = await captureSnapshot(source, 'F0');
  const fixed = contentIdentity('fixed offline fixture');
  const task = initializationTask(snapshot, taskIdentities(fixed));
  const start = await captureTaskSnapshot(source, 'S0', task);
  writeFileSync(path.join(source, '.gitignore'), '.limina/\n');
  const final = await captureTaskSnapshot(source, 'S1', task);
  const plan = createExperiment({
    kind: 'smoke',
    seed: 'fixed-seed',
    ...fixedInputs(fixed),
    tasks: [freezeTaskIdentity(task, fixed, fixed)],
    conditions: [
      { id: 'base', skillDigest: null },
      { id: 'skill', skillDigest: fixed },
      { id: 'explicit-skill', skillDigest: fixed },
    ],
  });
  const directory = path.join(root, 'run');
  const store = new RunStore(directory, plan);
  const facts: AttemptFacts = {
    execution: { status: 'completed', exitCode: 0 },
    captureStatus: 'complete',
    traceStatus: 'complete',
    mutation: validateMutations(task, start, final),
    grade: {
      taskId: task.id,
      graderDigest: fixed,
      status: 'complete',
      assertions: task.gradingContract.requiredAssertions.map((id) => ({
        id,
        passed: true,
      })),
    },
  };
  function writeEvidence(
    kind: EvidenceReference['kind'],
    name: string,
    value: unknown,
  ): EvidenceReference {
    const content = JSON.stringify(value);
    writeFileSync(path.join(directory, name), content);
    return { kind, path: name, sha256: sha256(content) };
  }
  const evidence: EvidenceReference[] = [];
  for (const kind of evidenceKinds) {
    const name = `${kind}.json`;
    evidence.push(
      writeEvidence(kind, name, { kind, syntheticOfflineTest: true }),
    );
  }
  const data: Pick<
    AttemptRecord,
    'facts' | 'usage' | 'time' | 'activation' | 'evidence'
  > = {
    facts,
    usage: null,
    time: { agentMs: null, endToEndMs: null },
    activation: activation(),
    evidence,
  };
  return {
    writeEvidence,
    directory,
    store,
    plan,
    task,
    data,
    snapshot,
    start,
    final,
    fixed,
  };
}

async function gradingReviewFixture(t: TestContext, isKnownFailure = false) {
  const f = await fixture(t);
  const data = structuredClone(f.data);
  data.facts.grade = { ...data.facts.grade!, status: 'error', assertions: [] };
  if (isKnownFailure)
    data.facts.grade = {
      ...f.data.facts.grade!,
      assertions: f.data.facts.grade!.assertions.map((a, index) => ({
        ...a,
        passed: index !== 0,
      })),
    };
  for (const [kind, snapshot] of [
    ['fixture', f.snapshot],
    ['start', f.start],
    ['final', f.final],
  ] as const) {
    const reference = data.evidence.find(
      (reference) => reference.kind === kind,
    )!;
    reference.sha256 = f.writeEvidence(kind, reference.path, snapshot).sha256;
  }
  const original = f.store.finish(f.store.startNext()!.runId, f.task, data);
  const grade = {
    report: f.data.facts.grade!,
    commands: [{ exitCode: 0, timedOut: false }],
  };
  const proof = {
    version: 1,
    kind: 'offline-grading-review',
    modelCalls: 0,
    runId: original.runId,
    experimentIdentity: f.plan.identity,
    originalRecordDigest: contentIdentity(original),
    originalEvidence: original.evidence,
    gradingToolchain: 'fixed offline fixture',
    gradingTimeoutMs: 300_000,
    elapsedMs: 10,
  };
  const writeProof = (value: typeof proof & { assertionsSha256: string }) =>
    f.writeEvidence('grading-review', 'review-proof.json', value);
  function reviewFor(report: typeof grade.report) {
    const assertions = f.writeEvidence('assertions', 'review-assertions.json', {
      ...grade,
      report,
    });
    return {
      runId: original.runId,
      task: f.task,
      originalRecordDigest: proof.originalRecordDigest,
      setupDigest: f.fixed,
      gradingToolchainDigest: f.fixed,
      assertions,
      evidence: writeProof({ ...proof, assertionsSha256: assertions.sha256 }),
    };
  }
  const review = reviewFor(grade.report);
  return { ...f, original, review, reviewFor, writeProof, proof, grade };
}

test('appends a grading review without another execution and preserves the original journal prefix', async (t) => {
  const f = await gradingReviewFixture(t);
  const file = path.join(f.directory, 'attempts.jsonl');
  const before = readFileSync(file);
  const result = f.store.reviewGrading(f.review);
  assert.equal(result.outcome.status, 'passed');
  assert.equal(result.runId, f.original.runId);
  assert.deepEqual(result.time, f.original.time);
  assert.deepEqual(result.usage, f.original.usage);
  assert.equal(f.store.summary().attempts.length, 1);
  assert.equal(f.store.summary().inFlight, null);
  assert.equal(f.store.next()!.ordinal, 1);
  assert.notEqual(f.store.next()!.slot.id, result.slot.id);
  assert.deepEqual(readFileSync(file).subarray(0, before.length), before);
  const historical = RunStore.openAt(
    f.directory,
    before.length,
    sha256(before),
  );
  assert.equal(
    historical.summary().attempts[0]!.outcome.status,
    'grader_error',
  );
  assert.equal(
    RunStore.open(f.directory).summary().attempts[0]!.outcome.status,
    'passed',
  );
  assert.equal(
    result.gradingReview!.originalRecordDigest,
    contentIdentity(f.original),
  );
  assert.throws(() => f.store.reviewGrading(f.review), /grading review/);
  assert.throws(
    () => RunStore.open(f.directory).reviewGrading(f.review),
    /Read-only/,
  );
});

test('rejects a grading review with foreign inputs, missing assertions or changed evidence', async (t) => {
  const f = await gradingReviewFixture(t);
  const before = readFileSync(path.join(f.directory, 'attempts.jsonl'));
  for (const changes of [
    { runId: 'foreign' },
    { originalRecordDigest: contentIdentity('foreign') },
    { setupDigest: contentIdentity('other setup') },
    { gradingToolchainDigest: contentIdentity('other grader runtime') },
    { task: { ...f.task, prompt: 'different task contract' } },
  ])
    assert.throws(
      () => f.store.reviewGrading({ ...f.review, ...changes }),
      /grading review/,
    );
  const changed = f.reviewFor({ ...f.grade.report, assertions: [] });
  assert.throws(() => f.store.reviewGrading(changed), /grading review/);
  assert.deepEqual(
    readFileSync(path.join(f.directory, 'attempts.jsonl')),
    before,
  );
});

test('keeps review failures final and rejects changes to its resource and provenance contract', async (t) => {
  const f = await gradingReviewFixture(t);
  for (const changes of [
    { gradingTimeoutMs: 300_001 },
    { modelCalls: 1 },
    { gradingToolchain: 'different runtime' },
    { originalEvidence: [] },
  ]) {
    const evidence = f.writeProof({
      ...f.proof,
      assertionsSha256: f.review.assertions.sha256,
      ...changes,
    });
    assert.throws(
      () => f.store.reviewGrading({ ...f.review, evidence }),
      /grading review/,
    );
  }
  const input = f.reviewFor({
    ...f.grade.report,
    assertions: f.grade.report.assertions.map((a, index) => ({
      ...a,
      passed: index !== 0,
    })),
  });
  assert.equal(f.store.reviewGrading(input).outcome.status, 'assertion_failed');
  assert.throws(() => f.store.reviewGrading(input), /grading review/);
  const known = await gradingReviewFixture(t, true);
  assert.equal(known.original.outcome.status, 'assertion_failed');
  assert.throws(
    () => known.store.reviewGrading(known.review),
    /grading review/,
  );
});

test('journal resumes remaining slots, never retries an Agent failure or overwrites a result', async (t) => {
  const f = await fixture(t);
  assert.throws(
    () => f.store.startNext({ slotId: 'stale-claim', ordinal: 1 }),
    /slot claim changed/,
  );
  assert.equal(f.store.summary().inFlight, null);
  const first = f.store.startNext()!;
  assert.throws(() => f.store.startNext(), /Unfinished attempt/);
  const failed = f.store.finish(first.runId, f.task, {
    ...f.data,
    facts: { ...f.data.facts, execution: { status: 'completed', exitCode: 7 } },
  });
  assert.equal(failed.outcome.status, 'agent_error');
  assert.throws(
    () => f.store.finish(first.runId, f.task, f.data),
    /already finished/,
  );
  const resumed = new RunStore(f.directory, f.plan);
  const second = resumed.startNext()!;
  assert.notEqual(second.slotId, first.slotId);
  assert.equal(second.ordinal, 1);
  resumed.finish(second.runId, f.task, f.data);
  assert.equal(resumed.summary().attempts.length, 2);
  const mutation = resumed.summary().attempts[1]!.facts.mutation;
  assert.ok(mutation?.status === 'accepted');
  assert.equal(mutation.changes[0]?.path, '.gitignore');
  assert.equal(
    resumed.summary().slots.filter((slot) => slot.status === 'not_run').length,
    1,
  );
  writeFileSync(path.join(f.directory, 'trace.json'), 'lost trace content');
  const summary = resumed.summary();
  assert.equal(
    summary.slots.find((slot) => slot.slot.id === first.slotId)?.status,
    'agent_error',
  );
  assert.equal(
    summary.slots.find((slot) => slot.slot.id === second.slotId)?.status,
    'unknown',
  );
  assert.throws(
    () =>
      new RunStore(
        f.directory,
        createExperiment({ ...f.plan.inputs, seed: 'different order' }),
      ),
    /different frozen experiment/,
  );
});

test('only captured infrastructure evidence authorizes one replacement; all attempts remain recorded', async (t) => {
  const f = await fixture(t);
  const first = f.store.startNext()!;
  const facts: AttemptFacts = {
    ...f.data.facts,
    execution: {
      status: 'infra_error',
      evidence: {
        phase: 'transport',
        recordId: contentIdentity('missing evidence'),
      },
    },
  };
  assert.throws(
    () => f.store.finish(first.runId, f.task, { ...f.data, facts }),
    /captured evidence/,
  );
  const content = 'synthetic transport-failure observation';
  writeFileSync(path.join(f.directory, 'failure.txt'), content);
  facts.execution = {
    status: 'infra_error',
    evidence: { phase: 'transport', recordId: sha256(content) },
  };
  const data = {
    ...f.data,
    facts,
    evidence: [
      ...f.data.evidence,
      {
        kind: 'infrastructure' as const,
        path: 'failure.txt',
        sha256: sha256(content),
      },
    ],
  };
  f.store.finish(first.runId, f.task, data);
  const replacement = f.store.startNext()!;
  assert.equal(replacement.slotId, first.slotId);
  assert.equal(replacement.ordinal, 2);
  f.store.finish(replacement.runId, f.task, data);
  assert.notEqual(f.store.next()!.slot.id, first.slotId);
  assert.equal(f.store.summary().attempts.length, 2);
});

test('unfinished state, lost artifacts and partial journal cannot become successful empty attempts', async (t) => {
  const f = await fixture(t);
  const started = f.store.startNext()!;
  const resumed = new RunStore(f.directory, f.plan);
  assert.throws(() => resumed.startNext(), /reconciliation/);
  assert.equal(
    resumed.summary().slots.filter((slot) => slot.status === 'in_flight')
      .length,
    1,
  );
  assert.throws(
    () => resumed.finish(started.runId, f.task, { ...f.data, evidence: [] }),
    /Passing attempts require/,
  );
  writeFileSync(path.join(f.directory, 'final.json'), 'tampered artifact');
  assert.throws(
    () => resumed.finish(started.runId, f.task, f.data),
    /evidence changed/,
  );
  const unknown = resumed.finish(started.runId, f.task, {
    ...f.data,
    evidence: [],
    facts: {
      execution: { status: 'unknown' },
      captureStatus: 'unknown',
      traceStatus: 'unknown',
      mutation: null,
      grade: null,
    },
  });
  assert.equal(unknown.outcome.status, 'unknown');
  appendFileSync(path.join(f.directory, 'attempts.jsonl'), '{');
  assert.throws(() => resumed.next(), /Incomplete attempt journal/);
});
