import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRunSourceCheck } from '../commands/source';
import type { SourceCheckIssue } from '../source-check/report';
import { createSinglePackageFixture } from './helpers/single-package';

const cleanups: (() => Promise<void>)[] = [];

async function createFixture(files: Record<string, string> = {}) {
  const fixture = await createSinglePackageFixture(files);
  cleanups.push(fixture.cleanup);
  return fixture;
}

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const json = JSON.stringify;

const baseTsconfig = json({
  compilerOptions: {
    noEmit: true,
    module: 'ESNext',
    moduleResolution: 'Bundler',
  },
  include: ['src/**/*.ts'],
});

describe('rootDir knip.json layered inheritance', () => {
  it('applies SourceKnipWorkspaceConfig > rootDir/knip.json > Limina defaults across monorepo workspaces', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': `export default ${json({
        regions: {
          scope: {
            exclude: [
              {
                include: ['packages/excluded'],
                kind: 'workspace-package',
                reason: 'Excluded package fixture',
              },
            ],
          },
        },
        source: {
          knip: {
            workspaces: {
              '@fixture/app': {
                entry: [
                  {
                    files: ['packages/app/src/limina-entry.ts'],
                    reason: 'Limina tier-1 entry locks entry field',
                  },
                ],
                ignoreFiles: [
                  {
                    file: 'packages/app/src/limina-ignored.ts',
                    reason: 'Limina tier-1 ignoreFiles locks ignoreFiles field',
                  },
                ],
              },
            },
          },
        },
      })};`,
      'knip.json': json({
        include: ['exports'],
        workspaces: {
          'packages/*': {
            ignoreDependencies: ['@fixture/unused-dep'],
          },
          'packages/app': {
            entry: ['src/knip-entry.ts'],
            ignoreDependencies: ['@fixture/unused-dep'],
            ignoreFiles: ['src/knip-ignored.ts'],
            project: ['src/**/*.ts', 'scripts/**/*.mjs'],
          },
          'packages/excluded': {
            project: ['src/**/*.ts'],
          },
        },
      }),
      'packages/unused-dep/package.json': json({
        name: '@fixture/unused-dep',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/unused-dep/tsconfig.json': baseTsconfig,
      'packages/unused-dep/src/index.ts': 'export const dep = 1;',
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
        dependencies: {
          '@fixture/unused-dep': 'workspace:*',
        },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/index.ts': 'export const app = 1;',
      'packages/app/src/limina-entry.ts': 'export const liminaEntry = 1;',
      'packages/app/src/limina-ignored.ts': 'export const liminaIgnored = 1;',
      'packages/app/src/knip-entry.ts': 'export const knipEntry = 1;',
      'packages/app/src/knip-ignored.ts': 'export const knipIgnored = 1;',
      'packages/app/scripts/orphan.mjs': 'export const orphan = 1;',
      'packages/lib/package.json': json({
        name: '@fixture/lib',
        private: true,
        exports: { '.': './src/index.ts' },
        dependencies: {
          '@fixture/unused-dep': 'workspace:*',
        },
      }),
      'packages/lib/tsconfig.json': baseTsconfig,
      'packages/lib/src/index.ts': 'export const lib = 1;',
      'packages/lib/src/dead.ts': 'export const dead = 1;',
      'packages/excluded/package.json': json({
        name: '@fixture/excluded',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/excluded/tsconfig.json': baseTsconfig,
      'packages/excluded/src/index.ts': 'export const excluded = 1;',
      'packages/excluded/src/dead.ts': 'export const excludedDead = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);

    const unusedModules = issues
      .filter((issue) => issue.code === 'LIMINA_SOURCE_UNUSED_MODULE')
      .map((issue) => issue.filePath)
      .sort((left, right) => left.localeCompare(right));
    const unusedDependencies = issues.filter(
      (issue) => issue.code === 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY',
    );

    // @fixture/unused-dep is ignored in both packages/app (exact key) and packages/lib (glob key) via rootDir/knip.json.
    expect(unusedDependencies).toEqual([]);
    // Custom project inputs do not grant Source governance over scripts/orphan.mjs.
    // packages/lib: Limina default project & entry still report src/dead.ts.
    // packages/excluded: excluded by regions.scope, never reported.
    expect(unusedModules).toEqual(
      [
        fixture.path('packages/app/src/knip-entry.ts'),
        fixture.path('packages/app/src/knip-ignored.ts'),
        fixture.path('packages/lib/src/dead.ts'),
      ].sort((left, right) => left.localeCompare(right)),
    );
  });

  it('keeps literal route names distinct from matching siblings in generated Knip inputs', async () => {
    const fixture = await createFixture({
      'package.json': json({
        name: '@fixture/routes',
        private: true,
        exports: { '.': './src/index.ts', './id': './dist/src/[id].js' },
      }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const index = 1;',
      'src/[id].ts': 'export const route = 1;',
      'src/i.ts': 'export const unused = 1;',
    });
    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);
    expect(issues.map(({ code, filePath }) => [code, filePath])).toEqual([
      ['LIMINA_SOURCE_UNUSED_MODULE', fixture.path('src/i.ts')],
    ]);
  });

  it('inherits rootDir/knip.json plugin configuration for apps without exports', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'packages/prettier-plugin/package.json': json({
        name: '@fixture/prettier-plugin',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/prettier-plugin/tsconfig.json': baseTsconfig,
      'packages/prettier-plugin/src/index.ts': 'export const plugin = {};',
      'packages/runtime-dep/package.json': json({
        name: '@fixture/runtime-dep',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/runtime-dep/tsconfig.json': baseTsconfig,
      'packages/runtime-dep/src/index.ts': 'export const runtime = 1;',
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        dependencies: {
          '@fixture/runtime-dep': 'workspace:*',
        },
        devDependencies: {
          '@fixture/prettier-plugin': 'workspace:*',
          prettier: '^3.0.0',
        },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/main.ts':
        "import { runtime } from '@fixture/runtime-dep'; export const value = runtime;",
      'packages/app/custom.prettierrc.json': json({
        plugins: ['@fixture/prettier-plugin'],
      }),
    });

    await mkdir(fixture.path('packages/app/node_modules/@fixture'), {
      recursive: true,
    });
    await symlink(
      fixture.path('packages/runtime-dep'),
      fixture.path('packages/app/node_modules/@fixture/runtime-dep'),
      'junction',
    );
    await symlink(
      fixture.path('packages/prettier-plugin'),
      fixture.path('packages/app/node_modules/@fixture/prettier-plugin'),
      'junction',
    );

    // Control without rootDir/knip.json: custom Prettier config path is unknown, so @fixture/prettier-plugin is reported unused.
    const withoutKnipJson: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        sourceIssues: withoutKnipJson,
      }),
    ).toBe(false);
    expect(withoutKnipJson).toMatchObject([
      {
        code: 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY',
        dependencyName: '@fixture/prettier-plugin',
      },
    ]);

    // With rootDir/knip.json configuring the Prettier plugin path, both @fixture/prettier-plugin (via plugin)
    // and @fixture/runtime-dep (via Limina virtual entry) are recognized as used.
    await fixture.write(
      'knip.json',
      json({
        workspaces: {
          'packages/app': {
            prettier: {
              config: ['custom.prettierrc.json'],
            },
          },
        },
      }),
    );

    const withKnipJson: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        sourceIssues: withKnipJson,
      }),
    ).toBe(true);
    expect(withKnipJson).toEqual([]);
  });

  it('respects explicit empty SourceKnipWorkspaceConfig fields over top-level single-package rootDir/knip.json', async () => {
    const fixture = await createFixture({
      'package.json': json({
        name: '@fixture/single',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'limina.config.mjs': `export default ${json({
        source: {
          knip: {
            root: {
              ignoreFiles: [],
            },
          },
        },
      })};`,
      'knip.json': json({
        entry: ['src/index.ts', 'src/knip-entry.ts'],
        ignoreFiles: ['src/dead.ts'],
        project: ['src/index.ts', 'src/knip-entry.ts', 'src/dead.ts'],
      }),
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const index = 1;',
      'src/knip-entry.ts': 'export const entry = 1;',
      'src/dead.ts': 'export const dead = 1;',
      'src/outside-knip-project.ts': 'export const skipped = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);

    // Tier 1 root.ignoreFiles: [] blocks knip.json's ignoreFiles (so src/dead.ts is reported).
    // Tier 2 knip.json entry keeps src/knip-entry.ts reachable, and knip.json project narrows out src/outside-knip-project.ts.
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'LIMINA_SOURCE_UNUSED_MODULE',
      filePath: fixture.path('src/dead.ts'),
    });
  });

  it('keeps top-level rootDir/knip.json ignoreIssues effective for single-package repos', async () => {
    const fixture = await createFixture({
      'package.json': json({
        name: '@fixture/single-ignore-issues',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({
        ignoreExportsUsedInFile: {
          enum: true,
          interface: true,
          type: true,
        },
        ignoreGlobalBinaries: true,
        ignoreIssues: {
          'src/suppressed.ts': ['files'],
        },
        includeEntryExports: true,
      }),
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const index = 1;',
      'src/suppressed.ts': 'export const suppressed = 1;',
      'src/dead.ts': 'export const dead = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);

    expect(
      issues
        .filter((issue) => issue.code === 'LIMINA_SOURCE_UNUSED_MODULE')
        .map((issue) => issue.filePath),
    ).toEqual([fixture.path('src/dead.ts')]);
  });

  it('respects rootDir/knip.json entry on an app package without exports instead of injecting a virtual entry', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({
        workspaces: {
          'packages/app': {
            entry: ['src/main.ts'],
          },
        },
      }),
      'packages/used-dep/package.json': json({
        name: '@fixture/used-dep',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/used-dep/tsconfig.json': baseTsconfig,
      'packages/used-dep/src/index.ts': 'export const used = 1;',
      'packages/dead-dep/package.json': json({
        name: '@fixture/dead-dep',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/dead-dep/tsconfig.json': baseTsconfig,
      'packages/dead-dep/src/index.ts': 'export const dead = 1;',
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        dependencies: {
          '@fixture/used-dep': 'workspace:*',
          '@fixture/dead-dep': 'workspace:*',
        },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/main.ts':
        "import { used } from '@fixture/used-dep'; export const main = used;",
      'packages/app/src/dead.ts':
        "import { dead } from '@fixture/dead-dep'; export const deadValue = dead;",
    });

    await mkdir(fixture.path('packages/app/node_modules/@fixture'), {
      recursive: true,
    });
    await symlink(
      fixture.path('packages/used-dep'),
      fixture.path('packages/app/node_modules/@fixture/used-dep'),
      'junction',
    );
    await symlink(
      fixture.path('packages/dead-dep'),
      fixture.path('packages/app/node_modules/@fixture/dead-dep'),
      'junction',
    );

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);

    expect(
      issues
        .filter((issue) => issue.code === 'LIMINA_SOURCE_UNUSED_MODULE')
        .map((issue) => issue.filePath),
    ).toEqual([fixture.path('packages/app/src/dead.ts')]);
    expect(
      issues
        .filter(
          (issue) => issue.code === 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY',
        )
        .map((issue) => issue.dependencyName),
    ).toEqual(['@fixture/dead-dep']);
  });

  it('ignores knip.json placed in child packages or ancestor directories outside config.rootDir', async () => {
    const outer = await createFixture({
      'knip.json': json({
        ignoreFiles: ['**/dead.ts'],
        workspaces: {
          'project/packages/app': {
            ignoreFiles: ['src/dead.ts'],
          },
        },
      }),
      'project/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'project/package.json': json({ name: '@fixture/root', private: true }),
      'project/limina.config.mjs': 'export default { source: { knip: true } };',
      'project/packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'project/packages/app/knip.json': json({
        ignoreFiles: ['src/dead.ts'],
      }),
      'project/packages/app/tsconfig.json': baseTsconfig,
      'project/packages/app/src/index.ts': 'export const app = 1;',
      'project/packages/app/src/dead.ts': 'export const dead = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    const config = await outer.load(outer.path('project/limina.config.mjs'));
    expect(await isRunSourceCheck(config, { sourceIssues: issues })).toBe(
      false,
    );
    expect(issues).toMatchObject([
      {
        code: 'LIMINA_SOURCE_UNUSED_MODULE',
        filePath: outer.path('project/packages/app/src/dead.ts'),
      },
    ]);
  });

  it('does not let rootDir/knip.json project globs report files outside activated regions', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': `export default ${json({
        regions: {
          scope: {
            exclude: [
              {
                include: ['packages/excluded'],
                kind: 'workspace-package',
                reason: 'Excluded package fixture',
              },
            ],
          },
        },
        source: { knip: true },
      })};`,
      'knip.json': json({
        workspaces: {
          'packages/app': {
            project: ['src/**/*.ts', '../excluded/src/**/*.ts'],
          },
        },
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/index.ts': 'export const app = 1;',
      'packages/excluded/package.json': json({
        name: '@fixture/excluded',
        private: true,
      }),
      'packages/excluded/src/hidden.ts': 'export const hidden = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(true);
    expect(issues).toEqual([]);
  });

  it('blocks top-level rootDir/knip.json ignoreDependencies when source.knip.root explicitly sets ignoreDependencies', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({
        name: '@fixture/root',
        private: true,
        exports: { '.': './src/index.ts' },
        dependencies: {
          '@fixture/unused-dep': 'workspace:*',
        },
      }),
      'limina.config.mjs': `export default ${json({
        source: {
          knip: {
            root: {
              ignoreDependencies: [],
            },
          },
        },
      })};`,
      'knip.json': json({
        ignoreDependencies: ['@fixture/unused-dep'],
        workspaces: {
          '.': {
            ignoreDependencies: ['@fixture/unused-dep'],
          },
        },
      }),
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const root = 1;',
      'packages/unused-dep/package.json': json({
        name: '@fixture/unused-dep',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/unused-dep/tsconfig.json': baseTsconfig,
      'packages/unused-dep/src/index.ts': 'export const dep = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);
    expect(issues).toMatchObject([
      {
        code: 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY',
        dependencyName: '@fixture/unused-dep',
      },
    ]);
  });

  it('invalidates cached Knip verdicts when rootDir/knip.json changes between runs', async () => {
    const fixture = await createFixture({
      'package.json': json({
        name: '@fixture/single-cache',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({
        ignoreFiles: ['src/dead.ts'],
      }),
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const index = 1;',
      'src/dead.ts': 'export const dead = 1;',
    });

    const firstIssues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        sourceIssues: firstIssues,
      }),
    ).toBe(true);
    expect(firstIssues).toEqual([]);

    await fixture.write('knip.json', json({}));

    const secondIssues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        sourceIssues: secondIssues,
      }),
    ).toBe(false);
    expect(secondIssues).toMatchObject([
      {
        code: 'LIMINA_SOURCE_UNUSED_MODULE',
        filePath: fixture.path('src/dead.ts'),
      },
    ]);
  });

  it('invalidates cached Knip verdicts for line terminators in JavaScript entry names', async () => {
    const entry =
      process.platform === 'win32'
        ? 'scripts/a\u{2029}b.js'
        : 'scripts/a\nb.js';
    const fixture = await createFixture({
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({ entry: ['src/index.ts', 'scripts/*.js'] }),
      'tsconfig.json': baseTsconfig,
      'src/index.ts': 'export const index = 1;',
      'src/lib.ts': 'export const lib = 1;',
      [entry]: 'import "../src/lib.ts";',
    });
    const config = await fixture.load();
    expect(await isRunSourceCheck(config)).toBe(true);

    await fixture.write(entry, 'export {};');
    const issues: SourceCheckIssue[] = [];
    expect(await isRunSourceCheck(config, { sourceIssues: issues })).toBe(
      false,
    );
    expect(issues).toMatchObject([
      {
        code: 'LIMINA_SOURCE_UNUSED_MODULE',
        filePath: fixture.path('src/lib.ts'),
      },
    ]);
  });

  it('keeps excluded workspaces isolated even when ignoreWorkspaces is explicitly empty', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n  - examples/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': `export default ${json({
        regions: {
          scope: {
            exclude: [
              {
                include: ['examples/*'],
                kind: 'workspace-package',
                reason: 'Excluded example app fixture',
              },
            ],
          },
        },
        source: { knip: true },
      })};`,
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/index.ts': 'export const app = 1;',
      'examples/demo/package.json': json({
        name: '@fixture/demo',
        private: true,
        dependencies: {
          '@fixture/app': 'workspace:*',
        },
        devDependencies: {
          vite: '^6.0.0',
        },
      }),
      'examples/demo/vite.config.mjs':
        "throw new Error('excluded example vite config must not run by default');",
    });

    // Default behavior (no ignoreWorkspaces in rootDir/knip.json): Limina ignores excluded regions so Knip never loads examples/demo/vite.config.mjs.
    const defaultIssues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        sourceIssues: defaultIssues,
      }),
    ).toBe(true);
    expect(defaultIssues).toEqual([]);

    // An explicit empty filter must not enable sibling execution.
    await fixture.write('knip.json', json({ ignoreWorkspaces: [] }));
    await expect(
      isRunSourceCheck(await fixture.load(), {
        sourceIssues: [],
      }),
    ).resolves.toBe(true);
  });

  it('respects rootDir/knip.json ignoreWorkspaces over active workspaces while keeping workspace package names and prod-only patterns', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({
        ignoreWorkspaces: ['packages/ignored', 'packages/prod-only!'],
      }),
      'packages/ignored/package.json': json({
        name: '@fixture/ignored',
        private: true,
        exports: { '.': './src/index.ts' },
        dependencies: {
          '@fixture/app': 'workspace:*',
        },
      }),
      'packages/ignored/tsconfig.json': baseTsconfig,
      'packages/ignored/src/index.ts': 'export const ignored = 1;',
      'packages/ignored/src/dead.ts': 'export const deadIgnored = 1;',
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
        dependencies: {
          '@fixture/ignored': 'workspace:*',
        },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/index.ts': 'export const app = 1;',
      'packages/app/src/dead.ts': 'export const deadApp = 1;',
      'packages/prod-only/package.json': json({
        name: '@fixture/prod-only',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/prod-only/tsconfig.json': baseTsconfig,
      'packages/prod-only/src/index.ts': 'export const prodOnly = 1;',
      'packages/prod-only/src/dead.ts': 'export const deadProdOnly = 1;',
    });

    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), { sourceIssues: issues }),
    ).toBe(false);

    // packages/ignored is skipped by knip.json#ignoreWorkspaces (0 issues on itself),
    // yet packages/app still sees @fixture/ignored as an unused workspace dependency,
    // and packages/prod-only! is not ignored in non-production mode.
    expect(
      issues
        .filter((issue) => issue.code === 'LIMINA_SOURCE_UNUSED_MODULE')
        .map((issue) => issue.filePath)
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(
      [
        fixture.path('packages/app/src/dead.ts'),
        fixture.path('packages/prod-only/src/dead.ts'),
      ].sort((left, right) => left.localeCompare(right)),
    );
    expect(
      issues
        .filter(
          (issue) => issue.code === 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY',
        )
        .map((issue) => ({
          dependencyName: issue.dependencyName,
          ownerName: issue.ownerName,
        })),
    ).toEqual([
      {
        dependencyName: '@fixture/ignored',
        ownerName: '@fixture/app',
      },
    ]);
  });

  it('skips running Knip when rootDir/knip.json ignoreWorkspaces excludes all active workspaces with work', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': json({ name: '@fixture/root', private: true }),
      'limina.config.mjs': 'export default { source: { knip: true } };',
      'knip.json': json({
        ignoreWorkspaces: ['packages/*'],
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
        exports: { '.': './src/index.ts' },
      }),
      'packages/app/tsconfig.json': baseTsconfig,
      'packages/app/src/index.ts': 'export const app = 1;',
      'packages/app/src/dead.ts': 'export const dead = 1;',
    });

    const knipRunner = vi.fn(async () => '{"issues":[]}');
    const issues: SourceCheckIssue[] = [];
    expect(
      await isRunSourceCheck(await fixture.load(), {
        knipRunner,
        sourceIssues: issues,
      }),
    ).toBe(true);
    expect(knipRunner).not.toHaveBeenCalled();
    expect(issues).toEqual([]);
  });

  it.each([
    {
      label: 'malformed JSON',
      setup: async (filePath: string) => {
        await writeFile(filePath, '{ invalid json');
      },
      expectedReason: 'not valid JSON',
    },
    {
      label: 'non-object root value',
      setup: async (filePath: string) => {
        await writeFile(filePath, '["not-an-object"]');
      },
      expectedReason: 'top-level JSON object',
    },
    {
      label: 'non-object workspaces field',
      setup: async (filePath: string) => {
        await writeFile(filePath, json({ workspaces: ['packages/*'] }));
      },
      expectedReason: 'workspaces in root knip.json must be a plain object',
    },
    {
      label: 'non-object workspace entry',
      setup: async (filePath: string) => {
        await writeFile(
          filePath,
          json({ workspaces: { 'packages/app': true } }),
        );
      },
      expectedReason: 'each workspace entry in root knip.json',
    },
    {
      label: 'non-array ignoreWorkspaces field',
      setup: async (filePath: string) => {
        await writeFile(filePath, json({ ignoreWorkspaces: 'packages/app' }));
      },
      expectedReason:
        'ignoreWorkspaces in root knip.json must be an array of strings',
    },
    {
      label: 'non-string ignoreWorkspaces entry',
      setup: async (filePath: string) => {
        await writeFile(filePath, json({ ignoreWorkspaces: [123] }));
      },
      expectedReason:
        'ignoreWorkspaces entries in root knip.json must be strings',
    },
    {
      label: 'directory at knip.json',
      setup: async (filePath: string) => {
        await mkdir(filePath);
      },
      expectedReason: 'must be a regular file',
    },
    {
      label: 'dangling symlink at knip.json',
      setup: async (filePath: string) => {
        await symlink(`${filePath}.missing-target`, filePath);
      },
      expectedReason: 'dangling symlink',
    },
  ])(
    'reports LIMINA_SOURCE_KNIP_CONFIG_INVALID without running Knip for $label',
    async ({ setup, expectedReason }) => {
      const fixture = await createFixture({
        'package.json': json({
          name: '@fixture/single',
          private: true,
          exports: { '.': './src/index.ts' },
        }),
        'limina.config.mjs': 'export default { source: { knip: true } };',
        'tsconfig.json': baseTsconfig,
        'src/index.ts': 'export const value = 1;',
      });

      const knipJsonPath = fixture.path('knip.json');
      await rm(knipJsonPath, { force: true, recursive: true });
      await setup(knipJsonPath);

      const knipRunner = vi.fn(async () => '{"issues":[]}');
      const issues: SourceCheckIssue[] = [];
      expect(
        await isRunSourceCheck(await fixture.load(), {
          knipRunner,
          sourceIssues: issues,
        }),
      ).toBe(false);
      expect(knipRunner).not.toHaveBeenCalled();
      expect(issues).toMatchObject([
        {
          code: 'LIMINA_SOURCE_KNIP_CONFIG_INVALID',
          facts: {
            kind: 'root-config',
          },
        },
      ]);
      expect(issues[0]?.reason).toContain(expectedReason);
    },
  );
});
