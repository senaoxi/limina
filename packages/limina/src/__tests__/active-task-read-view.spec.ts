import childProcess from 'node:child_process';
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSourceIssueSnapshot } from '../check-reporting/snapshot';
import { isRunGraphCheck } from '../commands/graph';
import { isRunProofCheck } from '../commands/proof';
import { isRunSourceCheck } from '../commands/source';
import { EpochInputs } from '../core/analysis-cache/epoch-inputs';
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

  it('rejects governance drift while committing task inputs', async () => {
    const view = preflight.captureTaskReadView('graph')!;
    try {
      await view.commitInputs();
      const pending = view.commitInputs();
      writeFileSync(
        fixture.path('limina.config.mjs'),
        'export default { cache: false };',
      );
      await expect(pending).rejects.toThrow(/changed during execution/);
    } finally {
      view.release();
    }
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
    async ({ name, run }) => {
      await preflight.ensureGeneratedArtifactsMaterialized();
      const oldRun = preflight.run;
      const old = preflight.providers;
      const dispose = vi.spyOn(old, 'dispose');
      const rotate = async () => {
        await preflight.refreshAfterManagedOutputs();
        expect(preflight.run.generation).toBe(oldRun.generation);
        expect(preflight.run.snapshotToken).not.toBe(oldRun.snapshotToken);
        expect(dispose).not.toHaveBeenCalled();
      };
      if (name === 'Proof') {
        const getPathIndex = old.workspace.getPathIndex.bind(old.workspace);
        vi.spyOn(old.workspace, 'getPathIndex').mockImplementationOnce(
          async () => {
            await rotate();
            return getPathIndex();
          },
        );
      } else {
        const getLookup = old.workspace.getLookupIndex.bind(old.workspace);
        vi.spyOn(old.workspace, 'getLookupIndex').mockImplementationOnce(
          async () => {
            await rotate();
            return getLookup();
          },
        );
      }
      const scoped = options();

      await expect(run(preflight.config, scoped)).rejects.toThrow(
        'Task input view changed',
      );
      expect(scoped.onStats).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledTimes(1);
      await expect(run(preflight.config, scoped)).resolves.toBe(true);
    },
  );

  it.each([false, true])(
    'runs Knip before runtime facts and rejects changed input (restore original bytes and mtime %s)',
    async (restoreOriginal) => {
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
        const file = fixture.path('src/index.ts');
        const original = statSync(file);
        await fixture.write('src/index.ts', 'export const value = 2;\n');
        if (restoreOriginal) {
          await fixture.write('src/index.ts', 'export const value = 1;\n');
          utimesSync(file, original.atime, original.mtime);
        }
        return JSON.stringify({ issues: [] });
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
    },
  );

  it('shares only package ESM probes during collection and rechecks every importer', async () => {
    for (const file of ['index.ts', 'other.ts'])
      await fixture.write(
        `src/${file}`,
        "import 'asset/theme.css'; require('asset/theme.css');",
      );
    await fixture.write('src/third.ts', "import 'asset/theme.css';");
    await fixture.write('src/env.d.ts', "declare module '*.css';");
    await fixture.write(
      'node_modules/asset/package.json',
      JSON.stringify({
        name: 'asset',
        exports: {
          './theme.css': {
            import: './esm.css',
            require: './cjs.css',
            default: null,
          },
        },
      }),
    );
    const esm = fixture.path('node_modules/asset/esm.css');
    const cjs = fixture.path('node_modules/asset/cjs.css');
    writeFileSync(esm, '');
    writeFileSync(cjs, '');
    const routes = await preflight.ensureSourceGraphProjectExtensions();
    const inputs = new EpochInputs();
    const launch = vi.spyOn(childProcess, 'execFileSync');
    syncBuiltinESMExports();
    const nodeOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    try {
      const { projectFacts } = await inputs.run(() =>
        preflight.ensureSourceGovernanceFacts(routes),
      );
      const targets = Array.from(projectFacts.values()).flatMap(
        ({ resources }) =>
          Array.from(resources.values(), (facts) => facts[0]!.physical),
      );
      const file = (filePath: string) => ({
        kind: 'file',
        authority: 'package-export',
        filePath,
      });
      expect(targets).toEqual([
        file(esm),
        file(cjs),
        file(esm),
        file(cjs),
        file(esm),
      ]);
      expect(launch).toHaveBeenCalledTimes(3);
      launch.mockClear();
      await inputs.assertStable();
      expect(launch).toHaveBeenCalledTimes(5);
    } finally {
      if (nodeOptions !== undefined) process.env.NODE_OPTIONS = nodeOptions;
      launch.mockRestore();
      syncBuiltinESMExports();
    }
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

  it('ignores excluded and unselected files created after Proof before cache publication', async () => {
    await expect(
      isRunProofCheck(preflight.config, {
        ...options(),
        onStats: () => {
          for (const relativePath of [
            '.svelte-kit/generated/dev/app-manifest.js',
            '.svelte-kit/types/generated.ts',
            'notes/scratch.js',
          ]) {
            const target = fixture.path(relativePath);
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, 'export const generated = true;\n');
          }
        },
      }),
    ).resolves.toBe(true);
    await expect(preflight.publishAnalysisCache()).resolves.toBeUndefined();
  });

  it('rejects cache publication when a selected expected source file appears after Proof', async () => {
    await expect(
      isRunProofCheck(preflight.config, {
        ...options(),
        onStats: () =>
          writeFileSync(
            fixture.path('src/added.ts'),
            'export const added = 1;\n',
          ),
      }),
    ).resolves.toBe(true);
    await expect(preflight.publishAnalysisCache()).rejects.toThrow(
      /Analysis input changed during analysis/u,
    );
  });

  it('rejects cache publication when a read tsconfig changes after Proof', async () => {
    await expect(
      isRunProofCheck(preflight.config, {
        ...options(),
        onStats: () =>
          writeFileSync(
            fixture.path('tsconfig.json'),
            JSON.stringify({
              compilerOptions: {
                module: 'ESNext',
                moduleResolution: 'Bundler',
                noEmit: true,
                strict: false,
                target: 'ES2022',
                types: [],
              },
              include: ['src/**/*.ts'],
            }),
          ),
      }),
    ).resolves.toBe(true);
    await expect(preflight.publishAnalysisCache()).rejects.toThrow(
      /Analysis input changed during analysis.*tsconfig\.json/u,
    );
  });

  it('allows cache publication when root .gitignore changes after Proof', async () => {
    await fixture.write('.gitignore', 'src/index.ts\n');
    await expect(
      isRunProofCheck(preflight.config, {
        ...options(),
        onStats: () => writeFileSync(fixture.path('.gitignore'), ''),
      }),
    ).resolves.toBe(true);
    await expect(preflight.publishAnalysisCache()).resolves.toBeUndefined();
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
