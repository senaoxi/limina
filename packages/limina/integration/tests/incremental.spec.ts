import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  withTemporaryDirectory,
  writeText,
} from '../../src/__tests__/helpers/fixture-files';
import {
  createFixturePathResolver,
  toPortablePath,
} from '../../src/__tests__/helpers/path';
import type { IncrementalEvent } from '../../src/application/analysis/incremental-trace';
import { getGeneratedDtsConfigPath } from '../../src/core/build-graph/generated/paths';
import { challengeRecording } from '../incremental/challenge';
import {
  compareRecordings,
  comparisonRows,
  type Difference,
} from '../incremental/compare';
import { expectBehavior } from '../incremental/expectations';
import { inspectProfiles, ipcByMessage } from '../incremental/inspect';
import type { Recording } from '../incremental/record';
import { assertReplayInputs, replay, suites } from '../incremental/replay';
import {
  checkLookup,
  events,
  probeOrder,
  TraceHistory,
} from '../incremental/trace-contract';

// The regular integration suite exercises every entry point and selected
// failure/repair sequences. test:incremental replays every workload in full.
const smoke = [
  ['main-check', 5],
  ['main-graph', 3],
  ['main-source', 6],
  ['main-proof', 3],
  ['chain-check', 7],
  ['chain-proof', 4],
  ['imports-proof', 5],
  ['imports-source', 5],
  ['knip-source', 3],
  ['knip-switch', 14],
  ['switch', 12],
  ['runtime-switch', 9],
  ['execution-inputs', 8],
  ['subscription', 13],
  ['generated-subscription', 12],
  ['extends-proof', 7],
  ['solution-graph', 7],
  ['preset-source', 4],
  ['typed-source', 8],
  ['typed-proof', 10],
  ['routing-check', 7],
  ['malformed-source', 8],
  ['arrival-check', 7],
  ['arrival-graph', 7],
  ['arrival-source', 7],
  ['arrival-proof', 7],
  ['burst-proof', 3],
] as const;

