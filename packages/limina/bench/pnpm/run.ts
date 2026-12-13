import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeJson } from '../cli-benchmark';
import {
  casesFor,
  graphCases,
  leafEdit,
  memoryStats,
  runFixtureBenchmark,
} from '../fixture-runner';
import {
  assertCompliantBuildOutputs,
  cleanBuildOutputs,
  PNPM_BENCHMARK_REF,
  PNPM_BENCHMARK_REPO,
  PNPM_BUILD_TARGET,
  resolveBaselinePath,
  verifyBuildOutputs,
} from './baseline';

function removeStaleTypecheckConfig(fixtureRoot: string): void {
  const stray = path.join(fixtureRoot, '__typecheck__/tsconfig.json');
  if (existsSync(stray)) {
    rmSync(stray, { force: true });
  }
}

function observeBuildCompliance(
  fixtureRoot: string,
  folder: string,
): Record<string, unknown> {
  const report = verifyBuildOutputs({ fixtureRoot, scope: 'pnpm' });
  writeJson(path.join(folder, 'verify-build-outputs.json'), report);
  assertCompliantBuildOutputs(report);
  return { ...report.counts };
}

const check = [
  ...graphCases,
  ...casesFor({ kind: 'check', edits: [leafEdit('pnpm/src/formatError.ts')] }),
];
const build = casesFor({
  kind: 'build',
  target: PNPM_BUILD_TARGET,
  clean: (fixtureRoot) =>
    cleanBuildOutputs({ cleanBuildInfo: true, fixtureRoot, scope: 'pnpm' }),
  verify: observeBuildCompliance,
});

await runFixtureBenchmark(process.env, {
  checkout: 'pnpm',
  config: 'limina.config.mts',
  fixtureRef: `${PNPM_BENCHMARK_REPO}@${PNPM_BENCHMARK_REF}`,
  usage: 'pnpm -- [--suite graph|check|build|all]',
  suites: { all: [...check, ...build], build, check, graph: graphCases },
  validate(fixtureRoot) {
    const baseline = resolveBaselinePath(fixtureRoot);
    assert.ok(
      existsSync(baseline),
      `Missing pnpm-origin output baseline at ${baseline}`,
    );
  },
  prepare: removeStaleTypecheckConfig,
  metadata: (version) => ({
    ...memoryStats(),
    tsgoVersion: version('node_modules/@typescript/native-preview'),
  }),
});
