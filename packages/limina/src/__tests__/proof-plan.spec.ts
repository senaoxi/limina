import { loadConfig } from '#config/runner';
import { stat, utimes } from 'node:fs/promises';
import { expect, it } from 'vitest';
import {
  AnalysisObserver,
  runWithProfile,
} from '../application/analysis/observability';
import { CHECK_ITEM_CACHE_HIT } from '../check-reporting/snapshot/types';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { collectProofInputs } from '../governance/proof-inputs';
import { LiminaPreflightManager } from '../preflight';
import type { ProofFinding } from '../proof/findings';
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
  explicitProof?: NonNullable<Awaited<ReturnType<typeof loadConfig>>['proof']>,
) {
  const config = await loadConfig({ command: 'check', cwd: root });
  const profile = new AnalysisObserver('proof check', performance.now());
  const findings: ProofFinding[] = [];
  let stats: LiminaCheckRunTaskStats | undefined;
  const isPassed = await runWithProfile(profile, () =>
    isRunProofCheckImpl(
      explicitProof ? { ...config, proof: explicitProof } : config,
      {
        deferSnapshot: true,
        findingSink: findings,
        generatedGraphProvider,
        logSuccess: false,
        onStats: (current) => {
          stats = current;
        },
        report: { defer: true },
      },
    ),
  );
  const hit = profile
    .snapshot()
    .metrics.find(
      (metric) => metric.key === 'governance.proof.coverage.reused',
    )?.value;
  const metrics = new Map(
    profile.snapshot().metrics.map((row) => [row.key, row.value]),
  );
  return { findings, hit, passed: isPassed, stats, metrics };
}

function withoutTiming(stats: LiminaCheckRunTaskStats | undefined) {
  return {
    ...stats,
    items: stats?.items?.map(({ durationMs: _durationMs, ...item }) => {
      if (item.itemKind !== 'check') return item;
      const { [CHECK_ITEM_CACHE_HIT]: _isCacheHit, ...counts } = item;
      return counts;
    }),
  };
}

function cachedItems(stats: LiminaCheckRunTaskStats | undefined) {
  return stats?.items
    ?.filter((item) => item.itemKind === 'check' && item[CHECK_ITEM_CACHE_HIT])
    .map((item) => item.name);
}

it('restores clean proof phase counts and rechecks uncovered files', async () => {
  await withTemporaryDirectory('limina-proof-plan-', async (root) => {
    await createProject(root);
    const cold = await runProof(root);
    expect(cold).toMatchObject({ hit: 0, passed: true });
    expect(cold.stats?.items).toHaveLength(3);
    expect(cachedItems(cold.stats)).toEqual([]);
    expect(cold.metrics.get('governance.proof.membership.compared')).toBe(1);
    expect(cold.metrics.get('governance.proof.inventory.reused')).toBe(1);
    const warm = await runProof(root);
    expect(warm).toMatchObject({ hit: 1, passed: true });
    expect(cachedItems(warm.stats)).toEqual(['source coverage']);
    expect(warm.metrics.get('governance.proof.membership.compared')).toBe(0);
    expect(warm.metrics.get('governance.proof.membership.configs')).toBe(0);
    expect(withoutTiming(warm.stats)).toEqual(withoutTiming(cold.stats));
    await writeFiles(root, { 'outside.ts': 'export const outside = 2;\n' });
    const changed = await runProof(root);
    expect(changed).toMatchObject({ hit: 0, passed: false });
    expect(cachedItems(changed.stats)).toEqual([]);
    expect(changed.findings).toContainEqual(
      expect.objectContaining({
        filePath: expect.stringContaining('outside.ts'),
      }),
    );
  });
});

it('rechecks output coverage when a solution drops and restores the only producer entry', async () => {
  await withTemporaryDirectory('limina-proof-outputs-', async (root) => {
    const file = createFixturePathResolver(root);
    const solution = (hasProducer: boolean) =>
      stringifyConfig({
        files: [],
        references: [
          { path: './tsconfig.app.json' },
          ...(hasProducer ? [{ path: './producer' }] : []),
        ],
      });
    await createProject(root);
    await writeFiles(root, {
      'limina.config.mjs':
        "export default { regions: { checkers: { auto: { exclude: ['producer/tsconfig.json'] } } } };\n",
      'tsconfig.json': solution(true),
      'tsconfig.app.json': stringifyConfig(project),
      'producer/tsconfig.json': stringifyConfig({
        ...project,
        liminaOptions: { outputs: { outDir: '../product' } },
      }),
      'producer/src/index.ts': 'export const value = 1;\n',
      'product/free.ts': 'export const free = 1;\n',
    });
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 0 });
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 1 });

    await writeFiles(root, { 'tsconfig.json': solution(false) });
    const dropped = await runProof(root);
    expect(dropped).toMatchObject({ passed: false, hit: 0 });
    expect(dropped.findings.map((finding) => finding.filePath)).toEqual([
      file('producer/src/index.ts'),
      file('product/free.ts'),
    ]);

    await writeFiles(root, { 'tsconfig.json': solution(true) });
    expect(await runProof(root)).toMatchObject({ passed: true, findings: [] });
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
      const input = await inputs.collect(() =>
        collectProofInputs(config, preflight),
      );
      expect(input.coverage).toEqual({ files: 1, gaps: [] });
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
    expect(await runProof(root)).toMatchObject({ hit: 1 });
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
      expect(custom.hit).toBe(0);
    } finally {
      owner.dispose();
    }
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 1 });
  });
});

