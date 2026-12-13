import assert from 'node:assert/strict';
import { describe } from './cli-benchmark';

type Arm = 'base' | 'head';

export interface WalltimeRun {
  readonly environment: {
    readonly codeHash: string;
    readonly instrument: string;
    readonly node: string;
    readonly fixtureCommit?: string;
    readonly tools?: Record<string, string>;
  };
  readonly cases: readonly {
    readonly caseId: string;
    readonly name: string;
    readonly elapsedMs: number;
  }[];
}

export function measurePairs(
  count: number,
  measure: (round: number, arm: Arm) => WalltimeRun,
) {
  // Keep the final HEAD build for the independent pnpm output compliance check.
  assert.ok(count === 1 || count === 3, 'expected one or three pairs');
  const rounds = [];
  let reference: WalltimeRun | undefined;
  const hashes = new Map<Arm, string>();
  const cases = new Map<
    string,
    {
      name: string;
      samples: { baseMs: number; headMs: number; ratio: number }[];
    }
  >();
  function sample(round: number, arm: Arm) {
    const run = measure(round, arm);
    const { environment } = run;
    assert.equal(environment.instrument, 'local-walltime');
    assert.ok(environment.codeHash, 'missing CLI identity');
    assert.equal(
      environment.codeHash,
      hashes.get(arm) ?? environment.codeHash,
      'CLI changed between rounds',
    );
    hashes.set(arm, environment.codeHash);
    reference ??= run;
    assert.equal(
      environment.node,
      reference.environment.node,
      'Node changed between samples',
    );
    assert.equal(
      environment.fixtureCommit,
      reference.environment.fixtureCommit,
      'fixture revision changed',
    );
    assert.deepEqual(
      environment.tools,
      reference.environment.tools,
      'fixture tools changed',
    );
    assert.ok(run.cases.length > 0, 'no walltime samples');
    assert.deepEqual(
      run.cases.map(({ caseId, name }) => [caseId, name]),
      reference.cases.map(({ caseId, name }) => [caseId, name]),
      'walltime cases or execution order changed',
    );
    const timings = new Map<string, number>();
    for (const { caseId, name, elapsedMs } of run.cases) {
      assert.ok(!timings.has(caseId), 'duplicate walltime case');
      assert.ok(
        Number.isFinite(elapsedMs) && elapsedMs > 0,
        `invalid elapsed time for ${name}`,
      );
      timings.set(caseId, elapsedMs);
      if (!cases.has(caseId)) cases.set(caseId, { name, samples: [] });
    }
    return timings;
  }
  for (let round = 1; round <= count; round++) {
    const order: Arm[] = round % 2 ? ['base', 'head'] : ['head', 'base'];
    rounds.push(order);
    const times = new Map(order.map((arm) => [arm, sample(round, arm)]));
    for (const [id, entry] of cases) {
      const baseMs = times.get('base')!.get(id)!;
      const headMs = times.get('head')!.get(id)!;
      entry.samples.push({ baseMs, headMs, ratio: headMs / baseMs });
    }
  }
  return {
    rounds,
    codeHashes: Object.fromEntries(hashes),
    sameBuild: hashes.get('base') === hashes.get('head'),
    cases: [...cases].map(([caseId, { name, samples }]) => ({
      caseId,
      name,
      samples,
      baseMedianMs: describe(samples.map((s) => s.baseMs)).median,
      headMedianMs: describe(samples.map((s) => s.headMs)).median,
      medianRatio: describe(samples.map((s) => s.ratio)).median,
      mixedDirection:
        samples.some((s) => s.ratio < 1) && samples.some((s) => s.ratio > 1),
    })),
  };
}
