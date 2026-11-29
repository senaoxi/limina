import { createHash } from 'node:crypto';
import { describe } from '../cli-benchmark';

export const arms = ['old-off', 'new-off', 'new-on'] as const;
export type Arm = (typeof arms)[number];
export type Pair<T> = Record<Arm, T>;

// A reproducible byte stream for Fisher-Yates and sampling matched triplets.
export function randomIndex(seed: number) {
  let block: Buffer = Buffer.alloc(0);
  let counter = 0;
  let offset = 0;
  return (size: number) => {
    const range = 2 ** 32;
    const limit = range - (range % size);
    for (;;) {
      if (offset === block.length) {
        block = createHash('sha256').update(`${seed}:${counter++}`).digest();
        offset = 0;
      }
      const word = block.readUInt32BE(offset);
      offset += 4;
      if (word < limit) return word % size;
    }
  };
}

export function shuffled<T>(
  items: readonly T[],
  index: (size: number) => number,
): T[] {
  const copy = [...items];
  for (let tail = copy.length - 1; tail > 0; tail--) {
    const pick = index(tail + 1);
    const previous = copy[tail];
    copy[tail] = copy[pick];
    copy[pick] = previous;
  }
  return copy;
}

interface Sample {
  elapsedMs: number;
  process: { cpuMs: number | null; maxRssBytes: number | null };
  profileBytes: number;
}

export function compare(
  pairs: Pair<Pick<Sample, 'elapsedMs'>>[],
  numerator: Arm,
  denominator: Arm,
  budget: number,
) {
  const change = (after: number, before: number) => 100 * (after / before - 1);
  const ratio = (rows: typeof pairs) =>
    change(
      describe(rows.map((p) => p[numerator].elapsedMs)).median,
      describe(rows.map((p) => p[denominator].elapsedMs)).median,
    );
  let lo: number | null = null;
  let hi: number | null = null;
  let verdict = 'inconclusive';
  if (pairs.length >= 10) {
    const index = randomIndex(2917);
    const distribution = Array.from({ length: 10_000 }, () =>
      ratio(pairs.map(() => pairs[index(pairs.length)])),
    ).sort((a, b) => a - b);
    lo = distribution[249];
    hi = distribution[9749];
    if (hi <= budget) verdict = 'within-budget';
    else if (lo > budget) verdict = 'over-budget';
  }
  return {
    ratioOfMediansPercent: ratio(pairs),
    pairedChangePercent: describe(
      pairs.map((p) =>
        change(p[numerator].elapsedMs, p[denominator].elapsedMs),
      ),
    ),
    ratioOfMediansPairedBootstrap95: [lo, hi],
    budgetPercent: budget,
    verdict,
  };
}

export function summarize(pairs: Pair<Sample>[]) {
  return {
    count: pairs.length,
    externalMs: Object.fromEntries(
      arms.map((arm) => [arm, describe(pairs.map((p) => p[arm].elapsedMs))]),
    ),
    processResources: Object.fromEntries(
      arms.map((arm) => [
        arm,
        Object.fromEntries(
          (['cpuMs', 'maxRssBytes'] as const).flatMap((metric) => {
            const values = pairs.flatMap((p) => p[arm].process[metric] ?? []);
            return values.length > 0 ? [[metric, describe(values)]] : [];
          }),
        ),
      ]),
    ),
    oldOffToNewOff: compare(pairs, 'new-off', 'old-off', 1),
    newOffToNewOn: compare(pairs, 'new-on', 'new-off', 5),
    profileBytes: describe(pairs.map((p) => p['new-on'].profileBytes)),
  };
}