it.each(smoke)(
  'checks actual incremental behavior for %s',
  async (id, length) => {
    const suite = suites.find((item) => item.id === id)!;
    const workload = {
      ...suite.workload,
      steps: suite.workload.steps.slice(0, length),
    };
    const sample = { ...suite, workload };
    const data = await replay(sample, {
      cold: true,
      onStep(step, root) {
        if (id !== 'generated-subscription' || step.lane !== 'check') return;
        const file = createFixturePathResolver(root);
        const output = (name: string) =>
          getGeneratedDtsConfigPath({
            rootDir: root,
            checkerName: 'vue-tsc',
            sourceConfigPath: file('packages', name, 'tsconfig.json'),
          });
        const config = output('a');
        const { references } = JSON.parse(readFileSync(config, 'utf8')) as {
          references?: { path: string }[];
        };
        const directory = path.dirname(config);
        const targets = (references ?? []).map((reference) =>
          toPortablePath(path.resolve(directory, reference.path)),
        );
        const expected = toPortablePath(path.resolve(output('b')));
        expect(targets, step.id).toEqual(
          step.id === 'consumer-detached' ? [] : [expected],
        );
      },
    });
    assertReplayInputs(sample, data);
    if (id.startsWith('main-')) {
      const original = structuredClone(data);
      expect(challengeRecording(data)).toEqual({
        suite: id,
        steps: length,
        transported: length,
      });
      expect(data).toEqual(original);
    }
    if (id === 'main-check') {
      challengeCheckerExits(data);
      // The final bytes are identical. A different intermediate save must
      // still make this a different history.
      const steps = workload.steps.map((step) =>
        step.id === 'body'
          ? { ...step, intermediate: { 'packages/c/src/index.ts': null } }
          : step,
      );
      const changed = { ...suite, workload: { ...workload, steps } };
      expect(() => assertReplayInputs(changed, data)).toThrow(
        /Different scenario inputs/u,
      );
    }
    const history = new TraceHistory();
    for (const step of data.steps) expectBehavior(id, history.check(step));
    switch (id) {
      case 'arrival-check':
      case 'arrival-graph':
      case 'arrival-source':
      case 'arrival-proof': {
        challengeArrival(data);
        break;
      }
      case 'malformed-source': {
        const stream = new TraceHistory();
        const failure = data.steps
          .map((step) => stream.check(step))
          .find(({ step }) => step.id === 'config-syntax')!;
        const attempt = failure.daemon.filter(
          (row) =>
            row.event.kind === 'batch-start' || row.event.kind === 'batch-end',
        );
        expect(attempt).toHaveLength(2);
        const background = structuredClone(attempt);
        const start = background[0]!.event;
        if (start.kind !== 'batch-start')
          throw new Error('Missing failed preparation');
        start.trigger = 'background';
        // Exercise the fixture expectation in isolation. The full history also
        // has to pass sequence and batch validation in the replay runner.
        const extra = {
          ...failure,
          daemon: [...background, ...failure.daemon],
        };
        expect(() => expectBehavior(id, extra)).toThrow();
        extra.step.capture!.prewarmMs = 300;
        expect(() => expectBehavior(id, extra)).not.toThrow();
        start.trigger = 'foreground';
        expect(() => expectBehavior(id, extra)).toThrow();
        break;
      }
      case 'generated-subscription': {
        const unchanged = data.steps.filter(
          (step) =>
            step.id !== 'baseline' &&
            step.changes.length === 0 &&
            step.lane !== 'proof',
        );
        for (const step of unchanged) {
          const daemon = step.profile.incremental.daemon!.events;
          expect(events(daemon, 'batch-start'), step.id).toEqual([]);
          expect(events(daemon, 'runtime-collection'), step.id).toEqual([]);
          expect(events(daemon, 'program-create'), step.id).toEqual([]);
        }
        break;
      }
      case 'subscription': {
        const stream = new TraceHistory();
        const history = data.steps.map((step) => stream.check(step));
        // Keep the cost assertion separate so the performance command can
        // measure an older build that prepared a valid subscription twice.
        for (const { step, daemon } of history) {
          if (step.lane === 'proof') continue;
          const requiresPreparation = [
            'baseline',
            'source-edit',
            'expand-after-edit',
            'edit-on-return',
          ].includes(step.id);
          expect(
            events(daemon, 'batch-start'),
            `unexpected subscription batch at ${step.id}`,
          ).toHaveLength(Number(requiresPreparation));
          if (requiresPreparation) continue;
          expect(events(daemon, 'batch-consumed')).toMatchObject([
            { baseline: false, batchesRun: 0 },
          ]);
          expect(events(daemon, 'runtime-collection')).toEqual([]);
          expect(events(daemon, 'program-create')).toEqual([]);
        }
        const source = history.find(({ step }) => step.id === 'source-edit')!;
        expect(events(source.daemon, 'source-checkpoint')).toHaveLength(1);
        const consumer = events(source.daemon, 'batch-consumed')[0]!;
        consumer.capabilities = ['source:check', 'graph:check'];
        const invalid = new TraceHistory();
        expect(() => {
          for (const step of data.steps) invalid.check(step);
        }).toThrow(/producer did not cover graph:check/u);
        break;
      }
      case 'execution-inputs': {
        for (const step of data.steps) {
          if (step.lane !== 'check') continue;
          const local = events(
            step.profile.incremental.local.events,
            'execution-input-list',
          );
          const daemon = events(
            step.profile.incremental.daemon!.events,
            'execution-input-list',
          );
          const matches = local.filter((event) => event.action === 'matched');
          expect(matches).toHaveLength(1);
          const match = matches[0]!;
          expect(match.visited).toBeGreaterThanOrEqual(260);
          for (const stream of [local, daemon]) {
            const target = stream.filter(
              (event) => event.target === match.target,
            );
            expect(
              target
                .filter((event) => event.action === 'scope')
                .map((event) => event.paths),
            ).toEqual([match.paths]);
            expect(
              target.filter((event) => event.action === 'closure'),
            ).toEqual([]);
          }
        }
        break;
      }
      case 'runtime-switch': {
        const stream = new TraceHistory();
        const steps = data.steps.map((step) => stream.check(step));
        const independent = steps.find(
          ({ step }) => step.id === 'restore-default',
        )!;
        const edited = steps.find(
          ({ step }) => step.id === 'restore-after-vue',
        )!;
        const runtime = edited.daemon.filter(
          ({ event }) => event.kind === 'runtime-collection',
        );
        for (const altered of [
          { ...independent, daemon: [...independent.daemon, ...runtime] },
          {
            ...edited,
            daemon: edited.daemon.filter(
              ({ event }) => event.kind !== 'runtime-collection',
            ),
          },
        ])
          expect(() => expectBehavior(id, altered)).toThrow(
            /runtime collection scope/u,
          );
        const warm = structuredClone(edited);
        warm.step.capture!.prewarmMs = 0;
        expect(() => expectBehavior(id, warm)).not.toThrow();
        expect(() =>
          expectBehavior(id, {
            ...warm,
            daemon: [...warm.daemon, ...runtime],
          }),
        ).toThrow(/runtime collection scope/u);
        expect(() =>
          expectBehavior(id, {
            ...warm,
            daemon: warm.daemon.filter(
              ({ event }) => event.kind !== 'runtime-collection',
            ),
          }),
        ).toThrow(/runtime collection scope/u);
        break;
      }
      case 'knip-switch': {
        const stream = new TraceHistory();
        const steps = data.steps.map((step) => stream.check(step));
        const body = steps.find((entry) => entry.step.id === 'source-c')!;
        const collection = events(body.daemon, 'core-collect')[0]!;
        const config = collection.config;
        Object.assign(collection, { config: 'packages/a/tsconfig.json' });
        expect(() => expectBehavior(id, body)).toThrow(
          /recollected unchanged/u,
        );
        Object.assign(collection, { config });

        const proof = structuredClone(
          steps.find((entry) => entry.step.id === 'proof')!,
        );
        const background = structuredClone(
          body.daemon.filter(({ batch }) => batch !== undefined),
        );
        const start = events(background, 'batch-start')[0]!;
        Object.assign(start, { trigger: 'background' });
        proof.step.capture!.prewarmMs = 0;
        const prior = { ...proof, daemon: [...background, ...proof.daemon] };
        expect(() => expectBehavior(id, prior)).not.toThrow();
        expect(() =>
          expectBehavior(id, { ...prior, previousCapabilities: [] }),
        ).toThrow(/prior Source/u);
        expect(() =>
          expectBehavior(id, {
            ...proof,
            daemon: [...proof.daemon, ...background],
          }),
        ).toThrow(/Proof started/u);
        Object.assign(start, { trigger: 'foreground' });
        expect(() => expectBehavior(id, prior)).toThrow(/Proof started/u);
        const [selection, report] = events(body.daemon, 'knip-probe-check');
        Object.assign(selection!, { phase: 'validation' });
        Object.assign(report!, { phase: 'selection' });
        expect(() => expectBehavior(id, body)).toThrow(/validation order/u);
        Object.assign(selection!, { phase: 'selection' });
        Object.assign(report!, { phase: 'validation', changed: true });
        expect(() => expectBehavior(id, body)).toThrow(
          /retired Knip input changed/u,
        );
        break;
      }
      case 'knip-source': {
        challengeKnipTargets(data);
        break;
      }
      case 'extends-proof': {
        challengeReappearance(data);
        break;
      }
      case 'burst-proof': {
        challengeReplacements(data);
        break;
      }
      case 'main-graph': {
        challengeComparator(data);
        break;
      }
      case 'main-proof': {
        // An unrelated directory can invalidate a watch even if Proof needs
        // no Program and returns the same result. Keep the observation.
        const { copy, event } = changeEvent(data, 2, 'journal');
        Object.assign(event, {
          event: 'directory',
          effective: 'directory',
          file: 'external-1',
          observed: false,
        });
        const replayed = new TraceHistory();
        const body = copy.steps.map((step) => replayed.check(step))[2]!;
        expect(() => expectBehavior(id, body)).toThrow(
          /Unscripted directory event.*external-1/u,
        );
        expect(compareRecordings(data, copy)).toContainEqual(
          expect.objectContaining({ step: 'body', facet: 'daemon.journal' }),
        );
        // The input warning must never mask a different cold result.
        body.step.cold!.exit = 1;
        expect(() => expectBehavior(id, body)).toThrow(
          /incremental verdict differs/u,
        );
        break;
      }
      case 'main-source': {
        challengeReceipts(data);
        // Only a sibling imports a module. Its query must not take the
        // shared base away from the project whose body changed.
        const { copy, event } = changeEvent(data, 2, 'source-checkpoint');
        Object.assign(event, { affected: ['packages/b/tsconfig.json'] });
        const replayed = new TraceHistory();
        const steps = copy.steps.map((step) => replayed.check(step));
        expect(() => expectBehavior(id, steps[2]!)).toThrow(
          /body checkpoint scope/u,
        );
        // Even if the bad checkpoint itself went unchecked, C must not
        // appear as extra work on a later edit of A without that history.
        expect(() => expectBehavior(id, steps[4]!)).toThrow(
          /project invalidation scope/u,
        );
        const original = new TraceHistory();
        const history = data.steps.map((step) => original.check(step));
        expect(history[4]!.priorSourceUpdates).toEqual(
          new Set(['packages/b/tsconfig.json', 'packages/c/tsconfig.json']),
        );
        expect(history[5]!.priorSourceUpdates?.size).toBe(0);
        const selection = history[4]!.daemon.find(
          ({ event }) =>
            event.kind === 'core-select' &&
            event.config === 'packages/b/tsconfig.json',
        );
        expect(selection).toBeDefined();
        Object.assign(selection!.event, { scheduleDirty: true });
        expect(() => expectBehavior(id, history[4]!)).toThrow(
          /checkpoint dirtied the schedule/u,
        );
        break;
      }
      case 'imports-source': {
        challengeRootArrival(data);
        break;
      }
      case 'typed-source': {
        challengeResetBoundary(data);
        break;
      }
      case 'preset-source': {
        challengeOwnership(data);
        // No default
        break;
      }
    }
  },
);

