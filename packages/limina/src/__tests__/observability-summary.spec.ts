import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  intervalUnionUs,
  summarizeProfile,
} from '../application/analysis/observability-summary';
import type {
  CacheCause,
  CacheFact,
  ContextRecord,
  DecisionRecord,
  GraphFields,
  Interval,
  ProfileScope,
  WorkEnd,
  WorkRecord,
} from '../application/analysis/observability-types';

type SummaryInput = Parameters<typeof summarizeProfile>[0];
type AdoptionOrigin = Extract<
  CacheFact,
  { outcome: 'adopted'; stage: 'adoption' }
>['origin'];

const empty: SummaryInput = {
  work: [],
  graphs: [],
  projects: [],
  contexts: [],
  decisions: [],
  metrics: [],
  cachePolicy: 'read-write',
  inventoryComplete: false,
  dropped: 0,
};

const createInput = (overrides: Partial<SummaryInput> = {}): SummaryInput => ({
  ...empty,
  ...overrides,
});
const summarize = (overrides: Partial<SummaryInput> = {}) =>
  summarizeProfile(createInput(overrides));
const modeOf = (base: SummaryInput, overrides: Partial<SummaryInput> = {}) =>
  summarizeProfile({ ...base, ...overrides }).mode;

const graph = (
  id: string,
  source: 'computed' | 'restored',
  overrides?: Partial<GraphFields>,
): GraphFields & { id: string } => ({
  id,
  result: id,
  purpose: 'complete',
  source,
  producer: `${id}-producer`,
  prepared: [
    { gate: 'core', atUs: 30 },
    { gate: 'preflight', atUs: 34 },
  ],
  ...overrides,
});

const producer = (
  id: string,
  end: 'computed' | 'restored',
  parent?: string,
): WorkRecord => ({
  id: `${id}-producer`,
  scope: ['graph', id],
  op: 'graph.prepare.core',
  end,
  time: [1, 30],
  ...(parent !== undefined && { parent }),
});

const work = (
  id: string,
  scope: ProfileScope,
  operation: string,
  end: 'computed' | 'performed' | 'restored',
  time: Interval,
  extra?: { parent?: string; pass?: number },
): WorkRecord => ({
  id,
  scope,
  op: operation,
  end,
  time,
  ...extra,
});

const failed = (
  id: string,
  scope: ProfileScope,
  operation: string,
  time: Interval,
  reason: string,
  extra?: { parent?: string; pass?: number },
): WorkRecord => ({
  id,
  scope,
  op: operation,
  end: 'failed',
  time,
  reason,
  ...extra,
});

const contextRecord = (
  id: string,
  overrides?: Partial<Omit<ContextRecord, 'id'>>,
): ContextRecord => ({
  id,
  project: 'p',
  providerRun: 'v',
  provider: 'native',
  checker: 'tsc',
  role: 'locked',
  ...overrides,
});

const adopted = (
  id: string,
  workId: string,
  layer: string,
  extra?: {
    basis?: readonly string[];
    origin?: AdoptionOrigin;
    subject?: string;
  },
): Extract<DecisionRecord, { outcome: 'adopted'; stage: 'adoption' }> => ({
  id,
  work: workId,
  layer,
  stage: 'adoption',
  outcome: 'adopted',
  origin: extra?.origin ?? 'prior-disk',
  ...(extra?.basis !== undefined && { basis: extra.basis }),
  ...(extra?.subject !== undefined && { subject: extra.subject }),
});

const absent = (id: string, code: string): DecisionRecord => ({
  id,
  work: 'command',
  layer: 'analysis-snapshot',
  stage: 'lookup',
  outcome: 'absent',
  causes: [{ code }],
});

const admission = (
  id: string,
  workId: string,
  layer: string,
  outcome: 'bypassed' | 'rejected',
  code: string,
  basis?: readonly string[],
): DecisionRecord => ({
  id,
  work: workId,
  layer,
  stage: 'admission',
  outcome,
  causes: [{ code }],
  ...(basis !== undefined && { basis }),
});

const notAdopted = (
  id: string,
  workId: string,
  layer: string,
  cause: CacheCause,
): DecisionRecord => ({
  id,
  work: workId,
  layer,
  stage: 'adoption',
  outcome: 'not-adopted',
  causes: [cause],
});

const snapshotDisk = adopted('disk', 'command', 'analysis-snapshot');

