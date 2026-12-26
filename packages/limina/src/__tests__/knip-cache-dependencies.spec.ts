import { loadConfig } from '#config/runner';
import { compareCodeUnits } from '#utils/collections';
import { writeFileSync } from 'node:fs';
import { readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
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
            root: { dependencies: [file('linked/root.txt')] },
            workspaces: {
              app: {
                dependencies: [
                  '../../../app.txt',
                  '../../tools/entries.yaml',
                  '../lib/src/index.ts',
                ],
              },
              empty: { dependencies: ['../../../app.txt'] },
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
        "export default { source: { knip: { root: { dependencies: ['../input.txt'] } } } };",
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