function changeEvent<K extends IncrementalEvent['kind']>(
  data: Recording,
  step: number,
  kind: K,
) {
  const copy = structuredClone(data);
  const event = copy.steps[step]!.profile.incremental.daemon!.events.find(
    (row) => row.event.kind === kind,
  )?.event;
  expect(event?.kind).toBe(kind);
  return { copy, event: event as Extract<IncrementalEvent, { kind: K }> };
}

it('counts the structured failure of a forced check after a mixed package and source edit', async () => {
  const suite = suites.find((item) => item.id === 'main-check')!;
  const { steps } = suite.workload;
  const nested = steps.find((step) => step.id === 'nested-package')!;
  const body = steps.find((step) => step.id === 'body')!;
  const sample = {
    ...suite,
    workload: {
      ...suite.workload,
      steps: [
        steps[0]!,
        { ...nested, edits: { ...nested.edits, ...body.edits }, force: true },
      ],
    },
  };
  const data = await replay(sample, { cold: true });
  assertReplayInputs(sample, data);
  const history = new TraceHistory();
  for (const step of data.steps) expectBehavior(suite.id, history.check(step));
  const failed = data.steps[1]!.profile.ipc!.filter(
    (rpc) => rpc['failed.frames'],
  );
  expect(failed).toHaveLength(1);
  expect(failed[0]!['prepare.failed']).toBe(1);
});

