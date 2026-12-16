import { loadConfig } from '#config/runner';
import { stat, utimes } from 'node:fs/promises';
import { expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import {
  type ProofVerdictCacheData,
  readVerdictCache,
} from '../governance/verdict-cache';
import { LiminaPreflightManager } from '../preflight';
import type { ProofFinding } from '../proof/findings';
import { proofCacheScope, qualifyProof } from '../proof/plan';
import { createProofRunState } from '../proof/run-state';
import {
  isRunProofCheckImpl,
  type RunProofCheckOptions,
} from '../proof/runner';
import {
  stringifyConfig,
  withTemporaryDirectory,
  writeFiles,
} from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

const project = {
  compilerOptions: { module: 'NodeNext', target: 'ES2022', types: [] },
  include: ['src/**/*.ts'],
};

async function createProject(root: string): Promise<void> {
  await writeFiles(root, {
    'package.json': stringifyConfig({ name: 'proof-plan', private: true }),
    'limina.config.mjs': 'export default {};\n',
    'tsconfig.json': stringifyConfig(project),
    'src/main.ts': 'export const main = 1;\n',
  });
}

async function runProof(
  root: string,
  generatedGraphProvider?: RunProofCheckOptions['generatedGraphProvider'],
) {
  const config = await loadConfig({ command: 'check', cwd: root });
  const profile = new AnalysisObserver('proof check', performance.now());
  const findings: ProofFinding[] = [];
  let stats: LiminaCheckRunTaskStats | undefined;
  const isPassed = await runWithProfile(profile, () =>
    isRunProofCheckImpl(config, {
      deferSnapshot: true,
      findingSink: findings,
      generatedGraphProvider,
      logSuccess: false,
      onStats: (current) => {
        stats = current;
      },
      report: { defer: true },
    }),
  );
  const hit = profile
    .snapshot()
    .metrics.find((metric) => metric.key === 'governance.proof.hit')?.value;
  return { findings, hit, passed: isPassed, stats };
}

function withoutTiming(stats: LiminaCheckRunTaskStats | undefined) {
  return {
    ...stats,
    items: stats?.items?.map(({ durationMs: _durationMs, ...item }) => item),
  };
}

it('restores clean proof phase counts and rechecks uncovered files', async () => {
  await withTemporaryDirectory('limina-proof-plan-', async (root) => {
    await createProject(root);
    const cold = await runProof(root);
    expect(cold).toMatchObject({ hit: 0, passed: true });
    expect(cold.stats?.items).toHaveLength(6);
    const warm = await runProof(root);
    expect(warm).toMatchObject({ hit: 1, passed: true });
    expect(withoutTiming(warm.stats)).toEqual(withoutTiming(cold.stats));
    await writeFiles(root, { 'outside.ts': 'export const outside = 2;\n' });
    const changed = await runProof(root);
    expect(changed).toMatchObject({ hit: 0, passed: false });
    expect(changed.findings).toContainEqual(
      expect.objectContaining({
        filePath: expect.stringContaining('outside.ts'),
      }),
    );
  });
});

it('keeps a current non-blocking proof warning on repeated checks', async () => {
  await withTemporaryDirectory('limina-proof-warning-', async (root) => {
    await createProject(root);
    await writeFiles(root, {
      'tsconfig.json': stringifyConfig({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'tsconfig.lib.json': stringifyConfig(project),
    });
    const cold = await runProof(root);
    expect(cold.passed).toBe(true);
    expect(cold.findings).toContainEqual(
      expect.objectContaining({ severity: 'warning' }),
    );
    const warm = await runProof(root);
    expect(warm).toMatchObject({
      hit: 0,
      passed: true,
      findings: cold.findings,
    });
  });
});

it('invalidates coverage evidence if an inherited config changes after qualification', async () => {
  await withTemporaryDirectory('limina-proof-extends-', async (root) => {
    await createProject(root);
    const file = createFixturePathResolver(root);
    const base = stringifyConfig({ compilerOptions: { strict: true } });
    await writeFiles(root, {
      'tsconfig.json': stringifyConfig({
        ...project,
        extends: './base.json',
      }),
      'base.json': base,
    });
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 0 });
    const config = await loadConfig({ command: 'check', cwd: root });
    const preflight = new LiminaPreflightManager({
      config,
      analysisCache: 'read-only',
    });
    try {
      const inputs = new EpochInputs();
      const scope = proofCacheScope(preflight);
      const previous = readVerdictCache<ProofVerdictCacheData>(scope, 'proof');
      const state = await createProofRunState(config, { preflight });
      const plan = await inputs.collect(() =>
        qualifyProof(state, scope, previous),
      );
      expect(plan.mode).toBe('reuse');
      const inherited = file('base.json');
      const before = await stat(inherited);
      await writeFiles(root, { 'base.json': base.replace('strict', 'noEmit') });
      await utimes(inherited, before.atime, before.mtime);
      await expect(inputs.assertStable()).rejects.toBeInstanceOf(
        AnalysisInputDriftError,
      );
    } finally {
      preflight.dispose();
    }
    expect(await runProof(root)).toMatchObject({ hit: 0 });
  });
});

it('keeps a caller-provided graph out of proof verdict reuse', async () => {
  await withTemporaryDirectory('limina-proof-custom-', async (root) => {
    await createProject(root);
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 0 });
    const config = await loadConfig({ command: 'check', cwd: root });
    const owner = new LiminaPreflightManager({ config });
    try {
      const custom = await runProof(root, () => owner.ensureGeneratedGraph());
      expect(custom.passed).toBe(true);
      expect(custom.hit).toBeUndefined();
    } finally {
      owner.dispose();
    }
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 1 });
  });
});

it('invalidates proof verdict reuse when regions.source.exclude begins excluding a covered on-demand file', async () => {
  await withTemporaryDirectory('limina-proof-on-demand-', async (root) => {
    await writeFiles(root, {
      'package.json': stringifyConfig({
        name: 'proof-on-demand',
        private: true,
      }),
      'limina.config.mjs': 'export default {};\n',
      'limina.excluded.config.mjs':
        "export default { regions: { source: { exclude: ['...', 'tools/config.mjs'] } } };\n",
      'tsconfig.json': stringifyConfig({
        compilerOptions: {
          allowJs: true,
          module: 'NodeNext',
          target: 'ES2022',
          types: [],
        },
        include: ['src/**/*.ts', 'tools/config.mjs'],
      }),
      'src/main.ts': 'export const main = 1;\n',
      'tools/config.mjs': 'export default {};\n',
    });
    expect(await runProof(root)).toMatchObject({ hit: 0, passed: true });
    expect(await runProof(root)).toMatchObject({ hit: 1, passed: true });
    const excludedConfig = await loadConfig({
      command: 'check',
      configPath: createFixturePathResolver(root)('limina.excluded.config.mjs'),
      cwd: root,
    });
    const profile = new AnalysisObserver('proof check', performance.now());
    const findings: ProofFinding[] = [];
    const isPassed = await runWithProfile(profile, () =>
      isRunProofCheckImpl(excludedConfig, {
        deferSnapshot: true,
        findingSink: findings,
        logSuccess: false,
        report: { defer: true },
      }),
    );
    const hit = profile
      .snapshot()
      .metrics.find((metric) => metric.key === 'governance.proof.hit')?.value;
    expect({ hit, passed: isPassed }).toEqual({ hit: 0, passed: false });
    expect(findings).toContainEqual(
      expect.objectContaining({
        code: 'LIMINA_PROOF_SOURCE_BOUNDARY_MISMATCH',
      }),
    );
  });
});