it('qualifies ancestry from extended direct inputs independently of missing TypeScript members', async () => {
  await withTemporaryDirectory('limina-ancestor-plan-', async (root) => {
    const scope = (include: string[]) =>
      stringifyConfig({
        compilerOptions: { ...project.compilerOptions, allowJs: true },
        include,
      });
    const config = (glob: string, reason: string) =>
      `export default ${stringifyConfig({
        proof: {
          requireAncestorEntry: true,
          allowlist: [{ glob, reason }],
        },
      })}`;
    await writeFiles(root, {
      'package.json': stringifyConfig({ name: 'app', private: true }),
      'limina.config.mjs': config('missing/*.ts', 'test'),
      'app/tsconfig.json': stringifyConfig({
        files: [],
        references: [{ path: './tsconfig.web.json' }],
      }),
      'app/tsconfig.web.json': scope(['src/*.ts']),
      'app/src/a.ts': 'export const a = 1;',
      'shared/tool.js': 'export const tool = 1;',
    });
    const baseline = await runProof(root);
    expect(baseline.passed).toBe(true);
    expect(
      baseline.metrics.get('governance.proof.ancestor-entry.checked'),
    ).toBe(1);
    await writeFiles(root, { 'missing/new.ts': 'export {};' });
    const allowed = await runProof(root);
    expect(allowed.passed).toBe(true);
    expect(allowed.metrics.get('governance.proof.ancestor-entry.checked')).toBe(
      0,
    );
    expect(allowed.metrics.get('governance.proof.allowlist.checked')).toBe(1);
    await writeFiles(root, {
      'limina.config.mjs': config('missing/*.ts', 'changed explanation'),
    });
    const renamed = await runProof(root, undefined, {
      requireAncestorEntry: true,
      allowlist: [{ glob: 'missing/*.ts', reason: 'changed explanation' }],
    });
    expect(renamed.metrics.get('governance.proof.allowlist.checked')).toBe(0);
    await writeFiles(root, {
      'app/tsconfig.web.json': scope(['src/*.ts', '../shared/tool.js']),
    });
    const failed = await runProof(root);
    expect(failed.hit).toBe(1);
    expect(failed.metrics.get('governance.proof.membership.compared')).toBe(0);
    expect(failed.metrics.get('governance.proof.membership.configs')).toBe(1);
    expect(failed.findings.map((f) => f.code)).toEqual([
      'LIMINA_PROOF_ANCESTOR_ENTRY_MISSING',
    ]);
    expect(failed.metrics.get('governance.proof.ancestor-entry.checked')).toBe(
      1,
    );
    await writeFiles(root, { 'app/tsconfig.web.json': scope(['src/*.ts']) });
    expect(await runProof(root)).toMatchObject({ passed: true, hit: 1 });
    await writeFiles(root, {
      'limina.config.mjs': config('other/*.ts', 'rule removed'),
    });
    const changed = await runProof(root, undefined, {
      requireAncestorEntry: true,
      allowlist: [{ glob: 'other/*.ts', reason: 'rule removed' }],
    });
    expect(changed.findings.map((f) => f.code)).toEqual([
      'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
    ]);
  });
});

it('does not open a declaration gap until its last covering Checker leaves', async () => {
  await withTemporaryDirectory('limina-proof-counts-', async (root) => {
    const reference = (hasBoth: boolean) =>
      stringifyConfig({
        files: [],
        references: (hasBoth ? ['a', 'b'] : ['a']).map((id) => ({
          path: `./tsconfig.${id}.json`,
        })),
      });
    await createProject(root);
    await writeFiles(root, {
      'limina.config.mjs':
        "export default {regions:{checkers:{tsc:{include:['tsconfig.json']}}}};",
      'tsconfig.json': reference(true),
      'tsconfig.a.json': stringifyConfig(project),
      'tsconfig.b.json': stringifyConfig({
        ...project,
        include: ['src/*.d.ts'],
        liminaOptions: {
          declarationContexts: [
            { file: './src/shared.d.ts', config: './tsconfig.a.json' },
          ],
        },
      }),
      'src/shared.d.ts': 'export declare const shared: number;\n',
    });
    const first = await runProof(root);
    expect(first.passed).toBe(true);
    expect(first.metrics.get('governance.proof.membership.compared')).toBe(2);
    await writeFiles(root, { 'tsconfig.json': reference(false) });
    const remaining = await runProof(root);
    expect(remaining.passed).toBe(true);
    expect(remaining.metrics.get('governance.proof.membership.compared')).toBe(
      0,
    );
    await writeFiles(root, {
      'tsconfig.a.json': stringifyConfig({
        ...project,
        include: ['src/main.ts'],
      }),
    });
    const missing = await runProof(root);
    expect(missing.findings.map((f) => f.filePath)).toEqual([
      createFixturePathResolver(root)('src', 'shared.d.ts'),
    ]);
    expect(missing.metrics.get('governance.proof.membership.compared')).toBe(1);
    await writeFiles(root, { 'tsconfig.a.json': stringifyConfig(project) });
    expect((await runProof(root)).passed).toBe(true);
  });
});