function challengeArrival(data: Recording) {
  const verify = (copy: Recording) => {
    const history = new TraceHistory();
    for (const step of copy.steps)
      expectBehavior(copy.suite, history.check(step));
  };
  const arrival = data.steps.findIndex(
    (step) => step.id === 'member-invalid-arrives',
  );
  const departure = data.steps.findIndex(
    (step) => step.id === 'member-departed',
  );
  const missed = structuredClone(data);
  const first = missed.steps[arrival]!;
  first.verdict = missed.steps[0]!.verdict;
  first.profile.invocation.result = 'passed';
  expect(() => verify(missed)).toThrow(/incremental verdict differs/u);

  // Historical profiles remain comparable but cannot prove reply accounting.
  const historical = structuredClone(data);
  delete historical.steps[arrival]!.profile.ipc;
  expect(compareRecordings(historical, data)).toEqual([]);
  expect(() => verify(historical)).toThrow(/missing per-request IPC evidence/u);

  // Even equal diagnostics can hide a missing or retained package.
  const omitted = changeEvent(data, arrival, 'workspace-members');
  omitted.event.active = omitted.event.active.filter(
    (path) => path !== 'packages/d',
  );
  expect(() => verify(omitted.copy)).toThrow(/wrong active members/u);
  const missingConfig = changeEvent(data, arrival, 'workspace-members');
  missingConfig.event.configs = missingConfig.event.configs.filter(
    (path) => path !== 'packages/d/tsconfig.json',
  );
  expect(() => verify(missingConfig.copy)).toThrow(/wrong member configs/u);
  const retained = changeEvent(data, departure, 'workspace-members');
  retained.event.selected = [...retained.event.selected, 'packages/d'];
  expect(() => verify(retained.copy)).toThrow(/wrong selected members/u);

  for (const [key, error] of [
    ['ipcCalls', /IPC call count/u],
    ['ipcBytes', /IPC request and reply bytes/u],
    ['codecUs', /IPC codec time/u],
    ['workUs', /IPC main reply work/u],
  ] as const) {
    const copy = structuredClone(data);
    const event = events(
      copy.steps[arrival]!.profile.incremental.local.events,
      'client-summary',
    )[0]!;
    const failed = copy.steps[arrival]!.profile.ipc!.find(
      (rpc) => rpc['failed.frames'] === 1,
    )!;
    // Reproduce the original byte omission exactly. Timing can round to zero.
    if (key === 'ipcBytes') event[key] -= failed['failed.bytes']!;
    else event[key]++;
    expect(() => verify(copy)).toThrow(error);
  }
}

function challengeCheckerExits(data: Recording) {
  const sample = structuredClone(data);
  const failed = sample.steps.find((step) => step.id === 'bad-import')!;
  expect(failed.verdict.checkerExits).toHaveLength(1);
  expect(failed.cold!.checkerExits).toHaveLength(1);
  // tsc may emit a different subset of outputs in the fresh workspace.
  failed.verdict.checkerExits = [1];
  failed.cold!.checkerExits = [2];
  const history = new TraceHistory();
  for (const step of sample.steps)
    expectBehavior(sample.suite, history.check(step));

  for (const [id, side, statuses] of [
    ['bad-import', 'verdict', [0]],
    ['bad-import', 'cold', [3]],
    ['bad-import', 'cold', []],
    ['bad-import', 'verdict', [1, 2]],
    ['hot', 'verdict', [1]],
  ] as const) {
    const broken = structuredClone(sample);
    const step = broken.steps.find((item) => item.id === id)!;
    step[side]!.checkerExits = [...statuses];
    expect(() => compareRecordings(sample, broken)).toThrow(/tsc exit/u);
  }
}

function challengeKnipTargets(data: Recording) {
  const inspectBody = (copy: Recording) =>
    inspectProfiles(copy.steps.map((step) => step.profile))[2];
  const client = structuredClone(data);
  const work = events(
    client.steps[2]!.profile.incremental.local.events,
    'client-knip-package',
  )[0]!;
  work.directory = 'packages/b';
  expect(inspectBody(client)).toMatchObject({
    error: expect.stringContaining('Knip execution outside pending packages'),
  });
  const { copy, event } = changeEvent(data, 2, 'knip-publication');
  event.completed = ['packages/b'];
  expect(inspectBody(copy)).toMatchObject({
    error: expect.stringContaining('Knip publication without execution'),
  });
  const altered = structuredClone(data);
  const stamp = events(
    altered.steps[2]!.profile.incremental.daemon!.events,
    'knip-package',
  ).find((item) => item.input?.via === 'stamp')!.input!;
  if (stamp.via !== 'stamp') throw new Error('missing Knip stamp');
  stamp.before = 'missing';
  const history = new TraceHistory();
  const changed = altered.steps.map((step) => history.check(step))[2]!;
  expect(() => expectBehavior(data.suite, changed)).toThrow(
    /Knip invalidation inputs/u,
  );

  // A consistent but misdirected run needs the workload's independent oracle.
  const wrong = structuredClone(data);
  const { daemon, local } = wrong.steps[2]!.profile.incremental;
  const swap = (directory: string) =>
    directory === 'packages/c'
      ? 'packages/b'
      : directory === 'packages/b'
        ? 'packages/c'
        : directory;
  for (const item of events(daemon!.events, 'knip-package'))
    item.packageDirectory = swap(item.packageDirectory);
  for (const item of events(local.events, 'client-knip-package'))
    item.directory = swap(item.directory);
  const published = events(daemon!.events, 'knip-publication')[0]!;
  published.completed = published.completed.map(swap);
  published.cacheRefreshed = published.cacheRefreshed.map(swap);
  const h = new TraceHistory();
  const body = wrong.steps.map((step) => h.check(step))[2]!;
  expect(() => expectBehavior(data.suite, body)).toThrow(
    /Knip client execution/u,
  );
}

