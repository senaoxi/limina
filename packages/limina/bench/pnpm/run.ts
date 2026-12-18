import { resolveBaselinePath } from '@limina/ecosystem-ci/pnpm';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { memoryStats, runFixtureBenchmark } from '../fixture-runner';
function removeStaleTypecheckConfig(fixtureRoot: string): void {
  const stray = path.join(fixtureRoot, '__typecheck__/tsconfig.json');
  if (existsSync(stray)) {
    rmSync(stray, { force: true });
  }
}

await runFixtureBenchmark(process.env, {
  project: 'pnpm',
  config: 'limina.config.mts',
  usage: 'pnpm -- [--suite graph|check|build|all]',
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
