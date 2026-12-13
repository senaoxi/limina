import { compareCodeUnits } from '#utils/collections';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHARD_WEIGHTS,
  estimateSpecWeight,
  normalizeSpecKey,
  partitionShardedSpecs,
  sortWeightedSpecs,
} from '../../vitest.config';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const testsRoot = path.join(packageRoot, 'src', '__tests__');

function listUnitSpecs(): string[] {
  return readdirSync(testsRoot, { recursive: true })
    .filter(
      (entry): entry is string =>
        typeof entry === 'string' && entry.endsWith('.spec.ts'),
    )
    .map((entry) => path.join(testsRoot, entry))
    .sort(compareCodeUnits);
}

describe('WeightedShardSequencer partitioning', () => {
  it.each([1, 2, 3, 4])(
    'partitions every unit spec into pairwise-disjoint complete shards (count=%i)',
    (shardCount) => {
      const specs = listUnitSpecs();
      const reversed = specs.toReversed();

      const shards = Array.from({ length: shardCount }, (_, index) =>
        partitionShardedSpecs({
          getKey: (spec) => normalizeSpecKey(packageRoot, spec),
          getWeight: (spec, key) => estimateSpecWeight(key, spec),
          shardCount,
          shardIndex: index + 1,
          specs,
        }),
      );
      const reversedShards = Array.from({ length: shardCount }, (_, index) =>
        partitionShardedSpecs({
          getKey: (spec) => normalizeSpecKey(packageRoot, spec),
          getWeight: (spec, key) => estimateSpecWeight(key, spec),
          shardCount,
          shardIndex: index + 1,
          specs: reversed,
        }),
      );

      // Partitioning must be input-order independent and deterministic.
      expect(reversedShards).toEqual(shards);

      const seen = new Set<string>();
      for (const shard of shards) {
        for (const spec of shard) {
          expect(seen.has(spec)).toBe(false);
          seen.add(spec);
        }
      }
      expect(seen.size).toBe(specs.length);
    },
  );

  it('balances 4-shard cumulative weights across all unit specs', () => {
    const specs = listUnitSpecs();
    const shardWeights = Array.from({ length: 4 }, (_, index) => {
      const bucket = partitionShardedSpecs({
        getKey: (spec) => normalizeSpecKey(packageRoot, spec),
        getWeight: (spec, key) => estimateSpecWeight(key, spec),
        shardCount: 4,
        shardIndex: index + 1,
        specs,
      });
      return bucket.reduce((sum, spec) => {
        const key = normalizeSpecKey(packageRoot, spec);
        return sum + estimateSpecWeight(key, spec);
      }, 0);
    });

    const maxWeight = Math.max(...shardWeights);
    const minWeight = Math.min(...shardWeights);
    expect(minWeight).toBeGreaterThan(0);
    expect(maxWeight / minWeight).toBeLessThan(1.15);
  });

  it('keeps every configured weight entry pointing to a real unit spec', () => {
    const specKeys = new Set(
      listUnitSpecs().map((spec) => normalizeSpecKey(packageRoot, spec)),
    );
    for (const key of Object.keys(DEFAULT_SHARD_WEIGHTS)) {
      expect(specKeys.has(key), `missing weighted spec: ${key}`).toBe(true);
    }
  });

  it('orders heavier files before lighter files deterministically', () => {
    const ordered = sortWeightedSpecs(
      [
        'src/__tests__/a.spec.ts',
        'src/__tests__/generated-graph-frameworks.spec.ts',
        'src/__tests__/b.spec.ts',
        'src/__tests__/vue-analysis-cache.spec.ts',
      ],
      {
        getKey: (spec) => spec,
        getWeight: (_spec, key) => DEFAULT_SHARD_WEIGHTS[key] ?? 1,
      },
    );
    expect(ordered).toEqual([
      'src/__tests__/generated-graph-frameworks.spec.ts',
      'src/__tests__/vue-analysis-cache.spec.ts',
      'src/__tests__/a.spec.ts',
      'src/__tests__/b.spec.ts',
    ]);
  });
});