function challengeRootArrival(data: Recording) {
  const step = data.steps.find((entry) => entry.id === 'unrelated-root')!;
  const rows = structuredClone(step.profile.incremental.daemon!.events);
  const journal = events(rows, 'journal');
  const file = 'packages/a/src/helper.ts';
  // A watcher can split the save into several notifications. Model a lone
  // update at the last delivery and keep the recorded batch and discovery.
  const version = journal.findLast((event) => event.file === file)!.version;
  const single = rows.filter(
    ({ event }) =>
      event.kind !== 'journal' ||
      event.file !== file ||
      event.version === version,
  );
  const delivery = events(single, 'journal').find(
    (event) => event.file === file,
  )!;
  Object.assign(delivery, { event: 'updated', effective: 'updated' });
  const compared = events(comparisonRows(single, step.changes), 'journal');
  expect(compared.find((event) => event.file === file)?.effective).toBe(
    'created',
  );
  expect(delivery.effective).toBe('updated');
  const ownership = events(single, 'project-probes')[0]!.ownership;
  const arrival = ownership.find((owner) => owner.path === file)!;
  arrival.previous = ['packages/b/tsconfig.json'];
  expect(comparisonRows(single, step.changes)).toEqual(single);
  arrival.previous = [];
  arrival.current = [];
  expect(comparisonRows(single, step.changes)).toEqual(single);
}

function challengeResetBoundary(data: Recording) {
  // Keep the actual admission, workspace reset and fresh baseline. Vary only
  // the delivery of a single new file before the command starts.
  const step = data.steps.find((entry) => entry.id === 'typed-enable')!;
  const rows = step.profile.incremental.daemon!.events;
  const boundary = rows.slice(
    rows.findIndex(({ event }) => event.kind === 'command-admitted'),
  );
  const version = events(boundary, 'command-admitted')[0]!.version;
  const update = {
    seq: 1,
    atUs: 0,
    event: {
      kind: 'journal',
      file: 'shared/policy.ts',
      version,
      event: 'updated',
      effective: 'updated',
      observed: false,
    },
  } as const;
  const withReset = [update, ...boundary];
  expect(comparisonRows(withReset, step.changes)[0]!.event).toMatchObject({
    effective: 'created',
  });
  expect(update.event.effective).toBe('updated');
  expect(comparisonRows(withReset, [...step.changes, ...step.changes])).toEqual(
    withReset,
  );
  for (const row of [
    { ...update, event: { ...update.event, observed: true } },
    { ...update, event: { ...update.event, version: version + 1 } },
    { ...update, event: { ...update.event, effective: 'deleted' as const } },
  ]) {
    expect(comparisonRows([row, ...boundary], step.changes)[0]).toEqual(row);
  }
  const consumed = structuredClone(boundary);
  events(consumed, 'batch-start')[0]!.from = version - 1;
  expect(comparisonRows([update, ...consumed], step.changes)[0]).toEqual(
    update,
  );
  const retained = structuredClone(boundary);
  events(retained, 'workspace-bound')[0]!.reset = false;
  expect(comparisonRows([update, ...retained], step.changes)[0]).toEqual(
    update,
  );
}

function challengeOwnership(data: Recording) {
  const index = data.steps.findIndex((step) => step.id === 'preset-redirect');
  const missing = changeEvent(data, index, 'project-probes');
  missing.event.ownership.length = 0;
  expect(() => compareRecordings(data, missing.copy)).toThrow(
    /candidate count/u,
  );

  // Keep probe counts and the command result intact, but attribute the
  // previously included file to a different project.
  const misplaced = changeEvent(data, index, 'project-probes');
  misplaced.event.ownership[0]!.previous = ['packages/a/tsconfig.json'];
  expect(() => compareRecordings(data, misplaced.copy)).toThrow(
    /reused project changed ownership/u,
  );

  // A plausible change to the correct owner must name the exact file.
  const { copy, event } = changeEvent(data, index, 'project-probes');
  event.ownership[0]!.path = 'packages/c/src/unrelated.ts';
  expect(compareRecordings(data, copy)).toMatchObject([
    { step: 'preset-redirect', facet: 'daemon.project-probes' },
  ]);
  const history = new TraceHistory();
  const changed = copy.steps.map((step) => history.check(step))[index]!;
  expect(() => expectBehavior(copy.suite, changed)).toThrow(
    /untouched source/u,
  );
}

function challengeReappearance(data: Recording) {
  const index = data.steps.findIndex(
    (step) => step.id === 'broken-winner-added',
  );
  const creation = changeEvent(data, index, 'journal');
  const update = changeEvent(data, index, 'journal');
  expect(creation.event.file).toBe('packages/c/selection');
  creation.event.event = 'created';
  creation.event.effective = 'created';
  update.event.event = 'updated';
  update.event.effective = 'updated';
  const variations: Difference[] = [];
  expect(compareRecordings(creation.copy, update.copy, variations)).toEqual([]);
  expect(variations).toMatchObject([{ facet: 'watcher' }]);
  update.event.event = 'created';
  expect(compareRecordings(creation.copy, update.copy)).toMatchObject([
    { step: 'broken-winner-added', facet: 'daemon.journal' },
  ]);
}

