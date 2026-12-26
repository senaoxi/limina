import { loadConfig } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { existsSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'pathe';
import { expect, it, vi } from 'vitest';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { resolveKnipPackageCacheDirectory } from '../source-check/knip/cache-location';
import * as knip from '../source-check/knip/cli';
import { isRunSourceCheckImpl } from '../source-check/runner';
import { withTemporaryDirectory, writeFiles } from './helpers/fixture-files';
import { createFixturePathResolver } from './helpers/path';

const project = JSON.stringify({
  compilerOptions: { module: 'NodeNext', noLib: true, types: [] },
  include: ['src/**/*.ts'],
});

it('rechecks only the declared Knip consumers and independent source owners', async () => {
  await withTemporaryDirectory('limina-knip-inputs-', async (root) => {
    const file = createFixturePathResolver(root);
    await writeFiles(root, {
      'first/root.txt': 'same bytes',
      'second/root.txt': 'same bytes',
      'workspace/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'workspace/limina.config.mjs': `export default ${JSON.stringify({
        source: {
          knip: {
            root: { cache: { dependencies: [file('linked/root.txt')] } },
            workspaces: {
              app: {
                cache: {
                  dependencies: [
                    '../../../app.txt',
                    '../../tools/entries.yaml',
                    '../lib/src/index.ts',
                  ],
                },
              },
              empty: { cache: { dependencies: ['../../../app.txt'] } },
            },
          },
        },
      })};`,
      'workspace/package.json': '{"name":"root","private":true}',
      'workspace/tsconfig.json': project,
      'workspace/tools/entries.yaml': 'initial',
      'workspace/src/index.ts': 'export const root = 1;',
      'workspace/packages/app/package.json': '{"name":"app","private":true}',
      'workspace/packages/app/tsconfig.json': project,
      'workspace/packages/app/src/index.ts': 'export const app = 1;',
      'workspace/packages/lib/package.json': '{"name":"lib","private":true}',
      'workspace/packages/lib/tsconfig.json': project,
      'workspace/packages/lib/src/index.ts': 'export const lib = 1;',
      'workspace/packages/empty/package.json':
        '{"name":"empty","private":true}',
    });
    await symlink(file('first'), file('linked'), 'junction');
    const config = await loadConfig({ cwd: file('workspace') });
    const cli = vi.spyOn(knip, 'runKnipCli');
    const run = async () => {
      cli.mockClear();
      expect(await isRunSourceCheckImpl(config)).toBe(true);
      return cli.mock.calls
        .flatMap(([call]) => call.workspaceNames ?? [])
        .sort(compareCodeUnits);
    };
    try {
      expect(await run()).toEqual(['.', 'packages/app', 'packages/lib']);
      expect(await run()).toEqual([]);
      await writeFile(file('workspace/tools/other.yaml'), 'not declared');
      expect(await run()).toEqual([]);
      await writeFile(file('workspace/tools/entries.yaml'), 'updated');
      expect(await run()).toEqual(['packages/app']);
      await writeFile(file('app.txt'), 'created');
      expect(await run()).toEqual(['packages/app']);
      await writeFile(file('app.txt'), 'changed');
      expect(await run()).toEqual(['packages/app']);
      await unlink(file('app.txt'));
      expect(await run()).toEqual(['packages/app']);
      await unlink(file('linked'));
      await symlink(file('second'), file('linked'), 'junction');
      expect(await run()).toEqual(['.']);
      await writeFile(
        file('workspace/packages/lib/src/index.ts'),
        'export const lib = 2;',
      );
      expect(await run()).toEqual(['packages/app', 'packages/lib']);

      // A fully reused result still has to be current at Source publication.
      const planItem = (name: string) => ({
        fail: vi.fn(),
        pass: vi.fn(),
        skip: vi.fn(),
        start: () => {
          if (name === 'source project ownership')
            writeFileSync(file('app.txt'), 'created after Knip');
        },
      });
      cli.mockClear();
      const onSourceSnapshot = vi.fn();
      await expect(
        isRunSourceCheckImpl(config, {
          onSourceSnapshot,
          progress: {
            planItem,
            planItems: (names) => names.map(planItem),
            startItem: planItem,
          },
        }),
      ).rejects.toMatchObject({
        name: 'AnalysisInputDriftError',
        inputPath: file('app.txt'),
      });
      expect(cli).not.toHaveBeenCalled();
      expect(onSourceSnapshot).not.toHaveBeenCalled();
      expect(await run()).toEqual(['packages/app']);
    } finally {
      cli.mockRestore();
    }
  });
});

it('rejects a declared file replaced during Knip even when its bytes are restored', async () => {
  await withTemporaryDirectory('limina-knip-drift-', async (root) => {
    const file = createFixturePathResolver(root);
    await writeFiles(root, {
      'input.txt': 'same bytes',
      'replacement.txt': 'same bytes',
      'workspace/limina.config.mjs':
        "export default { source: { knip: { root: { cache: { dependencies: ['../input.txt'] } } } } };",
      'workspace/package.json': '{"name":"root","private":true}',
      'workspace/tsconfig.json': project,
      'workspace/src/index.ts': 'export const root = 1;',
    });
    const config = await loadConfig({ cwd: file('workspace') });
    const onSourceSnapshot = vi.fn();
    await expect(
      isRunSourceCheckImpl(config, {
        onSourceSnapshot,
        knipRunner: async ({ configPath }) => {
          const native = JSON.parse(await readFile(configPath, 'utf8'));
          expect(native.workspaces['.']).not.toHaveProperty('cache');
          expect(native.workspaces['.']).not.toHaveProperty('dependencies');
          await rename(file('replacement.txt'), file('input.txt'));
          return '{"issues":[]}';
        },
      }),
    ).rejects.toMatchObject({
      name: 'AnalysisInputDriftError',
      inputPath: file('input.txt'),
    });
    expect(onSourceSnapshot).not.toHaveBeenCalled();
  });
});

it('clears package Knip caches and skips reuse for cache: false while respecting top-level cache: false', async () => {
  await withTemporaryDirectory('limina-knip-cache-false-', async (root) => {
    const file = createFixturePathResolver(root);
    await writeFiles(root, {
      'workspace/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'workspace/limina.config.mjs': `export default ${JSON.stringify({
        source: {
          knip: {
            root: { cache: false },
            workspaces: {
              app: { cache: false },
              lib: { cache: true },
              empty: { cache: false },
            },
          },
        },
      })};`,
      'workspace/package.json': '{"name":"root","private":true}',
      'workspace/tsconfig.json': project,
      'workspace/src/index.ts': 'export const root = 1;',
      'workspace/packages/app/package.json': '{"name":"app","private":true}',
      'workspace/packages/app/tsconfig.json': project,
      'workspace/packages/app/src/index.ts': 'export const app = 1;',
      'workspace/packages/lib/package.json': '{"name":"lib","private":true}',
      'workspace/packages/lib/tsconfig.json': project,
      'workspace/packages/lib/src/index.ts': 'export const lib = 1;',
      'workspace/packages/empty/package.json':
        '{"name":"empty","private":true}',
    });
    const config = await loadConfig({ cwd: file('workspace') });
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: config.governanceRoot.rootDir,
    });
    const rootCacheDirectory = resolveKnipPackageCacheDirectory({
      configPath: config.configPath,
      namespace,
      packageDirectory: file('workspace'),
    });
    const appCacheDirectory = resolveKnipPackageCacheDirectory({
      configPath: config.configPath,
      namespace,
      packageDirectory: file('workspace/packages/app'),
    });
    const libraryCacheDirectory = resolveKnipPackageCacheDirectory({
      configPath: config.configPath,
      namespace,
      packageDirectory: file('workspace/packages/lib'),
    });
    for (const directory of [
      rootCacheDirectory,
      appCacheDirectory,
      libraryCacheDirectory,
    ]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'stale.json'), '{}');
    }

    const cacheDirectoriesByWorkspace: Record<string, string> = {
      '.': rootCacheDirectory,
      'packages/app': appCacheDirectory,
      'packages/lib': libraryCacheDirectory,
    };
    const originalRunKnipCli = knip.runKnipCli;
    const cli = vi.spyOn(knip, 'runKnipCli');
    const seenCachePresence: Record<string, boolean> = {};
    cli.mockImplementation(async (invocation) => {
      const workspaceName = invocation.workspaceNames?.[0] ?? '';
      const directory = cacheDirectoriesByWorkspace[workspaceName];
      if (directory !== undefined) {
        seenCachePresence[workspaceName] = existsSync(directory);
      }
      return originalRunKnipCli(invocation);
    });
    const run = async (activeConfig = config) => {
      cli.mockClear();
      expect(await isRunSourceCheckImpl(activeConfig)).toBe(true);
      return cli.mock.calls
        .flatMap(([call]) => call.workspaceNames ?? [])
        .sort(compareCodeUnits);
    };
    try {
      expect(await run()).toEqual(['.', 'packages/app', 'packages/lib']);
      expect(seenCachePresence).toEqual({
        '.': false,
        'packages/app': false,
        'packages/lib': true,
      });
      expect(existsSync(rootCacheDirectory)).toBe(false);
      expect(existsSync(appCacheDirectory)).toBe(false);
      expect(existsSync(libraryCacheDirectory)).toBe(true);

      // Re-seeding stale cache files on disk for cache: false packages must be
      // cleared again before running Knip, while cached siblings stay reused.
      await mkdir(appCacheDirectory, { recursive: true });
      await writeFile(path.join(appCacheDirectory, 'stale.json'), '{}');
      expect(await run()).toEqual(['.', 'packages/app']);
      expect(existsSync(appCacheDirectory)).toBe(false);

      // Top-level cache: false still disables reuse even when a package sets cache: true.
      const disabledConfigPath = file('workspace/limina.disabled.config.mjs');
      await writeFile(
        disabledConfigPath,
        `export default ${JSON.stringify({
          cache: false,
          source: {
            knip: {
              root: { cache: true },
              workspaces: {
                app: { cache: { dependencies: ['./package.json'] } },
                lib: { cache: true },
              },
            },
          },
        })};`,
      );
      const disabledConfig = await loadConfig({
        configPath: disabledConfigPath,
        cwd: file('workspace'),
      });
      expect(await run(disabledConfig)).toEqual([
        '.',
        'packages/app',
        'packages/lib',
      ]);
      expect(await run(disabledConfig)).toEqual([
        '.',
        'packages/app',
        'packages/lib',
      ]);
    } finally {
      cli.mockRestore();
    }
  });
});
