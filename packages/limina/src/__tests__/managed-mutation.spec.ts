import type { ResolvedLiminaConfig } from '#config/runner';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, symlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LiminaPreflightManager } from '../preflight';
import { executeCheckerBuildTargets } from '../typecheck/checker/build-execution';
import {
  collectTargetLeafConfigs,
  withTargetLeafConfigPass,
} from '../typecheck/managed/config';
import { ManagedCheckerMutationCoordinator } from '../typecheck/managed/coordinator';
import { proveManagedCheckerMutationContext } from '../typecheck/managed/proof';
import {
  createCheckerTarget,
  type TypecheckTarget,
} from '../typecheck/targets';
import { normalizeAbsolutePath } from '../utils/path';
import {
  createTemporaryDirectory,
  withTemporaryDirectory,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import {
  createFixturePathResolver,
  toPortableRelativePath,
} from './helpers/path';

async function createFixture(extendedConfig = './tsconfig.base.json'): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  rootDir: string;
  sourceConfigPath: string;
}> {
  const rootDirectory = normalizeAbsolutePath(
    await createTemporaryDirectory('limina-managed-mutation-'),
  );
  const sourceConfigPath = normalizeAbsolutePath(
    path.join(rootDirectory, 'packages/app/tsconfig.json'),
  );
  await writeText(
    path.join(rootDirectory, 'package.json'),
    '{"name":"root","private":true}\n',
  );
  await writeText(
    path.join(rootDirectory, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\n',
  );
  await writeText(
    path.join(rootDirectory, 'packages/app/package.json'),
    '{"name":"@fixture/app","private":true}\n',
  );
  await writeText(
    path.join(rootDirectory, 'packages/app/tsconfig.base.json'),
    `${JSON.stringify({
      compilerOptions: {
        declaration: true,
        declarationMap: true,
        module: 'ESNext',
        moduleResolution: 'bundler',
        sourceMap: true,
        strict: true,
        target: 'ES2023',
        types: [],
      },
    })}\n`,
  );
  await writeText(
    sourceConfigPath,
    `${JSON.stringify({
      extends: extendedConfig,
      include: ['src/**/*.ts'],
      liminaOptions: {
        outputs: {
          declarationMap: true,
          outDir: './dist',
          rootDir: './src',
        },
      },
    })}\n`,
  );
  await writeText(
    path.join(rootDirectory, 'packages/app/src/index.ts'),
    'export const value = 1;\n',
  );
  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config: withFixtureGovernanceRoot({
      configPath: normalizeAbsolutePath(
        path.join(rootDirectory, 'limina.config.mjs'),
      ),
      rootDir: rootDirectory,
      regions: {
        checkers: {
          tsc: {
            include: ['packages/app/tsconfig.json'],
          },
        },
      },
    }),
    rootDir: rootDirectory,
    sourceConfigPath,
  };
}

async function prepareManagedTarget(
  fixture: Awaited<ReturnType<typeof createFixture>>,
): Promise<{
  coordinator: ManagedCheckerMutationCoordinator;
  manager: LiminaPreflightManager;
  target: TypecheckTarget;
}> {
  const manager = new LiminaPreflightManager({ config: fixture.config });
  const workspaceContext = await manager.ensureWorkspaceValidated();
  const { graph } = await manager.ensureGeneratedArtifactsMaterialized();
  const checker = graph.checkers.find((candidate) => candidate.name === 'tsc')!;
  const buildModule = graph.configToOutputBuild
    .get('tsc')
    ?.get(fixture.sourceConfigPath);
  if (!buildModule || buildModule.kind !== 'project') {
    throw new Error('Missing generated output project for test fixture.');
  }
  const target = createCheckerTarget({
    checker,
    configPath: buildModule.path,
    executionKind: 'build',
    projectRootDir: fixture.rootDir,
    sourceConfigPath: fixture.sourceConfigPath,
  });
  const coordinator = await ManagedCheckerMutationCoordinator.create({
    artifactNamespace: manager.artifactNamespace,
    checkers: graph.checkers,
    config: fixture.config,
    generatedGraph: graph,
    targets: [target],
    workspaceContext,
  });
  return { coordinator, manager, target };
}