function challengeReplacements(data: Recording) {
  const copy = structuredClone(data);
  const last = events(
    copy.steps[2]!.profile.incremental.daemon!.events,
    'journal',
  ).findLast((event) => event.file === 'packages/c/src/index.ts')!;
  expect(last.effective).toMatch(/^(?:updated|created)$/u);
  last.effective = last.effective === 'created' ? 'updated' : 'created';
  last.event = last.effective;
  const variations: Difference[] = [];
  expect(compareRecordings(data, copy, variations)).toEqual([]);
  expect(variations).toMatchObject([{ facet: 'watcher' }]);
  last.event = 'deleted';
  last.effective = 'deleted';
  expect(compareRecordings(data, copy)).toMatchObject([
    { step: 'source-recreated', facet: 'daemon.journal' },
  ]);
}

function challengeComparator(data: Recording) {
  const profiles = data.steps.map((step) => step.profile);
  const reports = inspectProfiles(profiles.toReversed());
  expect(reports.map(({ id }) => id)).toEqual(
    profiles.map(({ invocation }) => invocation.id),
  );
  expect(reports[2]).toMatchObject({
    work: { programs: 1, typescriptCalls: 0 },
  });
  expect(inspectProfiles(profiles.slice(1))).toMatchObject([
    {
      error: expect.stringContaining('missing previous Daemon trace'),
      hint: expect.stringContaining('first check of a fresh Daemon'),
    },
    { error: expect.stringContaining('Incomplete history') },
  ]);
  expect(() => inspectProfiles([...profiles, profiles[0]!])).toThrow(
    /Duplicate profile/u,
  );
  const { copy, event } = changeEvent(data, 0, 'native-module-resolution');
  event.durationUs += 100_000;
  copy.steps[0]!.wallUs += 500_000;
  expect(compareRecordings(data, copy)).toEqual([]);
  const atomic = changeEvent(data, 2, 'journal');
  atomic.event.event = atomic.event.event === 'created' ? 'updated' : 'created';
  expect(compareRecordings(data, atomic.copy)).toEqual([]);
  event.typescriptCalls++;
  expect(compareRecordings(data, copy)).toMatchObject([
    {
      suite: 'main-graph',
      step: 'baseline',
      facet: 'daemon.native-module-resolution',
    },
  ]);
  copy.steps.pop();
  expect(() => compareRecordings(data, copy)).toThrow(/missing or reordered/u);
  const transport = structuredClone(data);
  const body = transport.steps[2]!.profile;
  const summary = events(body.incremental.local.events, 'client-summary')[0]!;
  const requests = body.ipc!;
  const skip = requests.find(
    (rpc) => rpc['governance-task-skip.frames'] === 1,
  )!;
  // Each recording must balance before comparing work across runs.
  summary.ipcUs += 100_000;
  summary.ipcBytes++;
  expect(() => compareRecordings(data, transport)).toThrow(
    /IPC request and reply bytes/u,
  );
  skip['governance-task-skip.bytes'] = skip['governance-task-skip.bytes']! + 1;
  expect(compareRecordings(data, transport)).toEqual([]);
  summary.ipcCalls++;
  expect(() => compareRecordings(data, transport)).toThrow(/IPC call count/u);
  // A second skip has a complete exchange, even if it executes no rule.
  requests.splice(requests.indexOf(skip), 0, { ...skip });
  summary.ipcBytes +=
    skip['request-governance-task.bytes']! +
    skip['governance-task-skip.bytes']!;
  summary.codecUs +=
    skip['request-governance-task.encode']! +
    skip['request-governance-task.server.decode']! +
    skip['governance-task-skip.decode']!;
  summary.workUs += skip['request-governance-task.reply.work']!;
  expect(compareRecordings(data, transport)).toMatchObject([
    { suite: 'main-graph', step: 'body', facet: 'client.client-summary' },
  ]);
  const wrongBatch = changeEvent(data, 2, 'batch-start');
  Object.assign(wrongBatch.event, { files: ['packages/b/src/index.ts'] });
  expect(() => compareRecordings(data, wrongBatch.copy)).toThrow(
    /batch lost a journal path/u,
  );
  const wrongOrigin = changeEvent(data, 2, 'journal');
  Object.assign(wrongOrigin.event, { viaExtends: 'shared/unrelated.json' });
  expect(() => compareRecordings(data, wrongOrigin.copy)).toThrow(
    /wrong extends invalidation source/u,
  );
  const stale = changeEvent(data, 2, 'project-result');
  Object.assign(stale.event, { producer: 999_999 });
  expect(() => compareRecordings(data, stale.copy)).toThrow(/stale snapshot/u);
  const missing = changeEvent(data, 0, 'command-finish');
  Object.assign(missing.event, { approved: false });
  expect(() => compareRecordings(data, missing.copy)).toThrow(
    /unapproved publication/u,
  );
  const edges = changeEvent(data, 2, 'project-edges');
  Object.assign(edges.event, { added: 1 });
  expect(() => compareRecordings(data, edges.copy)).toThrow(
    /missing added edges/u,
  );
  const truncated = structuredClone(data);
  truncated.steps[1]!.profile.incremental.daemon!.omitted++;
  expect(() => compareRecordings(data, truncated)).toThrow(/incomplete trace/u);
}

