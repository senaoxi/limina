import { statSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Median share of Node 22 JUnit suite time across Linux, Windows and Intel
// macOS at dc81a72b, scaled to 1,500 seconds. Keep weights of 8 or more.
// Smaller and new files use the same size estimate on every runner.
export const DEFAULT_SHARD_WEIGHTS: Readonly<Record<string, number>> = {
  'src/__tests__/analysis-cache-lifecycle.spec.ts': 19,
  'src/__tests__/architecture-boundaries.spec.ts': 9,
  'src/__tests__/astro-semantic-toolchain.spec.ts': 25,
  'src/__tests__/cli.spec.ts': 56,
  'src/__tests__/config-module-cache.spec.ts': 56,
  'src/__tests__/daemon-governance-workflow.spec.ts': 47,
  'src/__tests__/daemon-prewarm.spec.ts': 51,
  'src/__tests__/execution-admission.spec.ts': 23,
  'src/__tests__/external-library-checker-qualification.spec.ts': 34,
  'src/__tests__/framework-analysis-cache.spec.ts': 10,
  'src/__tests__/full-analysis-cache-declarations.spec.ts': 61,
  'src/__tests__/full-analysis-cache-graph.spec.ts': 32,
  'src/__tests__/full-analysis-cache-publication.spec.ts': 69,
  'src/__tests__/full-analysis-cache.spec.ts': 21,
  'src/__tests__/generated-graph-declarations.spec.ts': 86,
  'src/__tests__/generated-graph-frameworks.spec.ts': 80,
  'src/__tests__/generated-graph-scenarios.spec.ts': 20,
  'src/__tests__/generated-graph.spec.ts': 29,
  'src/__tests__/graph.spec.ts': 14,
  'src/__tests__/implementation-reference-mapping.spec.ts': 22,
  'src/__tests__/knip-cache-dependencies.spec.ts': 10,
  'src/__tests__/knip-root-config.spec.ts': 10,
  'src/__tests__/library-projection.spec.ts': 34,
  'src/__tests__/native-provider-evidence.spec.ts': 10,
  'src/__tests__/native-reference-repair.spec.ts': 9,
  'src/__tests__/package.spec.ts': 9,
  'src/__tests__/pipeline.spec.ts': 8,
  'src/__tests__/producer-handoff-reuse.spec.ts': 75,
  'src/__tests__/resident-project-scheduling.spec.ts': 73,
  'src/__tests__/source.spec.ts': 52,
  'src/__tests__/typecheck.spec.ts': 45,
  'src/__tests__/vue-analysis-cache-invalidation.spec.ts': 89,
  'src/__tests__/vue-analysis-cache.spec.ts': 108,
  'src/__tests__/workspace-export-resolution.spec.ts': 13,
};

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

export function normalizeSpecKey(root: string, moduleId: string): string {
  return path.relative(root, moduleId).replaceAll('\\', '/');
}

export function estimateSpecWeight(
  key: string,
  moduleId: string,
  weights: Readonly<Record<string, number>> = DEFAULT_SHARD_WEIGHTS,
): number {
  const configured = weights[key];
  if (configured !== undefined) return configured;
  try {
    return Math.max(1, Math.round(statSync(moduleId).size / 4096));
  } catch {
    return 1;
  }
}

export function sortWeightedSpecs<T>(
  specs: readonly T[],
  options: {
    readonly getKey: (spec: T) => string;
    readonly getWeight: (spec: T, key: string) => number;
  },
): T[] {
  return specs
    .map((spec) => {
      const key = options.getKey(spec);
      return { key, spec, weight: options.getWeight(spec, key) };
    })
    .sort((left, right) =>
      right.weight === left.weight
        ? compareCodeUnits(left.key, right.key)
        : right.weight - left.weight,
    )
    .map((entry) => entry.spec);
}

export function partitionShardedSpecs<T>(options: {
  readonly getKey: (spec: T) => string;
  readonly getWeight: (spec: T, key: string) => number;
  readonly shardCount: number;
  readonly shardIndex: number;
  readonly lastShardWeight?: number;
  readonly specs: readonly T[];
}): T[] {
  const { shardCount, shardIndex, specs } = options;
  if (shardCount <= 1) return sortWeightedSpecs(specs, options);

  const buckets: T[][] = Array.from({ length: shardCount }, () => []);
  const totals: number[] = Array.from({ length: shardCount }, () => 0);
  totals[shardCount - 1] = options.lastShardWeight ?? 0;

  const ordered = specs
    .map((spec) => {
      const key = options.getKey(spec);
      return { key, spec, weight: options.getWeight(spec, key) };
    })
    .sort((left, right) =>
      right.weight === left.weight
        ? compareCodeUnits(left.key, right.key)
        : right.weight - left.weight,
    );

  for (const entry of ordered) {
    let target = 0;
    for (let index = 1; index < shardCount; index++) {
      if (totals[index]! < totals[target]!) {
        target = index;
      }
    }
    buckets[target]!.push(entry.spec);
    totals[target] = totals[target]! + entry.weight;
  }

  return buckets[shardIndex - 1] ?? [];
}

class WeightedShardSequencer extends BaseSequencer {
  override async shard(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const { config } = this.ctx;
    const shard = config.shard;
    if (shard === undefined) return files;
    return partitionShardedSpecs({
      getKey: (spec) => normalizeSpecKey(config.root, spec.moduleId),
      getWeight: (spec, key) => estimateSpecWeight(key, spec.moduleId),
      shardCount: shard.count,
      shardIndex: shard.index,
      // All three runners must reserve the same capacity for migration on 3/3.
      // Its observed three minutes correspond to about 145 suite weight units.
      lastShardWeight:
        shard.count === 3 &&
        process.env.CI_JOB === 'limina-unit' &&
        process.env.CI_TUPLE?.startsWith('darwin-')
          ? 145
          : 0,
      specs: files,
    });
  }

  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    const { config } = this.ctx;
    return sortWeightedSpecs(files, {
      getKey: (spec) => normalizeSpecKey(config.root, spec.moduleId),
      getWeight: (spec, key) => estimateSpecWeight(key, spec.moduleId),
    });
  }
}

const config: ViteUserConfig = defineConfig({
  test: {
    environment: 'node',
    testTimeout: 0,
    hookTimeout: 0,
    globals: true,
    include: ['src/**/__tests__/**/*.spec.ts'],
    globalSetup: [
      'src/__tests__/helpers/unit-compile-cache.ts',
      'src/__tests__/helpers/unit-fork-diagnostics.ts',
    ],
    setupFiles: ['src/__tests__/helpers/checker-host-cleanup.ts'],
    sequence: {
      sequencer: WeightedShardSequencer,
    },
    // Suites also launch CLI/compiler processes; bound their combined fan-out.
    maxWorkers: 2,
    clearMocks: true,
    restoreMocks: true,
    watch: false,
  },
});

export default config;