describe('managed checker mutation proof', () => {
  it('admits a second build of the same outputs after the first compiler exits', async () => {
    const fixture = await createFixture();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const events: string[] = [];
    const pending: Promise<unknown>[] = [];
    const managers: LiminaPreflightManager[] = [];

    async function prepareRun() {
      const { manager, target } = await prepareManagedTarget(fixture);
      managers.push(manager);
      const generatedGraph = manager.getMaterializedGraph()!;
      return {
        allCheckers: generatedGraph.checkers,
        config: fixture.config,
        flowDepth: 0,
        generatedGraph,
        label: 'checker build',
        preflight: manager,
        projectRootDir: fixture.rootDir,
        targets: [target],
        watch: false,
        workspaceContext: await manager.ensureWorkspaceValidated(),
      };
    }

    try {
      const firstOptions = await prepareRun();
      const secondOptions = await prepareRun();
      const first = executeCheckerBuildTargets({
        ...firstOptions,
        runnerOptions: {
          config: fixture.config,
          runner: async (target) => {
            events.push('first started');
            started.resolve();
            await finish.promise;
            events.push('first exited');
            return { configPath: target.configPath, status: 7 };
          },
        },
      });
      pending.push(first);
      await Promise.race([started.promise, first]);
      expect(events).toEqual(['first started']);

      // Let the first runner finish once the second sees the live lease.
      const kill = process.kill;
      const ownerProbe = vi
        .spyOn(process, 'kill')
        .mockImplementation((pid, signal) => {
          const isAlive = kill(pid, signal);
          if (signal === 0 && pid === process.pid) waiting.resolve();
          return isAlive;
        });
      try {
        const second = executeCheckerBuildTargets({
          ...secondOptions,
          runnerOptions: {
            config: fixture.config,
            runner: (target) => {
              events.push('second started');
              return { configPath: target.configPath, status: 0 };
            },
          },
        });
        pending.push(second);
        await Promise.race([waiting.promise, second]);
        finish.resolve();
        const [failed, passed] = await Promise.all([first, second]);
        expect(events).toEqual([
          'first started',
          'first exited',
          'second started',
        ]);
        expect(failed.failedResults).toMatchObject([{ status: 7 }]);
        expect(passed.passed).toBe(true);
      } finally {
        ownerProbe.mockRestore();
      }
    } finally {
      finish.resolve();
      await Promise.allSettled(pending);
      for (const manager of managers) manager.dispose();
      await fixture.cleanup();
    }
  });

  it('projects JS, declaration, map, and exact tsbuildinfo outputs from effective config', async () => {
    const fixture = await createFixture();
    try {
      const manager = new LiminaPreflightManager({ config: fixture.config });
      const workspaceContext = await manager.ensureWorkspaceValidated();
      const { graph } = await manager.ensureGeneratedArtifactsMaterialized();
      const checker = graph.checkers.find(
        (candidate) => candidate.name === 'tsc',
      )!;
      const buildModule = graph.configToOutputBuild
        .get('tsc')
        ?.get(fixture.sourceConfigPath);
      if (!buildModule || buildModule.kind !== 'project') {
        throw new Error('Missing generated output project for test fixture.');
      }
      const target = createCheckerTarget({
        checker,
        configPath: buildModule.path,
        executionKind: 'build',
        projectRootDir: fixture.rootDir,
        sourceConfigPath: fixture.sourceConfigPath,
      });
      const proof = await proveManagedCheckerMutationContext({
        artifactNamespace: manager.artifactNamespace,
        checkers: graph.checkers,
        generatedGraph: graph,
        projectRootDir: fixture.rootDir,
        target,
        workspaceContext,
      });
      const relativeOutputs = proof.projectedOutputPaths.map((outputPath) =>
        path.relative(fixture.rootDir, outputPath).replaceAll(path.sep, '/'),
      );

      expect(relativeOutputs).toEqual(
        expect.arrayContaining([
          'packages/app/dist/index.js',
          'packages/app/dist/index.js.map',
          'packages/app/dist/index.d.ts',
          'packages/app/dist/index.d.ts.map',
          '.limina/tsbuildinfo/build/packages/app/tsconfig.json.tsbuildinfo',
        ]),
      );
      expect(proof.effectiveOptionsFingerprint).toMatch(/^[\da-f]{64}$/u);
      expect(proof.checkerImplementationFingerprint).toMatch(/^[\da-f]{64}$/u);

      const dtsConfigPath = [...(graph.dtsToSource.get('tsc') ?? [])].find(
        ([, sourceConfigPath]) =>
          normalizeAbsolutePath(sourceConfigPath) === fixture.sourceConfigPath,
      )?.[0];
      if (!dtsConfigPath) {
        throw new Error('Missing generated declaration project for fixture.');
      }
      const dtsTarget = createCheckerTarget({
        checker,
        configPath: dtsConfigPath,
        executionKind: 'build',
        projectRootDir: fixture.rootDir,
        sourceConfigPath: fixture.sourceConfigPath,
      });
      const dtsProof = await proveManagedCheckerMutationContext({
        artifactNamespace: manager.artifactNamespace,
        checkers: graph.checkers,
        generatedGraph: graph,
        projectRootDir: fixture.rootDir,
        target: dtsTarget,
        workspaceContext,
      });
      expect(
        dtsProof.projectedOutputPaths.map((outputPath) =>
          path.relative(fixture.rootDir, outputPath).replaceAll(path.sep, '/'),
        ),
      ).toEqual(
        expect.arrayContaining([
          '.limina/dts/checkers/tsc/packages/app/tsconfig.json/index.d.ts',
          '.limina/tsbuildinfo/checkers/tsc/packages/app/tsconfig.json.tsbuildinfo',
        ]),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects effective config drift between layer barrier and target run', async () => {
    const fixture = await createFixture();
    try {
      const { coordinator, target } = await prepareManagedTarget(fixture);
      await coordinator.beforeLayerRun([target]);
      await writeText(
        path.join(fixture.rootDir, 'packages/app/tsconfig.base.json'),
        `${JSON.stringify({
          compilerOptions: {
            declaration: true,
            declarationMap: false,
            module: 'ESNext',
            moduleResolution: 'bundler',
            sourceMap: false,
            strict: true,
            target: 'ES2023',
            types: [],
          },
        })}\n`,
      );

      await expect(coordinator.beforeTargetRun(target)).rejects.toThrow(
        'emit proof drifted immediately before runner',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rechecks a previously absent extends candidate before launching the target', async () => {
    const fixture = await createFixture('./tsconfig.base');
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      await coordinator.beforeLayerRun([target]);
      await writeText(
        path.join(fixture.rootDir, 'packages/app/tsconfig.base'),
        JSON.stringify({
          compilerOptions: { unknownOption: true, outFile: 'bundle.js' },
        }),
      );

      await expect(coordinator.beforeTargetRun(target)).rejects.toThrow(
        'effective compiler options contain outFile',
      );
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('rechecks package resolution when a closer package supplies the base config', async () => {
    const fixture = await createFixture('@fixture/base');
    async function installBase(directory: string, contents: string) {
      const dependency = path.join(directory, 'node_modules/@fixture/base');
      await writeText(
        path.join(dependency, 'package.json'),
        JSON.stringify({
          name: '@fixture/base',
          exports: { '.': './config.json' },
        }),
      );
      await writeText(path.join(dependency, 'config.json'), contents);
    }
    await installBase(
      fixture.rootDir,
      await readFile(
        path.join(fixture.rootDir, 'packages/app/tsconfig.base.json'),
        'utf8',
      ),
    );
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      await coordinator.beforeLayerRun([target]);
      await installBase(
        path.dirname(fixture.sourceConfigPath),
        JSON.stringify({
          compilerOptions: { outFile: 'bundle.js' },
        }),
      );

      await expect(coordinator.beforeTargetRun(target)).rejects.toThrow(
        'effective compiler options contain outFile',
      );
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('rejects a replacement of an inherited config with identical contents', async () => {
    const fixture = await createFixture();
    const base = path.join(fixture.rootDir, 'packages/app/tsconfig.base.json');
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      await coordinator.beforeLayerRun([target]);
      await writeText(`${base}.new`, await readFile(base, 'utf8'));
      await rename(`${base}.new`, base);

      await expect(coordinator.beforeTargetRun(target)).rejects.toThrow(
        'emit proof drifted immediately before runner',
      );
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it.each(['before', 'after'])(
    'rejects a final output symlink inserted %s the layer barrier',
    async (stage) => {
      const fixture = await createFixture();
      const markerPath = path.join(fixture.rootDir, 'external/marker.txt');
      const { coordinator, manager, target } =
        await prepareManagedTarget(fixture);
      const authorize = vi.fn(() => Promise.resolve());
      try {
        if (stage === 'after')
          await coordinator.beforeLayerRun([target], authorize);
        await writeText(markerPath, 'external marker bytes\n');
        await mkdir(path.join(fixture.rootDir, 'packages/app/dist'), {
          recursive: true,
        });
        await symlink(
          markerPath,
          path.join(fixture.rootDir, 'packages/app/dist/index.d.ts'),
        );

        const check =
          stage === 'before'
            ? coordinator.beforeLayerRun([target], authorize)
            : coordinator.beforeTargetRun(target);
        await expect(check).rejects.toThrow(
          /symbolic link|drifted after preflight/u,
        );
        expect(authorize).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
        await expect(readFile(markerPath, 'utf8')).resolves.toBe(
          'external marker bytes\n',
        );
      } finally {
        manager.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('checks output drift against the state observed after layer authorization', async () => {
    const fixture = await createFixture();
    const output = path.join(fixture.rootDir, 'packages/app/dist/index.js');
    const time = new Date('2018-02-03T04:05:06Z');
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      await writeText(output, 'export const value = 1;');
      await utimes(output, time, time);
      await coordinator.beforeLayerRun([target], async () => {
        await writeText(output, 'export const value = 2;');
        await utimes(output, time, time);
      });
      await writeText(output, 'export const value = 1;');
      await utimes(output, time, time);

      await expect(coordinator.beforeTargetRun(target)).rejects.toThrow(
        'drifted after preflight',
      );
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('reserves the physical output root for a declaration-only copy', async () => {
    await withTemporaryDirectory('limina-writer-output-', async (root) => {
      const file = createFixturePathResolver(realpathSync.native(root));
      await mkdir(file('real/parent'), { recursive: true });
      await symlink(file('real'), file('alias'), 'junction');
      const fixture = await createFixture();
      try {
        const app = createFixturePathResolver(fixture.rootDir);
        await rm(app('packages/app/src/index.ts'));
        await writeText(
          app('packages/app/src/index.d.ts'),
          'export type T = 1;',
        );
        const outputDirectory = toPortableRelativePath(
          app('packages/app'),
          file('alias/parent/dist'),
        );
        await writeText(
          fixture.sourceConfigPath,
          JSON.stringify({
            extends: './tsconfig.base.json',
            include: ['src/**/*.ts'],
            liminaOptions: {
              outputs: { outDir: outputDirectory, rootDir: './src' },
            },
          }),
        );
        const { coordinator, manager, target } =
          await prepareManagedTarget(fixture);
        try {
          const buildInfo = app(
            '.limina/tsbuildinfo/build/packages/app/tsconfig.json.tsbuildinfo',
          );
          expect(coordinator.projectedOutputPaths(target)).toEqual([buildInfo]);
          expect(coordinator.writerScopes(target)).toEqual([
            {
              buildInfo,
              outputRoot: file('real/parent/dist'),
              producer: expect.any(String),
            },
          ]);
        } finally {
          manager.dispose();
        }
      } finally {
        await fixture.cleanup();
      }
    });
  });

  it('refreshes intact build info once after recovery is authorized', async () => {
    const fixture = await createFixture();
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      const outputs = coordinator.projectedOutputPaths(target);
      const buildInfo = outputs.find((output) =>
        output.endsWith('.tsbuildinfo'),
      )!;
      for (const output of outputs) await writeText(output, 'previous');
      coordinator.requireBuildInfoRefresh(coordinator.writerScopes(target));
      const denied = new Error('mutation refused');
      await expect(
        coordinator.beforeLayerRun([target], () => Promise.reject(denied)),
      ).rejects.toBe(denied);
      await expect(readFile(buildInfo, 'utf8')).resolves.toBe('previous');
      await coordinator.beforeLayerRun([target]);
      await expect(readFile(buildInfo)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await coordinator.beforeTargetRun(target);
      await writeText(buildInfo, 'current');
      await coordinator.beforeLayerRun([target]);
      await expect(readFile(buildInfo, 'utf8')).resolves.toBe('current');
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('captures the target boundary after removing stale build info for a missing output', async () => {
    const fixture = await createFixture();
    const { coordinator, manager, target } =
      await prepareManagedTarget(fixture);
    try {
      const buildInfo = coordinator
        .projectedOutputPaths(target)
        .find((output) => output.endsWith('.tsbuildinfo'))!;
      await writeText(buildInfo, 'stale');
      await coordinator.beforeLayerRun([target]);
      await expect(readFile(buildInfo)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(
        coordinator.beforeTargetRun(target),
      ).resolves.toBeUndefined();
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });

  it('invalidates cached include directory scans when a nested source file is added', async () => {
    const fixture = await createFixture();
    const { manager } = await prepareManagedTarget(fixture);
    const graph = manager.getMaterializedGraph()!;
    const includeConfigPath = normalizeAbsolutePath(
      path.join(
        fixture.rootDir,
        '.limina/tsconfig/checkers/tsc/projects/include-cache/tsconfig.dts.json',
      ),
    );
    const relativeSourceGlob = toPortableRelativePath(
      path.dirname(includeConfigPath),
      path.join(fixture.rootDir, 'packages/app/src'),
    );
    const includeConfigText = JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        noLib: true,
        types: [],
      },
      include: [`${relativeSourceGlob}/**/*.ts`],
    });
    try {
      await writeText(includeConfigPath, includeConfigText);
      const includeGraph = {
        ...graph,
        dtsToSource: new Map([
          ['tsc', new Map([[includeConfigPath, fixture.sourceConfigPath]])],
        ]),
        generatedFiles: new Map([[includeConfigPath, includeConfigText]]),
      };

      const initial = withTargetLeafConfigPass(includeGraph, () =>
        collectTargetLeafConfigs({
          graph: includeGraph,
          rootConfigPath: includeConfigPath,
        }),
      );
      expect(
        initial.parsedProofs.get(includeConfigPath)?.parsed.fileNames,
      ).toHaveLength(1);

      const unchanged = collectTargetLeafConfigs({
        graph: includeGraph,
        rootConfigPath: includeConfigPath,
      });
      expect(
        unchanged.parsedProofs.get(includeConfigPath)?.parsed.fileNames,
      ).toEqual(initial.parsedProofs.get(includeConfigPath)?.parsed.fileNames);

      await writeText(
        path.join(fixture.rootDir, 'packages/app/src/nested/extra.ts'),
        'export const extra = 2;\n',
      );
      const updated = collectTargetLeafConfigs({
        graph: includeGraph,
        rootConfigPath: includeConfigPath,
      });
      expect(
        updated.parsedProofs.get(includeConfigPath)?.parsed.fileNames,
      ).toHaveLength(2);
    } finally {
      manager.dispose();
      await fixture.cleanup();
    }
  });
});