function challengeReceipts(data: Recording) {
  const { copy, event } = changeEvent(data, 1, 'memo');
  const versions = [{ ...event.versions[0]!, commitId: 999_999 }];
  Object.assign(event, { versions, previous: versions });
  expect(() => compareRecordings(data, copy)).toThrow(/stale/u);
  const receipt = changeEvent(data, 0, 'memo-report');
  Object.assign(receipt.event, { target: 'packages/unrelated/tsconfig.json' });
  expect(() => compareRecordings(data, receipt.copy)).toThrow(
    /wrong Memo target/u,
  );
  const wrongFile = structuredClone(data);
  const file = events(
    wrongFile.steps[0]!.profile.incremental.local.events,
    'client-source-file',
  )[0]!;
  Object.assign(file, { config: 'packages/unrelated/tsconfig.json' });
  expect(() => compareRecordings(data, wrongFile)).toThrow(/wrong project/u);
  const publication = changeEvent(data, 0, 'memo-publication');
  Object.assign(publication.event, { action: 'discard' });
  expect(() => compareRecordings(data, publication.copy)).toThrow(
    /publication mismatch/u,
  );
}

it('compares external resolution evidence without losing the target', async () => {
  await withTemporaryDirectory('limina-external-', async (directory) => {
    const file = createFixturePathResolver(realpathSync.native(directory));
    const suite = suites.find((item) => item.id === 'main-source')!;
    const source = 'packages/c/src/index.ts';
    const initial = {
      ...suite.workload.initial,
      'limina.config.mjs':
        'export default { source: { forbidCrossPackageRelativeImports: true } };\n',
    };
    const steps = [];
    for (const id of ['first', 'second']) {
      const target = file(id, 'anchor.d.ts');
      await writeText(target, 'declare const externalFlag: number;\n');
      steps.push({
        id,
        edits: {
          [source]: `/// <reference path="${target}" />\nexport {};\n`,
        },
      });
    }
    const data = await replay(
      { ...suite, workload: { ...suite.workload, initial, steps } },
      { mode: 'disk', cold: true },
    );
    for (const step of data.steps) {
      expect(step.verdict.codes).toEqual([
        'LIMINA_SOURCE_RELATIVE_IMPORT_ESCAPES_SCOPE',
      ]);
      expect(step.verdict.issues).toHaveLength(1);
      expect(step.verdict.issues[0]).toContain(`/${step.id}/anchor.d.ts`);
      expect(step.verdict).toEqual(step.cold);
    }
    const swapped = structuredClone(data);
    swapped.steps[0]!.cold = data.steps[1]!.cold;
    expect(compareRecordings(data, swapped)).toMatchObject([
      { step: 'first', facet: 'cold' },
    ]);
  });
});

it('retains the watcher spelling of a mixed-case package export across removal and repair', async () => {
  const suite = suites.find((item) => item.id === 'imports-graph')!;
  const { initial, links } = suite.workload;
  const target = 'packages/b/src/AltName.ts';
  const unrelated = 'packages/c/src/ExtraFile.ts';
  const manifest = 'packages/b/package.json';
  const content = 'export const value = 5;\n';
  const workload: typeof suite.workload = {
    initial: {
      ...initial,
      [target]: content,
      [manifest]: initial[manifest]!.replace(
        './src/index.ts',
        './src/AltName.ts',
      ),
    },
    links,
    steps: [
      { id: 'baseline', edits: {} },
      { id: 'hot', edits: {} },
      {
        id: 'target-removed',
        edits: { [target]: null, [unrelated]: 'export const flag = 1;\n' },
      },
      {
        id: 'target-restored',
        edits: { [unrelated]: null, [target]: content },
      },
    ],
  };
  const data = await replay({ ...suite, workload }, { cold: true });
  const history = new TraceHistory();
  expect(data.steps.map((step) => step.verdict.exit)).toEqual([0, 0, 1, 0]);
  for (const step of data.steps) {
    const { daemon } = history.check(step);
    expect(step.verdict).toEqual(step.cold);
    if (step.changes.length === 0) continue;
    const importer = events(daemon, 'project-plan').find(
      (plan) => plan.config === 'packages/a/tsconfig.json',
    );
    expect(importer).toMatchObject({
      lookup: { candidates: 2 },
      evidence: [{ reason: 'lookup', path: target }],
    });
  }
});

it('validates the exact spelling and probe position chosen by the recording host', () => {
  const start = {
    files: ['Other.ts', 'other.ts', 'AltName.ts'],
    contentOnly: false,
  };
  const aliases = { candidates: 2, inputIndices: [0, 2], ownership: [] };
  const folded = probeOrder(start, aliases);
  const distinct = probeOrder(start, { candidates: 3, ownership: [] });
  const lookup = { candidates: 2, checked: 2 };
  checkLookup(folded, lookup, 'AltName.ts');
  checkLookup(distinct, { candidates: 3, checked: 3 }, 'AltName.ts');
  expect(() => checkLookup(folded, lookup, 'altname.ts')).toThrow(
    /early exit/u,
  );
  expect(() =>
    checkLookup(distinct, { candidates: 3, checked: 2 }, 'AltName.ts'),
  ).toThrow(/early exit/u);
  expect(() => probeOrder(start, { ...aliases, inputIndices: [0, 0] })).toThrow(
    /input order/u,
  );
  expect(() => probeOrder(start, { ...aliases, inputIndices: [0, 3] })).toThrow(
    /input order/u,
  );
  expect(() => probeOrder(start, { candidates: 2, ownership: [] })).toThrow(
    /candidate count/u,
  );
});

