import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSourceIssueSnapshot } from '../check-reporting/snapshot';
import { isRunGraphCheck } from '../commands/graph';
import { isRunProofCheck } from '../commands/proof';
import { isRunSourceCheck } from '../commands/source';
import { runPipelineWithResult } from '../pipeline/runner';
import { LiminaPreflightManager } from '../preflight';
import { createPreflightGenerationController } from './helpers/preflight-generation';
import { createSinglePackageFixture } from './helpers/single-package';

vi.hoisted(() => vi.stubEnv('LIMINA_WORKFLOW', 'active'));

describe('active governance task reads', () => {
  let fixture: Awaited<ReturnType<typeof createSinglePackageFixture>>;
  let preflight: LiminaPreflightManager;

  beforeEach(async () => {
    fixture = await createSinglePackageFixture({
      'package.json': JSON.stringify({
        name: 'fixture',
        type: 'module',
        exports: './src/index.ts',
      }),
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noLib: true,
          strict: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
    });
    preflight = new LiminaPreflightManager({
      analysisCache: 'read-only',
      config: await fixture.load(),
    });
  });

  afterEach(async () => {
    preflight.dispose();
    await fixture.cleanup();
  });

  function options(onStats = vi.fn()) {
    return {
      clearScreen: false,
      deferSnapshot: true,
      onStats,
      preflight,
      report: { defer: true },
    } as const;
  }

  it.each([
    { name: 'Source', run: isRunSourceCheck },
    { name: 'Graph', run: isRunGraphCheck },
    { name: 'Proof', run: isRunProofCheck },
  ])(
    'rejects $name results after replacing the pinned provider without advancing G',
    async ({ run }) => {
      await preflight.ensureGeneratedArtifactsMaterialized();
      const oldRun = preflight.run;
      const old = preflight.providers;
      const dispose = vi.spyOn(old, 'dispose');
      const lookup = old.workspace.getLookupIndex.bind(old.workspace);
      vi.spyOn(old.workspace, 'getLookupIndex').mockImplementationOnce(
        async () => {
          await preflight.refreshAfterManagedOutputs();
          expect(preflight.run.generation).toBe(oldRun.generation);
          expect(preflight.run.snapshotToken).not.toBe(oldRun.snapshotToken);
          expect(dispose).not.toHaveBeenCalled();
          return lookup();
        },
      );
      const scoped = options();

      await expect(run(preflight.config, scoped)).rejects.toThrow(
        'Task input view changed',
      );
      expect(scoped.onStats).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledTimes(1);
      await expect(run(preflight.config, scoped)).resolves.toBe(true);
    },
  );

  it('runs Knip before preparing runtime facts and rejects a successful child whose input changed', async () => {
    await fixture.write(
      'limina-knip.config.mjs',
      'export default { source: { knip: true } };',
    );
    preflight.dispose();
    preflight = new LiminaPreflightManager({
      config: await fixture.load(fixture.path('limina-knip.config.mjs')),
    });
    const prepareRuntime = vi.spyOn(
      preflight.providers.facts,
      'prepareRuntimeProjectDependencies',
    );
    const assertResult = vi.fn();
    const knipRunner = vi.fn(async () => {
      expect(prepareRuntime).not.toHaveBeenCalled();
      await fixture.write('src/index.ts', 'export const value = 2;\n');
      return JSON.stringify({ files: [], issues: [] });
    });
    await expect(
      isRunSourceCheck(preflight.config, {
        ...options(),
        onSourceSnapshot: assertResult,
        knipRunner,
      }),
    ).rejects.toThrow(/input changed|input drift/i);
    expect(knipRunner).toHaveBeenCalledTimes(1);
    expect(assertResult).not.toHaveBeenCalled();
  });

  it('retains the negative physical resource read through cache publication', async () => {
    await fixture.write('src/index.ts', "import './theme.css';\n");
    await expect(
      isRunSourceCheck(preflight.config, {
        ...options(),
        onStats: () =>
          writeFileSync(fixture.path('src/theme.css'), '.theme {}'),
      }),
    ).resolves.toBe(false);
    await expect(preflight.publishAnalysisCache()).rejects.toThrow('theme.css');
  });

  it('keeps the standalone Source snapshot not-run when the token changes before replacement', async () => {
    const generation = createPreflightGenerationController(preflight);
    const token = preflight.run.snapshotToken;
    await expect(
      isRunSourceCheck(preflight.config, {
        ...options(),
        deferSnapshot: false,
        onSourceSnapshot: () =>
          queueMicrotask(() => generation.startNextGeneration()),
      }),
    ).rejects.toThrow('Task input view changed');
    expect(preflight.run.snapshotToken).not.toBe(token);
    await expect(
      readSourceIssueSnapshot(fixture.rootDir),
    ).resolves.toMatchObject({ status: 'not-run', issues: [] });
  });

  it('disposes an owned preflight when the plan is rejected and leaves an injected manager active', async () => {
    const disposeSpy = vi.spyOn(LiminaPreflightManager.prototype, 'dispose');
    const executionPlan = { tasks: [], userTaskCount: 0 };

    await expect(
      runPipelineWithResult(preflight.config, 'empty', { executionPlan }),
    ).rejects.toThrow();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    await expect(
      runPipelineWithResult(preflight.config, 'empty', {
        executionPlan,
        preflight,
      }),
    ).rejects.toThrow();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    await expect(isRunProofCheck(preflight.config, options())).resolves.toBe(
      true,
    );
  });
});