describe('analysis observability evidence', () => {
  it('rejects contradictory cache decisions and ready/joined terminal records', () => {
    expectTypeOf<{
      stage: 'lookup';
      outcome: 'published';
    }>().not.toExtend<CacheFact>();
    expectTypeOf<{
      stage: 'publication';
      outcome: 'failed';
      causes: [];
    }>().not.toExtend<CacheFact>();
    expectTypeOf<{
      stage: 'admission';
      outcome: 'adopted';
      origin: 'prior-disk';
    }>().not.toExtend<CacheFact>();
    expectTypeOf<{
      stage: 'adoption';
      outcome: 'adopted';
    }>().not.toExtend<CacheFact>();
    expectTypeOf<{
      stage: 'publication';
      outcome: 'published';
      origin: 'unknown';
    }>().not.toExtend<CacheFact>();
    expectTypeOf<{
      end: 'shared';
      reuse: 'joined';
      time: [0, 10];
    }>().not.toExtend<WorkEnd>();
    expectTypeOf<{
      end: 'shared';
      reuse: 'ready';
      producer: { work: 'w' };
      atUs: 3;
      time: [0, 3];
    }>().not.toExtend<WorkEnd>();
    expectTypeOf<{
      end: 'shared';
      reuse: 'ready';
      producer: { work: 'w' };
      atUs: 3;
    }>().toExtend<WorkEnd>();
  });

  it('unions overlapping sibling intervals, keeping observer and shared wait out of execution attribution', () => {
    expect(
      intervalUnionUs([
        [9, 12],
        [2, 7],
        [6, 10],
        [14, 14],
        [20, 23],
      ]),
    ).toBe(13);
    const scope = ['context', 'ctx'] as const;
    const result = summarize({
      work: [
        work('parent', ['project', 'p'], 'validation', 'performed', [0, 30]),
        work('a', scope, 'native', 'computed', [1, 12], { parent: 'parent' }),
        work('b', scope, 'native', 'computed', [8, 15], { parent: 'parent' }),
        work('observer', scope, 'profile.sample', 'performed', [19, 21], {
          parent: 'parent',
        }),
        {
          id: 'join',
          parent: 'parent',
          scope,
          op: 'acquire',
          end: 'shared',
          reuse: 'joined',
          producer: { work: 'a' },
          time: [8, 17],
        },
        {
          id: 'ready',
          parent: 'parent',
          scope,
          op: 'acquire',
          end: 'shared',
          reuse: 'ready',
          producer: { work: 'a' },
          atUs: 25,
        },
      ],
      projects: [{ id: 'p', path: 'pkg/tsconfig.json' }],
      contexts: [contextRecord('ctx')],
    });
    expect(result.projectRows[0]).toMatchObject({
      workUnionUs: 30,
      sharedWaitUs: 9,
    });
    expect(result.contextRows[0]).toMatchObject({
      workUnionUs: 14,
      sharedWaitUs: 9,
    });
    expect(result.workTimings[0]).toMatchObject({
      inclusiveUs: 30,
      exclusiveUs: 12,
    });
  });

  it('does not turn truncated or unmeasured work into zero', () => {
    const summary = summarize({
      projects: [
        { id: 'p', path: 'tsconfig.json' },
        { id: 'q', path: 'q.json' },
      ],
      work: [work('a', ['project', 'p'], 'check', 'computed', [1, 7])],
      dropped: 1,
    });
    expect(summary.projectRows[0]).toMatchObject({
      state: 'partial',
      workUnionUs: null,
      observedWorkUnionUs: 6,
    });
    expect(summary.projectRows[1]).toMatchObject({
      state: 'unavailable',
      workUnionUs: null,
    });
    expect(summary.workTimings[0]?.exclusiveUs).toBeNull();
    expect(summary.mode).toBe('unavailable');
  });

  it('preserves preparation gates, materialization and later ready delivery independently', () => {
    const graphScope = ['graph', 'g'] as const;
    const summary = summarize({
      work: [
        producer('g', 'restored'),
        work('apply', graphScope, 'graph.materialize', 'performed', [12, 41]),
        work(
          'retire',
          graphScope,
          'graph.apply.artifacts',
          'performed',
          [35, 37],
          {
            parent: 'apply',
          },
        ),
        work(
          'apply-selected',
          graphScope,
          'graph.apply.artifacts',
          'performed',
          [39, 40],
          { parent: 'apply' },
        ),
      ],
      graphs: [
        graph('g', 'restored', {
          applied: { work: 'apply', plan: 'p', atUs: 40 },
          receipt: { id: 's', slot: 'slot', view: 'view', atUs: 42 },
        }),
        {
          id: 'g-core',
          purpose: 'complete',
          result: 'g',
          request: 'read',
          requestGate: 'core',
          requestAtUs: 10,
          deliveredAtUs: 31,
        },
        {
          id: 'g-read',
          purpose: 'complete',
          result: 'g',
          request: 'reused',
          requestGate: 'receipt',
          requestAtUs: 50,
          deliveredAtUs: 52,
        },
        {
          id: 'prod',
          purpose: 'producer-build',
          prepared: [{ gate: 'preflight', atUs: 2 }],
        },
      ],
    });
    expect(summary.firstCompleteGraphPrepared).toEqual({
      gate: 'core',
      atUs: 30,
    });
    expect(summary.firstCompleteReceiptCommittedUs).toBe(42);
    expect(summary.graphRows[0]?.artifactsApplyElapsedUs).toBe(3);
    expect(summary.graphRows[1]).toMatchObject({
      graphPrepareElapsedUs: 20,
      requestDeliveryUs: 21,
    });
    expect(summary.graphRows[2]).toMatchObject({
      graphPrepareElapsedUs: null,
      requestDeliveryUs: 2,
    });
    expect(
      summarize({ graphs: [graph('read', 'computed')] })
        .firstCompleteReceiptCommittedUs,
    ).toBeNull();
  });

  it('classifies completed work from its own producer and upstream decisions', () => {
    const input = createInput({
      graphs: [graph('g', 'restored')],
      work: [producer('g', 'restored')],
      decisions: [
        snapshotDisk,
        adopted('hit', 'g-producer', 'analysis-graph', { basis: ['disk'] }),
      ],
    });
    expect(modeOf(input)).toBe('warm');
    expect(modeOf(input, { decisions: [snapshotDisk] })).toBe('unavailable');

    const incremental = createInput({
      graphs: [graph('g', 'computed')],
      work: [producer('g', 'computed')],
      decisions: [
        snapshotDisk,
        admission(
          'miss',
          'g-producer',
          'analysis-graph',
          'rejected',
          'changed',
          ['disk'],
        ),
      ],
    });
    expect(modeOf(incremental)).toBe('incremental');
    expect(
      modeOf(incremental, {
        graphs: [...incremental.graphs, graph('h', 'restored')],
        work: [...incremental.work, producer('h', 'restored')],
        decisions: [
          ...incremental.decisions,
          adopted('hit', 'h-producer', 'analysis-graph', { basis: ['disk'] }),
        ],
      }),
    ).toBe('mixed');
    expect(
      modeOf(incremental, { decisions: [absent('empty', 'no-index')] }),
    ).toBe('cold');
    expect(modeOf(empty)).toBe('not-applicable');
  });

  it('classifies managed graph bypass from the exact context it consumes', () => {
    const skip = admission(
      'skip',
      'g-producer',
      'analysis-graph',
      'bypassed',
      'producer-build-plan',
      ['disk'],
    );
    const prior = adopted('earlier-context', 'routing', 'native-context', {
      basis: ['disk'],
      subject: 'tsconfig.json',
    });
    const reuse = adopted('context-use', 'g-producer', 'native-context', {
      origin: 'invocation-memory',
      subject: 'tsconfig.json',
    });
    const input = createInput({
      graphs: [graph('g', 'computed', { purpose: 'producer-build' })],
      work: [
        work('command', ['invocation'], 'command', 'performed', [0, 35]),
        work(
          'routing',
          ['invocation'],
          'checker-ownership-discovery',
          'performed',
          [1, 4],
          { parent: 'command' },
        ),
        producer('g', 'computed', 'command'),
      ],
      decisions: [snapshotDisk, skip, prior],
    });
    expect(
      summarizeProfile({ ...input, decisions: [...input.decisions, reuse] })
        .graphModes,
    ).toMatchObject([{ mode: 'unavailable', basis: ['skip', 'g-producer'] }]);

    const scoped = summarizeProfile({
      ...input,
      decisions: [...input.decisions, { ...reuse, basis: [prior.id] }],
    });
    expect(scoped.mode).toBe('incremental');
    expect(scoped.graphModes).toMatchObject([
      { mode: 'incremental', basis: ['skip', 'g-producer', 'context-use'] },
    ]);

    const emptyLookup = absent('empty', 'no-index');
    expect(
      modeOf(input, {
        decisions: [
          snapshotDisk,
          prior,
          emptyLookup,
          { ...skip, basis: [emptyLookup.id] },
        ],
      }),
    ).toBe('cold');
    for (const cachePolicy of ['forced', 'disabled']) {
      expect(
        modeOf(input, {
          cachePolicy,
          decisions: [{ ...skip, basis: undefined }],
        }),
      ).toBe('cold');
    }
  });

  it('classifies current graph preparation from semantic context reuse and Program work', () => {
    const candidate = work(
      'candidate-program',
      ['context', 'candidate'],
      'native-program-create',
      'computed',
      [1, 2],
      { parent: 'g-producer' },
    );
    const input = createInput({
      graphs: [graph('g', 'computed')],
      work: [producer('g', 'computed'), candidate],
      projects: [{ id: 'a', path: 'tsconfig.json' }],
      contexts: [
        contextRecord('candidate', {
          project: 'a',
          providerRun: 'initial',
          provider: 'typescript',
          role: 'declaration-candidate',
        }),
      ],
      decisions: [
        snapshotDisk,
        adopted('context', 'g-producer', 'native-context', {
          subject: 'tsconfig.json',
        }),
      ],
    });
    const warm = summarizeProfile(input);
    expect(warm.mode).toBe('warm');
    expect(warm.projectRows[0]).toMatchObject({
      state: 'restored',
      programs: [{ op: 'native-program-create', attempts: 1, created: 1 }],
    });
    expect(warm.contextRows[0]?.state).toBe('rebuilt');
    expect(
      summarizeProfile({
        ...input,
        work: [
          producer('g', 'computed'),
          failed(
            'candidate-program',
            ['context', 'candidate'],
            'native-program-create',
            [1, 2],
            'compiler-failed',
            { parent: 'g-producer' },
          ),
        ],
      }).projectRows[0]?.state,
    ).toBe('failed');
    expect(
      modeOf(input, {
        work: [
          producer('g', 'computed'),
          { ...candidate, scope: ['project', 'a'] as const },
        ],
      }),
    ).toBe('incremental');
    expect(modeOf(input, { decisions: [snapshotDisk] })).toBe('unavailable');
  });

  it('classifies a complete context rebuild after prior snapshot admission', () => {
    const input = createInput({
      graphs: [graph('g', 'computed')],
      work: [
        producer('g', 'computed'),
        work(
          'current-program',
          ['project', 'a'],
          'native-program-create',
          'computed',
          [1, 2],
          { parent: 'g-producer' },
        ),
      ],
      decisions: [
        adopted('snapshot', 'command', 'analysis-snapshot'),
        notAdopted('rebuild', 'current-program', 'native-context', {
          code: 'context-dirty',
        }),
      ],
    });
    expect(summarizeProfile(input)).toMatchObject({
      mode: 'cold',
      graphModes: [
        { mode: 'cold', basis: ['rebuild', 'g-producer', 'current-program'] },
      ],
    });
    expect(modeOf(input, { hasOmittedSemanticAdoption: true })).toBe(
      'unavailable',
    );
    expect(summarizeProfile({ ...input, dropped: 1 }).graphModes[0]?.mode).toBe(
      'unavailable',
    );
    const earlierDisk = adopted(
      'earlier-resolution',
      'command',
      'native-resolution',
    );
    const resolution = (origin: AdoptionOrigin) =>
      adopted('resolution', 'current-program', 'native-resolution', { origin });
    for (const origin of ['unknown', 'invocation-memory'] as const) {
      expect(
        modeOf(input, {
          decisions: [...input.decisions, earlierDisk, resolution(origin)],
        }),
      ).toBe('unavailable');
    }
    expect(
      modeOf(input, {
        decisions: [...input.decisions, resolution('prior-disk')],
      }),
    ).toBe('incremental');
  });

  it('keeps a cold invocation cold across a provider handoff from memory', () => {
    const refreshed = adopted('handoff', 'command', 'analysis-snapshot', {
      basis: ['initial-rejection'],
      origin: 'invocation-memory',
    });
    const input = createInput({
      graphs: [graph('g', 'computed'), graph('h', 'computed')],
      work: [producer('g', 'computed'), producer('h', 'computed')],
      decisions: [
        absent('missing', 'no-physical-baseline'),
        notAdopted('initial-rejection', 'command', 'analysis-snapshot', {
          decision: 'missing',
        }),
        adopted('context-use', 'h-producer', 'native-context', {
          origin: 'invocation-memory',
        }),
      ],
    });
    expect(
      summarizeProfile({ ...input, decisions: [...input.decisions, refreshed] })
        .graphModes,
    ).toMatchObject([
      { mode: 'cold', basis: ['missing', 'g-producer'] },
      { mode: 'cold', basis: ['missing', 'h-producer'] },
    ]);
    expect(
      modeOf(input, {
        decisions: [...input.decisions, { ...refreshed, origin: 'prior-disk' }],
      }),
    ).toBe('unavailable');
  });

  it('only exposes an outer complete graph once its requested gate succeeds', () => {
    const summary = summarize({
      graphs: [
        graph('g', 'computed', { prepared: [{ gate: 'core', atUs: 30 }] }),
        {
          id: 'read',
          purpose: 'complete',
          request: 'request',
          requestGate: 'preflight',
        },
      ],
      work: [
        producer('g', 'computed', 'request'),
        failed(
          'request',
          ['graph', 'read'],
          'graph.request',
          [0, 31],
          'input-drift',
        ),
      ],
    });
    expect(summary.firstCompleteGraphPrepared).toBeNull();
    expect(summary.graphRows[0]?.prepared).toEqual({ gate: 'core', atUs: 30 });
  });

  it('retains failed program passes and measured zero for a skipped operation', () => {
    const scope = ['project', 'p'] as const;
    const result = summarize({
      projects: [{ id: 'p', path: 'a.json' }],
      work: [
        work('a', scope, 'native-program-create', 'performed', [1, 3], {
          pass: 1,
        }),
        failed('b', scope, 'native-program-create', [4, 5], 'compile', {
          pass: 2,
        }),
        {
          id: 's',
          scope,
          op: 'vue-program-create',
          end: 'not-run',
          reason: 'excluded',
        },
      ],
    });
    expect(result.projectRows[0]?.programs).toEqual([
      {
        op: 'native-program-create',
        attempts: 2,
        created: 1,
        failed: 1,
        pending: 0,
        passes: [1, 2],
      },
      {
        op: 'vue-program-create',
        attempts: 0,
        created: 0,
        failed: 0,
        pending: 0,
        passes: [],
      },
    ]);
  });

  it('keeps a terminal context failure at project level and separates a successful retry', () => {
    const input = createInput({
      projects: [{ id: 'p', path: 'tsconfig.json' }],
      contexts: ['a', 'b'].map((id) => contextRecord(id)),
      work: [
        failed('old', ['context', 'a'], 'semantic', [1, 4], 'drift'),
        work('ok', ['context', 'b'], 'semantic', 'computed', [4, 7]),
      ],
    });
    for (const [summary, expectedState] of [
      [summarizeProfile(input), 'failed'],
      [
        summarizeProfile({
          ...input,
          links: [{ kind: 'retry-of', from: 'ok', to: 'old' }],
        }),
        'rebuilt',
      ],
    ] as const) {
      expect(summary.projectRows[0]).toMatchObject({
        state: expectedState,
        failedAttempts: 1,
        workUnionUs: 6,
      });
      expect(summary.contextRows.map((row) => row.state)).toEqual([
        'failed',
        'rebuilt',
      ]);
    }
  });

  it('distinguishes an observed failed wait from a graph join without a resume', () => {
    const input = createInput({
      projects: [{ id: 'p', path: 'tsconfig.json' }],
      contexts: [contextRecord('c')],
      work: [
        failed('producer', ['graph', 'g'], 'prepare', [3, 9], 'invalid'),
        failed(
          'wait',
          ['context', 'c'],
          'graph.wait.preparation',
          [4, 10],
          'shared-producer-failed',
        ),
        work(
          'forward',
          ['graph', 'request'],
          'graph.request',
          'performed',
          [4, 6],
          {
            parent: 'wait',
          },
        ),
      ],
      links: [{ kind: 'waits-for', from: 'wait', to: 'producer' }],
    });
    expect(summarizeProfile(input).projectRows[0]).toMatchObject({
      workUnionUs: 0,
      sharedWaitUs: 6,
    });
    const incomplete = summarizeProfile({
      ...input,
      links: [
        ...input.links!,
        { kind: 'waits-for', from: 'forward', to: 'producer' },
      ],
    });
    for (const row of [incomplete.contextRows[0], incomplete.projectRows[0]]) {
      expect(row).toMatchObject({ workUnionUs: 0, sharedWaitUs: null });
    }
  });
});