it('appends ownership changes only once, after direct changes', () => {
  const start = { files: ['config.json', 'added.ts'], contentOnly: false };
  const added = { path: 'added.ts', previous: [], current: ['config.json'] };
  const removed = { path: 'prior.ts', previous: ['config.json'], current: [] };
  const probes = { candidates: 3, ownership: [removed, added] };
  const order = probeOrder(start, probes);
  expect(order).toEqual(['config.json', 'added.ts', 'prior.ts']);
  checkLookup(order, { candidates: 3, checked: 3 }, 'prior.ts');
  expect(() => probeOrder(start, { ...probes, ownership: [added] })).toThrow(
    /candidate count/u,
  );
  expect(() =>
    probeOrder(start, { ...probes, ownership: [removed, removed] }),
  ).toThrow(/duplicate ownership/u);
  expect(() =>
    probeOrder(start, { ...probes, ownership: [{ ...removed, previous: [] }] }),
  ).toThrow(/unchanged ownership/u);
});

it('separates a write immediately after a single creation from a second edit or batch', () => {
  const file = 'packages/c/src/second.ts';
  const add = { file, action: 'add' } as const;
  const created = {
    seq: 1,
    atUs: 11,
    event: {
      kind: 'journal',
      file,
      version: 1,
      event: 'created',
      effective: 'created',
      observed: false,
    },
  } as const;
  const update = {
    seq: 2,
    atUs: 20,
    event: {
      ...created.event,
      version: 2,
      event: 'updated',
      effective: 'updated',
    },
  } as const;
  expect(comparisonRows([created, update], [add])).toEqual([created]);
  expect(comparisonRows([update], [add])).toEqual([update]);
  expect(
    comparisonRows([created, update], [add, { file, action: 'edit' }]),
  ).toEqual([created, update]);
  const later = { ...update, batch: 1 };
  expect(comparisonRows([created, later], [add])).toEqual([created, later]);
  for (const event of [
    { ...update.event, observed: true },
    { ...update.event, event: 'created' as const },
    { ...update.event, effective: 'deleted' as const },
    { ...update.event, viaExtends: 'shared/child.json' },
    { ...update.event, file: 'packages/a/src/index.ts' },
  ]) {
    const separate = { ...update, event };
    expect(comparisonRows([created, separate], [add])).toEqual([
      created,
      separate,
    ]);
  }
});

it('counts IPC once and keeps the closing exchange separate from the CLI snapshot', () => {
  const scope = ['invocation'];
  const key = 'daemon.ipc.validate-inputs';
  const metric = { scope, key: `${key}.success`, unit: 'calls', value: 3 };
  expect(
    ipcByMessage([
      metric,
      { ...metric, scope: ['daemon-request', 'request-1'] },
      { ...metric, key: `${key}.merged`, value: 7 },
      { ...metric, key: `${key}.batches` },
      { ...metric, key: `${key}.failed`, value: 1 },
      { scope, key: `${key}.bytes`, unit: 'bytes', value: 202 },
      { scope, key: `${key}.roundtrip`, unit: 'us', value: 42 },
      {
        scope,
        key: 'daemon.ipc.command-ended.bytes',
        unit: 'bytes',
        value: 288,
      },
      { ...metric, key: 'daemon.ipc.end-command.success', value: 1 },
    ]),
  ).toEqual([
    { message: 'command-ended', calls: 0, bytes: 288, roundtripUs: 0 },
    { message: 'validate-inputs', calls: 4, bytes: 202, roundtripUs: 42 },
    { message: 'end-command', calls: 1, bytes: 0, roundtripUs: 0 },
  ]);
});

it('checks which disk projections and query receipts survive an edit or a new root', async () => {
  const suite = suites.find((item) => item.id === 'imports-source')!;
  const workload = {
    ...suite.workload,
    steps: suite.workload.steps.slice(0, 5),
  };
  const record = await replay(
    { ...suite, workload },
    { cold: true, mode: 'disk' },
  );
  expect(challengeRecording(record)).toEqual({
    suite: suite.id,
    steps: workload.steps.length,
    transported: 0,
  });
  const history = new TraceHistory();
  for (const step of record.steps)
    expectBehavior(suite.id, history.check(step));
  const changed = record.steps.find((step) => step.id === 'importer-body')!;
  expect(
    events(changed.profile.incremental.local.events, 'resolution-callback'),
  ).toContainEqual(
    expect.objectContaining({ channel: 'module', answer: 'receipt', calls: 0 }),
  );
  // Preserve the total number of hits but give A's adoption to B.
  const damaged = structuredClone(record);
  const next = new TraceHistory();
  const checked = damaged.steps.map((step) => next.check(step));
  const body = checked.find(({ step }) => step.id === 'importer-body')!;
  for (const event of events(body.local, 'cache-decision'))
    if (
      event.layer === 'resolved-config-projection' &&
      event.subject === 'packages/a/tsconfig.json'
    )
      event.subject = 'packages/b/tsconfig.json';
  expect(() => expectBehavior(suite.id, body)).toThrow(
    /wrong persisted config projection scope/u,
  );
  const addition = checked.find(({ step }) => step.id === 'unrelated-root')!;
  const rejection = events(addition.local, 'cache-decision').find(
    (event) =>
      event.layer === 'resolved-config-projection' &&
      event.outcome === 'rejected' &&
      event.subject === 'packages/a/tsconfig.json',
  )!;
  rejection.causes = ['projection-absent'];
  expect(() => expectBehavior(suite.id, addition)).toThrow(
    /wrong projection rejection for packages\/a\/tsconfig\.json/u,
  );
});
