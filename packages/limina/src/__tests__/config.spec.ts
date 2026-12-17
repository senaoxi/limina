import {
  defineConfig,
  getActiveCheckers,
  isSourceKnipEnabled,
  type LiminaConfig,
  loadConfig,
  type SourceKnipCheckConfig,
  validateLiminaConfig,
} from '#config/runner';
import { prepareGeneratedTsconfigGraph } from '#core/build-graph/runner';
import { collectGraphProjectRoutes } from '#core/tsconfig/actions';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import {
  stringifyConfig,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { toPortablePath, toPortableRelativePaths } from './helpers/path';

async function writeWorkspaceMetadata(rootDirectory: string): Promise<void> {
  await writeText(
    path.join(rootDirectory, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\n',
  );
  await writeText(
    path.join(rootDirectory, 'package.json'),
    JSON.stringify({
      name: 'root',
      private: true,
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/app/package.json'),
    JSON.stringify({
      name: 'app',
      private: true,
    }),
  );
}

async function withTemporaryDirectory<T>(
  run: (rootDirectory: string) => Promise<T>,
  prefix = 'limina-config-',
): Promise<T> {
  const rootDirectory = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

async function withConfigWorkspace<T>(
  files: Record<string, string>,
  run: (rootDirectory: string) => Promise<T>,
  options?: { workspace?: 'empty' | 'metadata' | 'none' },
): Promise<T> {
  return withTemporaryDirectory(async (rootDirectory) => {
    const workspace = options?.workspace ?? 'empty';
    if (workspace === 'metadata') {
      await writeWorkspaceMetadata(rootDirectory);
    } else if (workspace === 'empty') {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages: []\n',
      );
      await writeText(path.join(rootDirectory, 'package.json'), '{}');
    }
    await writeFiles(rootDirectory, files);
    return run(rootDirectory);
  });
}

async function expectInvalidLoadedConfig(
  configSource: string,
  expectedError: string | RegExp,
  options?: { workspace?: 'empty' | 'metadata' | 'none' },
): Promise<void> {
  await withConfigWorkspace(
    { 'limina.config.mjs': configSource },
    async (rootDirectory) => {
      await expect(loadConfig({ cwd: rootDirectory })).rejects.toThrow(
        expectedError,
      );
    },
    options,
  );
}

describe('defineConfig', () => {
  it('returns the explicit user config unchanged', () => {
    const config = defineConfig({
      regions: {
        scope: { extendNestedPackageScopes: true },
        checkers: {
          tsc: {
            include: ['tsconfig.custom.json'],
          },
        },
        source: {
          include: ['src/**/*.ts'],
          exclude: ['dist'],
        },
      },
      source: {
        importAuthority: {
          allow: {
            '@example/core': [
              {
                include: ['templates/**'],
                workspaceRootDependencies: ['react'],
                reason:
                  'Template files declare dependencies in generated apps.',
              },
            ],
          },
        },
        knip: {
          workspaces: {
            '@example/core': {
              entry: [
                {
                  files: ['packages/core/src/**/*.spec.ts'],
                  reason: 'Vitest loads test modules directly.',
                },
              ],
              ignoreDependencies: [
                {
                  dep: '@example/generated',
                  reason: 'Loaded by generated code.',
                },
              ],
              ignoreFiles: [
                {
                  file: 'packages/core/src/generated/runtime.ts',
                  reason: 'Loaded by a framework runtime.',
                },
              ],
            },
          },
        },
        rules: [
          {
            from: 'packages/web/tsconfig.json',
            deny: [{ dep: 'node:fs', reason: 'Browser entry.' }],
          },
        ],
      },
      package: {
        entries: [
          {
            attw: {
              ignoreRules: ['false-cjs'],
              level: 'warn',
              profile: 'esm-only',
            },
            boundary: {
              ignoredExternalPackages: ['@example/allowed'],
            },
            checks: ['publint', 'attw', 'boundary'],
            name: '@example/core',
            outDir: 'packages/core/dist',
            publint: {
              level: 'warning',
              strict: true,
            },
          },
        ],
      },
      graph: {
        rules: [
          {
            from: 'packages/web/tsconfig.json',
            deny: {
              refs: [
                {
                  path: 'packages/server/tsconfig.json',
                  reason: 'Browser entry.',
                },
              ],
            },
          },
        ],
      },
      release: {
        contentHash: {
          baselineTag: 'next',
          builtinIgnore: false,
          ignore: ['client/**'],
        },
        npmPackageJsonLint: {
          rules: {
            'prefer-property-order': 'off',
            'require-license': 'error',
          },
        },
      },
      pipelines: {
        package: ['package:check'],
        typecheck: ['graph:check'],
      },
      concurrency: {
        checkerBuild: 'auto',
        checkerTypecheck: 2,
        packageEntries: 'auto',
        releaseEntries: 2,
        tasks: 'auto',
      },
    });

    expect(config.regions?.scope?.extendNestedPackageScopes).toBe(true);
    expect(config.regions?.checkers?.tsc?.include).toEqual([
      'tsconfig.custom.json',
    ]);
    expect(config.regions?.source?.include).toEqual(['src/**/*.ts']);
    expect(config.regions?.source?.exclude).toEqual(['dist']);
    expect(config.pipelines?.package).toEqual(['package:check']);
    expect(config.package?.entries?.[0]?.checks).toEqual([
      'publint',
      'attw',
      'boundary',
    ]);
    expect(
      config.source?.knip && typeof config.source.knip === 'object'
        ? config.source.knip.workspaces?.['@example/core']
        : undefined,
    ).toMatchObject({
      entry: [
        {
          files: ['packages/core/src/**/*.spec.ts'],
        },
      ],
      ignoreDependencies: [
        {
          dep: '@example/generated',
        },
      ],
      ignoreFiles: [
        {
          file: 'packages/core/src/generated/runtime.ts',
        },
      ],
    });
    expect(
      config.source?.importAuthority?.allow?.['@example/core']?.[0],
    ).toMatchObject({
      include: ['templates/**'],
      workspaceRootDependencies: ['react'],
    });
    expect(config.package?.entries?.[0]?.attw).toMatchObject({
      ignoreRules: ['false-cjs'],
      level: 'warn',
    });
    expect(config.package?.entries?.[0]?.publint).toMatchObject({
      level: 'warning',
      strict: true,
    });
    expect(config.source?.rules?.[0]?.deny).toEqual([
      { dep: 'node:fs', reason: 'Browser entry.' },
    ]);
    expect(config.graph?.rules?.[0]?.deny?.refs).toEqual([
      { path: 'packages/server/tsconfig.json', reason: 'Browser entry.' },
    ]);
    expect(config.release?.contentHash?.baselineTag).toBe('next');
    expect(config.release?.contentHash?.builtinIgnore).toBe(false);
    expect(config.release?.contentHash?.ignore).toEqual(['client/**']);
    expect(config.release?.npmPackageJsonLint).toMatchObject({
      rules: {
        'prefer-property-order': 'off',
        'require-license': 'error',
      },
    });
    expect(config.concurrency?.checkerTypecheck).toBe(2);
    expect(config.concurrency?.tasks).toBe('auto');
  });

  it('resolves built-in checker defaults', () => {
    const activeCheckers = getActiveCheckers({
      regions: {
        checkers: {
          tsc: {
            include: ['tsconfig.json'],
          },
        },
      },
    });

    expect(activeCheckers).toHaveLength(1);
    expect(activeCheckers[0]).toMatchObject({
      extensions: [
        '.d.cts',
        '.d.mts',
        '.d.ts',
        '.json',
        '.cts',
        '.mts',
        '.tsx',
        '.ts',
      ],
      name: 'tsc',
      include: ['tsconfig.json'],
    });
  });

  it('accepts tsgo as a build checker identity', async () => {
    await withConfigWorkspace(
      {
        'tsconfig.build.json': JSON.stringify({
          files: [],
          references: [{ path: './packages/app/tsconfig.lib.dts.json' }],
        }),
        'packages/app/tsconfig.lib.dts.json': JSON.stringify({
          extends: './tsconfig.lib.json',
          references: [],
        }),
        'packages/app/tsconfig.lib.json': JSON.stringify({
          files: ['src/index.ts'],
        }),
        'packages/app/tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
        'packages/app/src/index.ts': 'export const value = 1;\n',
      },
      async (rootDirectory) => {
        const config = withFixtureGovernanceRoot({
          configPath: path.join(rootDirectory, 'limina.config.mjs'),
          rootDir: rootDirectory,
          regions: {
            checkers: { tsgo: { include: ['packages/app/tsconfig.json'] } },
          },
        });
        const activeCheckers = getActiveCheckers(config);
        const generatedGraph = await prepareGeneratedTsconfigGraph(config, {
          artifactNamespace: createLiminaArtifactNamespace({
            generation: 0,
            rootDir: config.rootDir,
          }),
        });
        const graphRoutes = collectGraphProjectRoutes(config, generatedGraph);

        expect(activeCheckers).toEqual([
          {
            exclude: [],
            extensions: [
              '.d.cts',
              '.d.mts',
              '.d.ts',
              '.json',
              '.cts',
              '.mts',
              '.tsx',
              '.ts',
            ],
            include: ['packages/app/tsconfig.json'],
            name: 'tsgo',
          },
        ]);
        expect(graphRoutes.problems).toEqual([]);
        expect(graphRoutes.routes).toHaveLength(1);
        expect(graphRoutes.routes[0]?.checkerName).toBe('tsgo');
        expect(
          toPortableRelativePaths(
            rootDirectory,
            graphRoutes.routes[0]?.projectPaths ?? [],
          ),
        ).toEqual([
          '.limina/tsconfig/checkers/tsgo/projects/packages/app/tsconfig.lib.dts.json',
        ]);
      },
      { workspace: 'metadata' },
    );
  });

  it('resolves Vue checker extensions from the checker API', async () => {
    await withConfigWorkspace(
      {
        'tsconfig.vue.build.json': JSON.stringify({
          files: [],
          vueCompilerOptions: { extensions: ['.vue', '.md'] },
        }),
      },
      async (rootDirectory) => {
        const config = withFixtureGovernanceRoot({
          configPath: path.join(rootDirectory, 'limina.config.mjs'),
          rootDir: rootDirectory,
          regions: {
            checkers: { 'vue-tsc': { include: ['tsconfig.vue.json'] } },
          },
        });
        expect(getActiveCheckers(config)[0]?.extensions).toEqual([
          '.d.cts',
          '.d.mts',
          '.d.ts',
          '.json',
          '.cts',
          '.mts',
          '.tsx',
          '.vue',
          '.ts',
        ]);
      },
      { workspace: 'none' },
    );
  });

  it('returns config factories unchanged', async () => {
    const config = defineConfig(async ({ mode }) => ({
      regions: {
        checkers: {
          tsc: {
            include: [`tsconfig.${mode}.json`],
          },
        },
      },
    }));

    await expect(config({ command: 'graph', mode: 'ci' })).resolves.toEqual({
      regions: {
        checkers: {
          tsc: {
            include: ['tsconfig.ci.json'],
          },
        },
      },
    });
  });
});

describe('source.knip configuration contract', () => {
  const validConfigs: {
    name: string;
    value: boolean | SourceKnipCheckConfig | undefined;
  }[] = [
    { name: 'omitted', value: undefined },
    { name: 'false', value: false },
    { name: 'true', value: true },
    { name: 'empty workspaces', value: { workspaces: {} } },
    {
      name: 'workspace rules',
      value: {
        workspaces: {
          '@example/app': {
            entry: [
              {
                files: ['src/**/*.spec.ts'],
                reason: 'Tests are loaded directly.',
              },
            ],
          },
        },
      },
    },
  ];

  it.each(validConfigs)('accepts $name', ({ value }) => {
    expect(() =>
      validateLiminaConfig(
        value === undefined ? {} : { source: { knip: value } },
      ),
    ).not.toThrow();
  });

  it.each([
    {
      name: 'missing workspaces',
      value: {},
      error:
        'source.knip must declare root or workspaces when using object form',
    },
    {
      name: 'null',
      value: null,
      error:
        'source.knip must be true, false, or an object containing root or workspaces',
    },
    {
      name: 'array',
      value: [],
      error:
        'source.knip must be true, false, or an object containing root or workspaces',
    },
    {
      name: 'string',
      value: 'true',
      error:
        'source.knip must be true, false, or an object containing root or workspaces',
    },
    {
      name: 'number',
      value: 1,
      error:
        'source.knip must be true, false, or an object containing root or workspaces',
    },
    {
      name: 'undefined workspaces',
      value: { workspaces: undefined },
      error: 'explicit undefined is not supported',
    },
    {
      name: 'array workspaces',
      value: { workspaces: [] },
      error:
        'source.knip.workspaces must be an object keyed by workspace package name',
    },
    {
      name: 'unknown field',
      value: { unknown: true },
      error: 'unknown source.knip config field',
    },
    {
      name: 'unknown field alongside workspaces',
      value: { workspaces: {}, unknown: true },
      error: 'unknown source.knip config field',
    },
  ])('rejects $name', ({ value, error }) => {
    expect(() =>
      validateLiminaConfig({ source: { knip: value } } as never),
    ).toThrow(error);
  });

  it('uses one helper for the four enablement states', () => {
    expect(isSourceKnipEnabled({})).toBe(false);
    expect(isSourceKnipEnabled({ source: { knip: false } })).toBe(false);
    expect(isSourceKnipEnabled({ source: { knip: true } })).toBe(true);
    expect(isSourceKnipEnabled({ source: { knip: { workspaces: {} } } })).toBe(
      true,
    );
  });

  it('enables a schema-valid object with a custom toStringTag', () => {
    const knip: SourceKnipCheckConfig = { workspaces: {} };
    Object.defineProperty(knip, Symbol.toStringTag, {
      configurable: true,
      value: 'CustomKnip',
    });

    expect(() => validateLiminaConfig({ source: { knip } })).not.toThrow();
    expect(isSourceKnipEnabled({ source: { knip } })).toBe(true);
  });
});

describe('loadConfig', () => {
  it('rejects unknown source boundary config fields under regions.source', async () => {
    await expectInvalidLoadedConfig(
      'export default { regions: { source: { tsconfigOwnership: { ignore: [] } } } };\n',
      'unknown source boundary config field',
    );
  });

  it.each([
    {
      error: /regions\.source\.include must be a non-empty string array/u,
      name: 'empty include',
      source: { include: [] },
    },
    {
      error: /regions\.source\.exclude must be a non-empty string array/u,
      name: 'empty exclude',
      source: { exclude: [] },
    },
    {
      error: /regions\.source\.include entries must be non-empty strings/u,
      name: 'empty include entry',
      source: { include: [''] },
    },
    {
      error: /regions\.source\.exclude entries must be non-empty strings/u,
      name: 'empty exclude entry',
      source: { exclude: [''] },
    },
    {
      error: /regions\.source\.include may contain "\.\.\." at most once/u,
      name: 'duplicate include default token',
      source: { include: ['...', '...'] },
    },
    {
      error: /regions\.source\.exclude may contain "\.\.\." at most once/u,
      name: 'duplicate exclude default token',
      source: { exclude: ['...', '...'] },
    },
  ])(
    'rejects invalid source boundary config: $name',
    async ({ error, source }) => {
      await expectInvalidLoadedConfig(
        `export default ${stringifyConfig({ regions: { source } })}`,
        error,
      );
    },
  );

  it('accepts source default tokens and embedded default-like glob segments', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs': `export default ${stringifyConfig({
          regions: {
            source: {
              exclude: ['...', 'generated/.../**'],
              include: ['...', 'src/.../*.ts'],
            },
          },
        })}`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(config.regions?.source?.include).toEqual([
          '...',
          'src/.../*.ts',
        ]);
        expect(config.regions?.source?.exclude).toEqual([
          '...',
          'generated/.../**',
        ]);
      },
    );
  });

  it('rejects unknown top-level source config fields', async () => {
    await expectInvalidLoadedConfig(
      'export default { source: { tsconfigOwnership: { ignore: [] } } };\n',
      'unknown source config field',
    );
  });

  it.each([
    {
      error: /source\.runtimeModules must be a string array/u,
      name: 'non-array runtimeModules',
      runtimeModules: 'vscode',
    },
    {
      error: /source\.runtimeModules entries must be non-empty strings/u,
      name: 'empty string entry',
      runtimeModules: [''],
    },
    {
      error: /source\.runtimeModules entries must be non-empty strings/u,
      name: 'non-string entry',
      runtimeModules: [123],
    },
    {
      error: /source\.runtimeModules may contain "\.\.\." at most once/u,
      name: 'duplicate default token',
      runtimeModules: ['...', '...'],
    },
    {
      error:
        /source\.runtimeModules entries must use positive module specifier patterns/u,
      name: 'negated pattern',
      runtimeModules: ['!node:fs'],
    },
    {
      error:
        /source\.runtimeModules entries must be bare or protocol module specifier patterns/u,
      name: 'relative path pattern',
      runtimeModules: ['./local'],
    },
    {
      error:
        /source\.runtimeModules entries must be bare or protocol module specifier patterns/u,
      name: 'package import pattern',
      runtimeModules: ['#internal'],
    },
    {
      error:
        /source\.runtimeModules entries must be bare or protocol module specifier patterns/u,
      name: 'absolute path pattern',
      runtimeModules: ['/abs/module'],
    },
    {
      error:
        /source\.runtimeModules entries must be bare or protocol module specifier patterns/u,
      name: 'URL specifier pattern',
      runtimeModules: ['https://example.com/*'],
    },
    {
      error:
        /source\.runtimeModules entries must not use wildcard-only patterns that match all packages/u,
      name: 'wildcard-only star',
      runtimeModules: ['*'],
    },
    {
      error:
        /source\.runtimeModules entries must not use wildcard-only patterns that match all packages/u,
      name: 'wildcard-only globstar',
      runtimeModules: ['**/*'],
    },
  ])(
    'rejects invalid source runtimeModules config: $name',
    async ({ error, runtimeModules }) => {
      await expectInvalidLoadedConfig(
        `export default ${stringifyConfig({ source: { runtimeModules } })}`,
        error,
      );
    },
  );

  it.each([
    { name: 'explicit empty list', runtimeModules: [] },
    { name: 'default token only', runtimeModules: ['...'] },
    {
      name: 'default token with exact and glob patterns',
      runtimeModules: ['...', 'vscode', 'cloudflare:*', '@host/*'],
    },
    {
      name: 'explicit protocol glob replacing defaults',
      runtimeModules: ['node:*'],
    },
  ])(
    'loads valid source runtimeModules config: $name',
    async ({ runtimeModules }) => {
      await withConfigWorkspace(
        {
          'limina.config.mjs': `export default ${stringifyConfig({
            source: { runtimeModules },
          })}`,
        },
        async (rootDirectory) => {
          const config = await loadConfig({ cwd: rootDirectory });
          expect(config.source?.runtimeModules).toEqual(runtimeModules);
        },
      );
    },
  );

  it('loads owner-keyed source import authority config', async () => {
    await withConfigWorkspace(
      {
        'package.json': stringifyConfig({
          dependencies: { zod: '^1.0.0' },
          name: 'root',
          private: true,
        }),
        'limina.config.mjs': `export default {source: { importAuthority: { allow: { "@example/app": [{ include: ["test/**/*.ts"], workspaceRootDependencies: ["zod"], reason: "The root manifest declares shared test fixtures." }] } } }};\n`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(
          config.source?.importAuthority?.allow?.['@example/app']?.[0],
        ).toMatchObject({
          include: ['test/**/*.ts'],
          workspaceRootDependencies: ['zod'],
        });
      },
    );
  });

  it('loads region extension and explicit region exclusions', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs': `export default {regions: {scope: {
          extendNestedPackageScopes: true,
          exclude: [
            { include: ['packages/legacy'], kind: 'workspace-package', reason: 'Legacy package.' },
            { include: ['packages/app/fixtures/parser'], kind: 'package-scope', reason: 'Parser fixture.' },
          ],
        }}};\n`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(config.regions?.scope?.extendNestedPackageScopes).toBe(true);
        expect(config.regions?.scope?.exclude?.[0]?.include).toEqual([
          'packages/legacy',
        ]);
        expect(config.regions?.scope?.exclude?.[0]?.kind).toBe(
          'workspace-package',
        );
        expect(
          config.regions?.scope?.exclude?.map((entry) => entry.kind),
        ).toEqual(['workspace-package', 'package-scope']);
        expect(config.regions?.scope?.exclude?.[0]?.reason).toBe(
          'Legacy package.',
        );
      },
      { workspace: 'metadata' },
    );
  });

  it('treats nested package scope extension as disabled when omitted', async () => {
    await withConfigWorkspace(
      { 'limina.config.mjs': 'export default {regions: {scope: {}}};\n' },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(config.regions?.scope?.extendNestedPackageScopes ?? false).toBe(
          false,
        );
        expect(config.regions?.scope?.exclude ?? []).toEqual([]);
      },
      { workspace: 'metadata' },
    );
  });

  it('accepts an explicitly empty region exclusion list', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs':
          'export default {regions: {scope: { exclude: [] }}};\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(config.regions?.scope?.exclude).toEqual([]);
      },
      { workspace: 'metadata' },
    );
  });

  it.each([
    {
      config:
        "export default {regions: {scope: { extendNestedPackageScopes: 'yes' }}};\n",
      expected: 'regions.scope.extendNestedPackageScopes must be a boolean',
      name: 'rejects non-boolean nested package scope extension config',
    },
    {
      config: 'export default {regions: {scope: { nestedPackages: true }}};\n',
      expected: 'unknown regions.scope config field',
      name: 'rejects unknown region config fields',
    },
    {
      config:
        "export default {regions: {scope: { exclude: [{ kind: 'package-scope', include: ['packages/app/test/fixtures/**'] }] }}};\n",
      expected: 'reason must be a non-empty string',
      name: 'rejects region boundary exclusions without a reason',
    },
  ])('$name', async ({ config, expected }) => {
    await expectInvalidLoadedConfig(config, expected, {
      workspace: 'metadata',
    });
  });

  it.each([
    {
      entry: `{ kind: 'workspace-package', include: [], reason: 'Checked separately.' }`,
      expected:
        'regions.scope.exclude.include must be a non-empty string array',
      name: 'empty include',
    },
    {
      entry: `{ kind: 'workspace-package', include: ['packages/app/vendor'], reason: '' }`,
      expected: 'reason must be a non-empty string',
      name: 'empty reason',
    },
    {
      entry: `{ kind: 'workspace-package', include: ['packages/app/vendor'], reason: 'Checked separately.', unexpected: true }`,
      expected: 'unknown regions.scope.exclude entry field',
      name: 'unknown exclude field',
    },
    {
      entry: `{ include: ['packages/app/vendor'], reason: 'Checked separately.' }`,
      expected: 'regions.scope.exclude[0].kind is required',
      name: 'missing kind',
    },
    {
      entry: `{ kind: 'unknown', include: ['packages/app/vendor'], reason: 'Checked separately.' }`,
      expected: 'regions.scope.exclude[0].kind must be one of',
      name: 'unknown kind',
    },
    {
      entry: `{ kind: 'pnpm-workspace', include: ['packages/app/vendor'], reason: 'Checked separately.' }`,
      expected: 'regions.scope.exclude[0].kind must be one of',
      name: 'removed pnpm workspace kind',
    },
    {
      entry: `{ kind: 1, include: ['packages/app/vendor'], reason: 'Checked separately.' }`,
      expected: 'regions.scope.exclude[0].kind must be one of',
      name: 'non-string kind',
    },
  ])(
    'rejects invalid region exclusions: $name',
    async ({ entry, expected }) => {
      await expectInvalidLoadedConfig(
        `export default {regions: {scope: { exclude: [${entry}] }}};\n`,
        expected,
        { workspace: 'metadata' },
      );
    },
  );

  it.each(['js', 'mjs', 'ts'])(
    'rejects the removed pnpm-workspace region kind during %s config validation',
    async (extension) => {
      await withConfigWorkspace(
        {
          'package.json': JSON.stringify({
            name: 'root',
            private: true,
            type: 'module',
          }),
          [`limina.config.${extension}`]:
            "export default {regions: {scope: { exclude: [{ kind: 'pnpm-workspace', include: ['packages/app'], reason: 'removed' }] }}};\n",
        },
        async (rootDirectory) => {
          const configPath = path.join(
            rootDirectory,
            `limina.config.${extension}`,
          );
          await expect(
            loadConfig({ configPath, cwd: rootDirectory }),
          ).rejects.toMatchObject({ name: 'ConfigurationError' });
        },
        { workspace: 'metadata' },
      );
    },
  );

  it.each([
    {
      config:
        'allow: [{ files: ["packages/app/test/**/*.ts"], packages: ["zod"], reason: "legacy" }]',
      expected: 'allow must be an object keyed by source owner identity',
      name: 'allow array',
    },
    {
      config:
        'allow: { "": [{ workspaceRootDependencies: ["zod"], reason: "empty key" }] }',
      expected: 'allow keys must be non-empty source owner identities',
      name: 'empty owner key',
    },
    {
      config:
        'allow: { "@example/app": { workspaceRootDependencies: ["zod"], reason: "not an array" } }',
      expected: 'allow owner entries must be arrays of grants',
      name: 'non-array grant list',
    },
    {
      config: 'allow: { "@example/app": ["not an object"] }',
      expected:
        'importAuthority allow grants must be objects with workspaceRootDependencies and reason fields',
      name: 'non-object grant',
    },
    {
      config: 'allow: { "@example/app": [{ reason: "missing dependencies" }] }',
      expected: 'workspaceRootDependencies must be a non-empty string array',
      name: 'missing workspaceRootDependencies',
    },
    {
      config:
        'allow: { "@example/app": [{ workspaceRootDependencies: [], reason: "empty dependencies" }] }',
      expected: 'workspaceRootDependencies must be a non-empty string array',
      name: 'empty workspaceRootDependencies',
    },
    {
      config:
        'allow: { "@example/app": [{ workspaceRootDependencies: [""], reason: "empty dependency" }] }',
      expected: 'workspaceRootDependencies entries must be non-empty strings',
      name: 'empty workspaceRootDependencies entry',
    },
    {
      config:
        'allow: { "@example/app": [{ workspaceRootDependencies: ["zod"] }] }',
      expected: 'reason must be a non-empty string',
      name: 'missing reason',
    },
    {
      config:
        'allow: { "@example/app": [{ workspaceRootDependencies: ["zod"], reason: "" }] }',
      expected: 'reason must be a non-empty string',
      name: 'empty reason',
    },
    {
      config:
        'allow: { "@example/app": [{ include: [], workspaceRootDependencies: ["zod"], reason: "empty include" }] }',
      expected: 'include must be a non-empty string array',
      name: 'empty include',
    },
    {
      config:
        'allow: { "@example/app": [{ include: [""], workspaceRootDependencies: ["zod"], reason: "empty include entry" }] }',
      expected: 'include entries must be non-empty strings',
      name: 'empty include entry',
    },
    {
      config:
        'allow: { "@example/app": [{ include: ["/test/**/*.ts"], workspaceRootDependencies: ["zod"], reason: "absolute include" }] }',
      expected:
        'source.importAuthority allow include entries must be config.rootDir-relative paths',
      name: 'absolute include',
    },
    {
      config:
        'allow: { "@example/app": [{ files: ["packages/app/test/**/*.ts"], workspaceRootDependencies: ["zod"], reason: "legacy files" }] }',
      expected: 'unknown source import authority grant field',
      name: 'legacy files',
    },
    {
      config:
        'allow: { "@example/app": [{ packages: ["zod"], reason: "legacy packages" }] }',
      expected: 'unknown source import authority grant field',
      name: 'legacy packages',
    },
    {
      config:
        'allow: { "@example/app": [{ specifiers: ["zod"], workspaceRootDependencies: ["zod"], reason: "legacy specifiers" }] }',
      expected: 'unknown source import authority grant field',
      name: 'legacy specifiers',
    },
    {
      config:
        'allow: { "@example/app": [{ owner: "@example/app", workspaceRootDependencies: ["zod"], reason: "legacy owner" }] }',
      expected: 'unknown source import authority grant field',
      name: 'legacy owner',
    },
    {
      config:
        'allow: { "@example/app": [{ experimental: true, workspaceRootDependencies: ["zod"], reason: "unknown field" }] }',
      expected: 'unknown source import authority grant field',
      name: 'neutral unknown grant field',
    },
  ])(
    'rejects invalid source import authority config: $name',
    async ({ config, expected }) => {
      await withConfigWorkspace(
        {
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'limina.config.mjs': `export default { source: { importAuthority: { ${config} } } };\n`,
        },
        async (rootDirectory) => {
          await expect(loadConfig({ cwd: rootDirectory })).rejects.toThrow(
            expected,
          );
        },
      );
    },
  );

  it('rejects workspace root dependency grants when the workspace root package.json is missing', async () => {
    await withConfigWorkspace(
      {
        'pnpm-workspace.yaml': 'packages: []\n',
        'limina.config.mjs':
          'export default {source: { importAuthority: { allow: { "@example/app": [{ include: ["src/**"], workspaceRootDependencies: ["zod"], reason: "The root manifest declares shared dependencies." }] } } }};\n',
      },
      async (rootDirectory) => {
        await expect(loadConfig({ cwd: rootDirectory })).rejects.toThrow(
          'No package.json found',
        );
      },
      { workspace: 'none' },
    );
  });

  it('loads promised config objects', async () => {
    await withConfigWorkspace(
      { 'limina.config.mjs': 'export default Promise.resolve({});\n' },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
      },
    );
  });

  it('loads config factories with the current env', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs': `import { defineConfig } from '${new URL('../config/runner.ts', import.meta.url).href}';
export default defineConfig(async ({ mode }) => ({regions: {checkers: { tsc: { include: [\`tsconfig.\${mode}.json\`] } }}}));\n`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          command: 'graph',
          cwd: rootDirectory,
          mode: 'ci',
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'limina.config.mjs')),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
        expect(config.regions?.checkers?.tsc?.include).toEqual([
          'tsconfig.ci.json',
        ]);
      },
    );
  });

  it('finds the nearest limina.config.mts from cwd parents by default', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mts': 'export default {};\n',
        'packages/core/package.json': '{}\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          cwd: path.join(rootDirectory, 'packages/core'),
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'limina.config.mts')),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
      },
    );
  });

  it('prefers limina.config.mts over limina.config.ts', async () => {
    await withConfigWorkspace(
      {
        'limina.config.ts':
          'export default {graph: { rules: [{ from: "tsconfig.ts.json" }] }};\n',
        'limina.config.mts':
          'export default {graph: { rules: [{ from: "tsconfig.mts.json" }] }};\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'limina.config.mts')),
        );
        expect(config.graph?.rules?.map((rule) => rule.from)).toEqual([
          'tsconfig.mts.json',
        ]);
      },
    );
  });

  it('prefers limina.config.mjs over limina.config.ts', async () => {
    await withConfigWorkspace(
      {
        'limina.config.ts':
          'export default {graph: { rules: [{ from: "tsconfig.ts.json" }] }};\n',
        'limina.config.mjs':
          'export default {graph: { rules: [{ from: "tsconfig.mjs.json" }] }};\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'limina.config.mjs')),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
        expect(config.graph?.rules?.map((rule) => rule.from)).toEqual([
          'tsconfig.mjs.json',
        ]);
      },
    );
  });

  it('loads limina.config.ts when it is the only default config file', async () => {
    await withConfigWorkspace(
      { 'limina.config.ts': 'export default {};\n' },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'limina.config.ts')),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
      },
    );
  });

  it('prefers the nearest directory before checking parent default configs', async () => {
    await withConfigWorkspace(
      {
        'limina.config.ts':
          'export default {graph: { rules: [{ from: "tsconfig.root.json" }] }};\n',
        'packages/core/limina.config.mjs':
          'export default {graph: { rules: [{ from: "tsconfig.child.json" }] }};\n',
        'packages/core/src/index.ts': '\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          cwd: path.join(rootDirectory, 'packages/core/src'),
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(
            path.join(rootDirectory, 'packages/core/limina.config.mjs'),
          ),
        );
        expect(config.graph?.rules?.map((rule) => rule.from)).toEqual([
          'tsconfig.child.json',
        ]);
      },
    );
  });

  it('uses the root selected by the default config module', async () => {
    await withConfigWorkspace(
      { 'tools/limina.config.mjs': 'export default {};\n' },
      async (rootDirectory) => {
        const config = await loadConfig({
          configPath: 'tools/limina.config.mjs',
          cwd: rootDirectory,
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'tools/limina.config.mjs')),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
      },
    );
  });

  it('uses the root selected by an explicit config path', async () => {
    await withConfigWorkspace(
      {
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/child/pnpm-workspace.yaml': 'packages: []\n',
        'packages/child/package.json': '{}',
        'packages/child/limina.config.mjs': 'export default {};\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          configPath: 'packages/child/limina.config.mjs',
          cwd: rootDirectory,
        });
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(path.join(rootDirectory, 'packages/child')),
        );
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(
            path.join(rootDirectory, 'packages/child/limina.config.mjs'),
          ),
        );
      },
    );
  });

  it('accepts an absolute config path', async () => {
    await withConfigWorkspace(
      { 'tools/limina.config.mjs': 'export default {};\n' },
      async (rootDirectory) => {
        const configPath = path.join(rootDirectory, 'tools/limina.config.mjs');
        const config = await loadConfig({
          configPath,
          cwd: path.join(rootDirectory, 'packages/core'),
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(configPath),
        );
        expect(toPortablePath(config.rootDir)).toBe(
          toPortablePath(rootDirectory),
        );
      },
    );
  });

  it('uses an explicit config path instead of nearby default configs', async () => {
    await withConfigWorkspace(
      {
        'limina.config.ts':
          'export default {graph: { rules: [{ from: "tsconfig.default.json" }] }};\n',
        'tools/custom.config.mjs':
          'export default {graph: { rules: [{ from: "tsconfig.explicit.json" }] }};\n',
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          configPath: 'tools/custom.config.mjs',
          cwd: rootDirectory,
        });
        expect(toPortablePath(config.configPath)).toBe(
          toPortablePath(path.join(rootDirectory, 'tools/custom.config.mjs')),
        );
        expect(config.graph?.rules?.map((rule) => rule.from)).toEqual([
          'tsconfig.explicit.json',
        ]);
      },
    );
  });

  it('loads a TypeScript config through the tsx config loader', async () => {
    await withConfigWorkspace(
      {
        'limina.config.ts':
          "export default {regions: {checkers: { tsc: { include: ['tsconfig.json'] } }}};\n",
      },
      async (rootDirectory) => {
        const config = await loadConfig({
          configLoader: 'tsx',
          cwd: rootDirectory,
        });
        expect(config.regions?.checkers?.tsc?.include).toEqual([
          'tsconfig.json',
        ]);
      },
    );
  });

  it('rejects unsupported config loaders', async () => {
    await withConfigWorkspace(
      { 'limina.config.ts': 'export default {};\n' },
      async (rootDirectory) => {
        for (const configLoader of ['auto', 'unrun']) {
          await expect(
            loadConfig({
              configLoader: configLoader as never,
              cwd: rootDirectory,
            }),
          ).rejects.toThrow(/Expected one of: native, tsx/u);
        }
      },
    );
  });

  it('rejects explicit config paths without a nearest manifest', async () => {
    await withConfigWorkspace({}, async (rootDirectory) => {
      await withTemporaryDirectory(async (externalDirectory) => {
        const externalConfigPath = path.join(
          externalDirectory,
          'limina.config.mjs',
        );
        await writeText(
          externalConfigPath,
          "throw new Error('external config should not be imported');\n",
        );
        await expect(
          loadConfig({
            configPath: externalConfigPath,
            cwd: rootDirectory,
          }),
        ).rejects.toThrow(/No package.json found/u);
      }, 'limina-external-config-');
    });
  });

  it('loads release contentHash function config', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs': `export default {release: {
          contentHash: {
            baselineTag: ({ importerName, dependencyName }) =>
              importerName === '@example/app' && dependencyName === '@example/dep'
                ? 'beta'
                : 'latest',
            builtinIgnore: true,
            ignore: ({ dependencyName }) =>
              dependencyName === '@example/dep' ? ['client/**'] : undefined,
          },
        }};\n`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        const baselineTag = config.release?.contentHash?.baselineTag;
        const ignore = config.release?.contentHash?.ignore;

        expect(typeof baselineTag).toBe('function');
        expect(config.release?.contentHash?.builtinIgnore).toBe(true);
        expect(typeof ignore).toBe('function');

        if (typeof baselineTag === 'function') {
          expect(
            baselineTag({
              dependencyName: '@example/dep',
              importerName: '@example/app',
            }),
          ).toBe('beta');
        }
        if (typeof ignore !== 'function') return;
        expect(
          ignore({
            dependencyName: '@example/dep',
            importerName: '@example/app',
          }),
        ).toEqual(['client/**']);
        expect(
          ignore({
            dependencyName: '@example/other',
            importerName: '@example/app',
          }),
        ).toBeUndefined();
      },
    );
  });

  it('accepts boolean and object npm-package-json-lint release config', () => {
    expect(() =>
      validateLiminaConfig({ release: { npmPackageJsonLint: true } }),
    ).not.toThrow();
    expect(() =>
      validateLiminaConfig({
        release: {
          npmPackageJsonLint: {
            rules: {
              'prefer-property-order': 'off',
              'valid-values-private': ['error', [false]],
            },
          },
        },
      }),
    ).not.toThrow();
  });

  it.each([
    {
      error: /npmPackageJsonLint must be a boolean or object/u,
      name: 'non-object integration config',
      value: 'yes',
    },
    {
      error: /unknown npmPackageJsonLint config field/u,
      name: 'unknown integration field',
      value: { configFile: '.npmpackagejsonlintrc.json' },
    },
    {
      error: /npmPackageJsonLint\.rules must be an object/u,
      name: 'non-object rules',
      value: { rules: [] },
    },
    {
      error: /rule config must be/u,
      name: 'unsupported rule severity',
      value: { rules: { 'require-license': 'fatal' } },
    },
    {
      error: /rule config must be/u,
      name: 'unsupported tuple options',
      value: { rules: { 'valid-values-private': ['error', false] } },
    },
  ])('rejects $name', ({ error, value }) => {
    expect(() =>
      validateLiminaConfig({
        release: { npmPackageJsonLint: value },
      } as never),
    ).toThrow(error);
  });

  it('accepts canonical execution config', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs': `export default {concurrency: {
          tasks: 'auto',
          checkerBuild: 'auto',
          checkerTypecheck: 2,
          packageEntries: 3,
          releaseEntries: 2,
        }};\n`,
      },
      async (rootDirectory) => {
        const config = await loadConfig({ cwd: rootDirectory });
        expect(config.concurrency).toEqual({
          checkerBuild: 'auto',
          checkerTypecheck: 2,
          packageEntries: 3,
          releaseEntries: 2,
          tasks: 'auto',
        });
      },
    );
  });

  it.each([
    'checkerBuild',
    'checkerTypecheck',
    'packageEntries',
    'releaseEntries',
    'tasks',
  ] as const)('accepts every execution concurrency form for %s', (key) => {
    for (const value of ['auto', 1, 8] as const) {
      expect(() =>
        validateLiminaConfig({ concurrency: { [key]: value } }),
      ).not.toThrow();
    }
  });

  it.each([
    'checkerBuild',
    'checkerTypecheck',
    'packageEntries',
    'releaseEntries',
    'tasks',
  ] as const)(
    'rejects every invalid execution concurrency form for %s',
    (key) => {
      for (const value of [
        0,
        -1,
        1.5,
        NaN,
        Infinity,
        'AUTO',
        true,
        null,
        {},
        [],
      ]) {
        let error: unknown;
        try {
          validateLiminaConfig({ concurrency: { [key]: value } } as never);
        } catch (caughtError) {
          error = caughtError;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(
          `  field: concurrency.${key}`,
        );
        expect((error as Error).message).toContain(
          '  reason: concurrency must be a positive integer or "auto".',
        );
      }
    },
  );

  it('preserves the exact execution unknown-field path and message', () => {
    expect(() =>
      validateLiminaConfig({ concurrency: { legacy: true } } as never),
    ).toThrow(
      [
        'Invalid Limina concurrency config:',
        '  field: concurrency.legacy',
        '  value: true',
        '  reason: unknown concurrency config field.',
      ].join('\n'),
    );
  });

  it('reports unknown and invalid execution fields together', () => {
    let error: unknown;
    try {
      validateLiminaConfig({
        concurrency: { legacy: true, tasks: 0 },
      } as never);
    } catch (caughtError) {
      error = caughtError;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      '  reason: unknown concurrency config field.',
    );
    expect((error as Error).message).toContain(
      '  reason: concurrency must be a positive integer or "auto".',
    );
  });

  it('accepts flat auto checker config', () => {
    expect(
      defineConfig({
        regions: {
          checkers: {
            auto: {
              exclude: ['packages/playground/tsconfig.json'],
              useTsgo: true,
            },
          },
        },
      }),
    ).toEqual({
      regions: {
        checkers: {
          auto: {
            exclude: ['packages/playground/tsconfig.json'],
            useTsgo: true,
          },
        },
      },
    });
  });

  it.each([
    {
      config: 'export default null;\n',
      expected: /limina config must export or return an object/u,
      name: 'rejects non-object config exports',
    },
    {
      config:
        "export default {release: { contentHash: { baselineTag: '' } }};\n",
      expected: /baselineTag must be a non-empty string or function/u,
      name: 'rejects empty release contentHash baseline tags',
    },
    {
      config:
        "export default {release: { contentHash: { builtinIgnore: 'yes' } }};\n",
      expected: /builtinIgnore must be a boolean/u,
      name: 'rejects non-boolean release contentHash builtinIgnore config',
    },
    {
      config:
        "export default {release: { contentHash: { ignore: 'client/**' } }};\n",
      expected: /ignore must be an array of non-empty strings or function/u,
      name: 'rejects non-array release contentHash ignore config',
    },
    {
      config:
        "export default {release: { contentHash: { ignore: ['client/**', ''] } }};\n",
      expected: /ignore patterns must be non-empty strings/u,
      name: 'rejects empty release contentHash ignore patterns',
    },
    {
      config: 'export default {concurrency: { failFast: false }};\n',
      expected: /unknown concurrency config field/u,
      name: 'rejects concurrency.failFast through the unknown-field contract',
    },
    {
      config: 'export default {concurrency: { checkerTypecheck: 0 }};\n',
      expected: /concurrency must be a positive integer or "auto"/u,
      name: 'rejects invalid execution concurrency config',
    },
    {
      config: 'export default {concurrency: { legacy: true }};\n',
      expected: /unknown concurrency config field/u,
      name: 'rejects unknown execution config fields',
    },
    {
      config:
        "export default { config: { imports: { vue: 'compiler-sfc' } } };\n",
      expected:
        /config\.imports\.vue was removed[\s\S]*Delete config\.imports\.vue; there is no replacement field/u,
      name: 'rejects the removed Vue import analysis config with migration guidance',
    },
    {
      config: "export default {regions: {checkers: 'auto'}};\n",
      expected:
        /regions\.checkers must be an object keyed by auto or checker name/u,
      name: 'rejects string auto checker mode',
    },
    {
      config:
        "export default {regions: {checkers: { auto: { exclude: ['packages/playground/tsconfig.json', ''] } }}};\n",
      expected: /auto checker exclude entries must be non-empty string paths/u,
      name: 'rejects invalid auto checker exclude config',
    },
    {
      config:
        "export default {regions: {checkers: { auto: { useTsgo: 'yes' } }}};\n",
      expected: /auto checker useTsgo must be a boolean/u,
      name: 'rejects a non-boolean auto useTsgo option',
    },
    {
      config: "export default {regions: {checkers: { mode: 'manual' }}};\n",
      expected: /regions\.checkers\.mode was removed/u,
      name: 'rejects the removed checker mode field',
    },
    {
      config:
        "export default {regions: {checkers: { mode: 'auto', tsc: { include: ['tsconfig.json'] } }}};\n",
      expected: /regions\.checkers\.mode was removed/u,
      name: 'rejects legacy auto mode even when named checkers are present',
    },
    {
      config: "export default {regions: {checkers: ['typescript']}};\n",
      expected:
        /regions\.checkers must be an object keyed by auto or checker name/u,
      name: 'rejects invalid checker maps',
    },
    {
      config:
        "export default {regions: {checkers: { tsc: 'tsconfig.build.json' }}};\n",
      expected: /checker entries must be objects/u,
      name: 'rejects non-object checker entries',
    },
    {
      config:
        "export default {regions: {checkers: { tsc: { preset: 1, include: ['tsconfig.json'] } }}};\n",
      expected: /unknown checker config field/u,
      name: 'rejects the removed preset field',
    },
    {
      config: 'export default {regions: {checkers: { tsc: { entry: 1 } }}};\n',
      expected: /unknown checker config field/u,
      name: 'rejects non-string checker entries',
    },
    {
      config:
        "export default {regions: {checkers: { tsc: { include: ['tsconfig.json'], extensions: ['ts'] } }}};\n",
      expected: /unknown checker config field/u,
      name: 'rejects checker extension config',
    },
    {
      config:
        "export default {regions: {checkers: { tsc: { include: ['tsconfig.json'], experimental: true } }}};\n",
      expected:
        /regions\.checkers\.tsc\.experimental[\s\S]*unknown checker config field/u,
      name: 'rejects neutral unknown named checker fields',
    },
    {
      config:
        "export default {regions: {checkers: { 'vue-tsc': { include: ['tsconfig.json'], routes: { typecheck: 'tsconfig.sfc.json', build: 'tsconfig.vue.build.json' } } }}};\n",
      expected: /unknown checker config field/u,
      name: 'rejects removed checker routes config',
    },
    {
      config: "export default { paths: { artifactDirectories: ['lib'] } };\n",
      expected: /unknown Limina config field/u,
      name: 'rejects removed paths config',
    },
    {
      config: 'export default { experimental: true };\n',
      expected: /field: experimental[\s\S]*unknown Limina config field/u,
      name: 'rejects neutral unknown top-level config fields',
    },
    {
      config:
        "export default {regions: {checkers: { custom: { include: ['tsconfig.custom.json'] } }}};\n",
      expected: /regions\.checkers keys must be one of/u,
      name: 'rejects custom checker aliases',
    },
    {
      config:
        "export default {regions: {checkers: { custom: { extensions: ['.custom'], include: ['tsconfig.custom.json'] } }}};\n",
      expected: /regions\.checkers keys must be one of/u,
      name: 'rejects custom checker aliases even when extensions are configured',
    },
    {
      config: "export default {regions: {checkers: { 'vue-tsc': {} }}};\n",
      expected: /checker include must be a non-empty string array/u,
      name: 'rejects checker configs without entries',
    },
    {
      config:
        "export default {regions: {checkers: { 'vue-tsc': { include: [] } }}};\n",
      expected: /checker include must be a non-empty string array/u,
      name: 'rejects empty checker entries',
    },
  ])('$name', async ({ config, expected }) => {
    await expectInvalidLoadedConfig(config, expected);
  });

  it('accepts graph-capable checker entries without a separate typecheck dependency graph', async () => {
    await withConfigWorkspace(
      {
        'limina.config.mjs':
          "export default {regions: {checkers: { tsc: { include: ['tsconfig.json'] } }}};\n",
      },
      async (rootDirectory) => {
        await expect(loadConfig({ cwd: rootDirectory })).resolves.toMatchObject(
          {
            regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
          },
        );
      },
    );
  });

  it('discovers default config independently of workspace descriptors', async () => {
    await withConfigWorkspace(
      {
        'package.json': '{}',
        'limina.config.mjs': 'export default {};\n',
        'workspace/pnpm-workspace.yaml': 'packages: []\n',
        'workspace/package.json': '{}',
      },
      async (parentDirectory) => {
        const config = await loadConfig({
          cwd: path.join(parentDirectory, 'workspace/packages/core'),
        });
        expect(config.rootDir).toBe(toPortablePath(parentDirectory));
      },
      { workspace: 'none' },
    );
  });

  it('fails clearly when no limina config can be found upward', async () => {
    await withConfigWorkspace({}, async (rootDirectory) => {
      await expect(loadConfig({ cwd: rootDirectory })).rejects.toThrow(
        /Searched for "limina\.config\.mts", "limina\.config\.mjs", "limina\.config\.ts", "limina\.config\.js" from/u,
      );
    });
  });

  it('fails clearly when the selected config has no nearest manifest', async () => {
    await expectInvalidLoadedConfig(
      'export default {};\n',
      /No package.json found/u,
      { workspace: 'none' },
    );
  });
});

describe('exact tsconfig region exclusions', () => {
  it('accepts exact default and named config files without interpreting package selectors', () => {
    expect(() =>
      validateLiminaConfig({
        regions: {
          scope: {
            exclude: [
              {
                kind: 'tsconfig',
                include: [
                  'packages/app/tsconfig.json',
                  '../external/tsconfig.lib.json',
                ],
                reason: 'Unreadable config input',
              },
            ],
          },
        },
      }),
    ).not.toThrow();
  });
  it.each(['packages/app', 'packages/*/tsconfig.json', 'packages/app/*.json'])(
    'rejects non-exact tsconfig selector %s',
    (include) => {
      expect(() =>
        validateLiminaConfig({
          regions: {
            scope: {
              exclude: [
                {
                  kind: 'tsconfig',
                  include: [include],
                  reason: 'invalid selector',
                },
              ],
            },
          },
        }),
      ).toThrow('exact tsconfig');
    },
  );
});

describe('persistent analysis cache configuration', () => {
  it.each([undefined, true, false, { dependencies: [] }])(
    'accepts cache %j',
    (cache) => {
      expect(() => validateLiminaConfig({ cache })).not.toThrow();
    },
  );

  it('accepts exact file paths including parents and normalized duplicates', () => {
    expect(() =>
      validateLiminaConfig({
        cache: {
          dependencies: [
            './rules.json',
            '../shared/rules.json',
            './a/../rules.json',
            '/shared/rules.json',
            'C:/shared/rules.json',
          ],
        },
      }),
    ).not.toThrow();
  });
  it.each([
    'rules.json',
    [42],
    [null],
    [''],
    ['  '],
    ['*.json'],
    ['https://example.invalid/rules.json'],
    ['file:///rules.json'],
    ['rules\0.json'],
    () => [],
  ])(
    'rejects invalid declarations with a field diagnostic: %s',
    (dependencies) => {
      expect(() =>
        validateLiminaConfig({ cache: { dependencies } } as LiminaConfig),
      ).toThrow('cache.dependencies');
    },
  );

  it.each([
    [{}, 'cache.dependencies'],
    [{ dependencies: undefined }, 'cache.dependencies'],
    [{ dependencies: [], force: true }, 'cache.force'],
    [{ dependencies: [], enabled: false }, 'cache.enabled'],
    [{ dependencies: [], extra: [] }, 'cache.extra'],
    [[], 'cache'],
    [null, 'cache'],
    ['true', 'cache'],
  ])('rejects an invalid cache option %j at %s', (cache, field) => {
    expect(() => validateLiminaConfig({ cache } as LiminaConfig)).toThrow(
      field as string,
    );
  });

  it('rejects the removed top-level field with a migration diagnostic', () => {
    expect(() =>
      validateLiminaConfig({
        configDependencies: [],
      } as unknown as LiminaConfig),
    ).toThrow(
      'configDependencies has been removed. Use cache.dependencies instead.',
    );
  });

  it.each([[], undefined])(
    'rejects non-enumerable legacy declarations even with value %j',
    (value) => {
      const config = Object.defineProperty({}, 'configDependencies', { value });
      expect(() => validateLiminaConfig(config)).toThrow(
        'configDependencies has been removed. Use cache.dependencies instead.',
      );
    },
  );

  it.each(['force', Symbol('force')])(
    'rejects a hidden or symbol cache field %s',
    (key) => {
      const cache = Object.defineProperty({ dependencies: [] }, key, {
        value: true,
      });
      expect(() => validateLiminaConfig({ cache })).toThrow(
        'unknown cache config field',
      );
    },
  );
});

describe('configuration structure', () => {
  it.each(Array.from({ length: 32 }, (_, index) => index))(
    'keeps optional regions, check settings, orchestration and cache independent (%i)',
    (mask) => {
      const config = {
        ...(Boolean(mask & 1) && {
          regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
        }),
        ...(Boolean(mask & 2) && {
          graph: { rules: [] },
          source: { knip: true },
          proof: { allowlist: [] },
          package: { entries: [] },
          release: { contentHash: {} },
        }),
        ...(Boolean(mask & 4) && {
          pipelines: { types: ['checker:build' as const] },
        }),
        ...(Boolean(mask & 8) && { concurrency: { tasks: 1 } }),
        ...(Boolean(mask & 16) && { cache: { dependencies: [] } }),
      } satisfies LiminaConfig;
      expect(() => validateLiminaConfig(config)).not.toThrow();
      expect(isSourceKnipEnabled(config)).toBe(Boolean(mask & 2));
      if (mask & 1)
        expect(
          getActiveCheckers(config).map((checker) => checker.name),
        ).toEqual(['tsc']);
    },
  );

  it.each([
    [
      { config: { checkers: {} } },
      'config.checkers has moved to regions.checkers.',
    ],
    [{ config: { source: {} } }, 'config.source has moved to regions.source.'],
    [{ scope: {} }, 'scope has moved to regions.'],
    [{ scope: { regions: {} } }, 'scope.regions has moved to regions.scope.'],
    [{ scope: { source: {} } }, 'scope.source has moved to regions.source.'],
    [
      { scope: { checkers: {} } },
      'scope.checkers has moved to regions.checkers.',
    ],
    [
      { regions: { exclude: [] } },
      'regions.exclude has moved to regions.scope.exclude.',
    ],
    [
      { regions: { extendNestedPackageScopes: true } },
      'regions.extendNestedPackageScopes has moved to regions.scope.extendNestedPackageScopes.',
    ],
    [
      { execution: { pipelines: {} } },
      'execution.pipelines has moved to pipelines.',
    ],
    [
      { execution: { concurrency: {} } },
      'execution.concurrency has moved to concurrency.',
    ],
    ...[
      'tasks',
      'checkerBuild',
      'checkerTypecheck',
      'packageEntries',
      'releaseEntries',
    ].map(
      (key) =>
        [
          { execution: { [key]: 2 } },
          `execution.${key} has moved to concurrency.${key}.`,
        ] as const,
    ),
  ] as const)(
    'rejects legacy and mixed configuration with migration guidance: %j',
    (legacy, message) => {
      for (const value of [
        legacy,
        { regions: {}, source: { knip: true }, ...legacy },
      ]) {
        expect(() => validateLiminaConfig(value as LiminaConfig)).toThrow(
          message,
        );
      }
    },
  );

  it('rejects hidden and undefined legacy fields instead of silently ignoring them', () => {
    for (const value of [
      { regions: {}, config: undefined },
      Object.defineProperty({ regions: {} }, 'scope', { value: undefined }),
      Object.defineProperty({ concurrency: {} }, 'execution', {
        value: undefined,
      }),
      {
        execution: Object.defineProperty({ concurrency: {} }, 'tasks', {
          value: undefined,
        }),
      },
    ])
      expect(() => validateLiminaConfig(value as LiminaConfig)).toThrow(
        'has moved to',
      );
  });

  it.each([
    { checks: {} },
    { source: { knip: true }, checks: { source: { knip: false } } },
    Object.defineProperty({}, 'checks', { value: undefined }),
  ])(
    'rejects a checks wrapper without selecting a second source of settings: %j',
    (value) => {
      expect(() => validateLiminaConfig(value as LiminaConfig)).toThrow(
        'checks is not supported. Configure graph, source, proof, package, and release at the top level.',
      );
    },
  );

  it.each([
    [{ regions: false }, 'regions must be an object.'],
    [{ regions: { scope: false } }, 'field: regions.scope'],
    [{ regions: { scope: { unknown: true } } }, 'field: regions.scope.unknown'],
    [{ regions: { unknown: true } }, 'field: regions.unknown'],
    [{ regions: { imports: undefined } }, 'field: regions.imports'],
    [
      { regions: { imports: { vue: 'compiler-sfc' } } },
      'field: regions.imports',
    ],
    [{ concurrency: { unknown: true } }, 'field: concurrency.unknown'],
    [{ concurrency: { tasks: 0 } }, 'field: concurrency.tasks'],
    [{ regions: { source: { exclude: [] } } }, 'field: regions.source.exclude'],
  ])('reports invalid settings at their public path: %j', (value, message) => {
    expect(() => validateLiminaConfig(value as LiminaConfig)).toThrow(message);
  });
});

describe('configuration-driven default governance', () => {
  it.each([
    {},
    { graph: { rules: [] } },
    { proof: { allowlist: [] } },
    { source: { knip: false } },
    { source: { knip: true } },
    { source: { knip: { root: {} } } },
    { source: { knip: { workspaces: {} } } },
    { source: { forbidCrossPackageRelativeImports: true } },
    { source: { importAuthority: { allow: {} } } },
    { source: { rules: [] } },
  ])('accepts explicit empty collections and false: %j', (config) => {
    expect(() => validateLiminaConfig(config)).not.toThrow();
    expect(defineConfig(config)).toBe(config);
  });

  it.each([
    ...['graph', 'source', 'proof'].flatMap((domain) =>
      [undefined, null, false, [], 1, 'enabled', {}, { unknown: true }].map(
        (value) => ({ config: { [domain]: value }, field: domain }),
      ),
    ),
    { config: { graph: { rules: undefined } }, field: 'graph.rules' },
    { config: { graph: { rules: {} } }, field: 'graph.rules' },
    {
      config: {
        graph: { rules: [{ from: 'tsconfig.json', experimental: true }] },
      },
      field: 'experimental',
    },
    {
      config: {
        graph: {
          rules: [
            {
              from: 'tsconfig.json',
              deny: { deps: [{ name: 'node:fs', reason: 'moved' }] },
            },
          ],
        },
      },
      field: 'source.rules',
    },
    { config: { proof: { allowlist: undefined } }, field: 'proof.allowlist' },
    { config: { proof: { allowlist: {} } }, field: 'proof.allowlist' },
    ...['metadata', '01', '4294967295', '9007199254740992'].map((field) => ({
      config: {
        proof: {
          allowlist: Object.assign([], {
            [field]: { file: 'ignored.ts', reason: 'not an array element' },
          }),
        },
      },
      field,
    })),
    {
      config: { proof: { allowlist: [{ file: 1, reason: 'test' }] } },
      field: 'file',
    },
    { config: { proof: { allowlist: [], coverage: true } }, field: 'coverage' },
    { config: { source: { knip: undefined } }, field: 'source.knip' },
    { config: { source: { rules: {} } }, field: 'source.rules' },
    {
      config: { source: { rules: [{ from: 'tsconfig.json' }] } },
      field: 'source.rules[0].deny',
    },
    {
      config: {
        source: {
          rules: [
            {
              from: 'tsconfig.json',
              deny: [{ name: 'node:fs', reason: 'renamed to dep' }],
            },
          ],
        },
      },
      field: 'source.rules[0].deny[0].dep',
    },
    {
      config: {
        source: {
          rules: [{ from: 'tsconfig.json', deny: [], experimental: true }],
        },
      },
      field: 'experimental',
    },
    {
      config: { source: { knip: false, declarations: undefined } },
      field: 'declarations',
    },
    { config: { source: { declarations: {} } }, field: 'declarations' },
    { config: { source: { importAuthority: {} } }, field: 'allow' },
    {
      config: {
        source: { importAuthority: { allow: {}, experimental: true } },
      },
      field: 'experimental',
    },
    { config: { source: { knip: { workspaces: { app: [] } } } }, field: 'app' },
    {
      config: {
        source: {
          knip: { root: { entry: [{ files: [], reason: undefined }] } },
        },
      },
      field: 'reason',
    },
  ])('rejects malformed governance at $field: $config', ({ config, field }) => {
    expect(() => validateLiminaConfig(config as never)).toThrow(field);
  });

  it('rejects executable or inherited governance without reading getters or proxies', () => {
    let reads = 0;
    const accessor = {
      get knip() {
        reads++;
        throw new Error('getter executed');
      },
    };
    const proxy = new Proxy(
      {},
      {
        get() {
          reads++;
          throw new Error('proxy executed');
        },
      },
    );
    for (const config of [
      Object.defineProperty({}, 'source', {
        get() {
          reads++;
          return { knip: true };
        },
      }),
      { source: accessor },
      { graph: proxy },
      Object.create(proxy),
      Object.create({ source: { knip: true } }),
      { source: Object.create({ knip: true }) },
    ])
      expect(() => validateLiminaConfig(config)).toThrow(/data|inherited/u);
    expect(reads).toBe(0);
  });

  it('rejects hidden nested rules and validates hidden top-level domains', () => {
    const config = Object.defineProperty({}, 'graph', { value: { rules: [] } });
    expect(() => validateLiminaConfig(config)).not.toThrow();
    const invalid = withFixtureGovernanceRoot({
      rootDir: process.cwd(),
      configPath: path.join(process.cwd(), 'limina.config.mts'),
    });
    Object.defineProperty(invalid, 'graph', { value: {} });
    expect(() => getActiveCheckers(invalid)).toThrow('graph.rules');
    const rule = Object.defineProperty({ from: 'tsconfig.json' }, 'deny', {
      value: { refs: [] },
    });
    expect(() => validateLiminaConfig({ graph: { rules: [rule] } })).toThrow(
      'enumerable',
    );
  });

  it.each(['native', 'tsx'] as const)(
    'preserves factory results and explicit fields with %s',
    async (configLoader) => {
      await withConfigWorkspace(
        {
          'limina.config.mts': `
import { appendFileSync } from 'node:fs';
export default async ({ mode }: { mode: string }) => {
  appendFileSync(new URL('./calls.txt', import.meta.url), mode + '\\n');
  const config = mode === 'minimal' ? {} : { graph: { rules: [] }, proof: { allowlist: [] } };
  return mode === 'minimal' ? config : Object.defineProperty(config, 'source', { value: { knip: false } });
};
`,
        },
        async (root) => {
          const configPath = path.join(root, 'limina.config.mts');
          const config = await loadConfig({
            configPath,
            cwd: root,
            configLoader,
            mode: 'full',
          });
          expect(config.graph).toEqual({ rules: [] });
          expect(config.proof).toEqual({ allowlist: [] });
          expect(config.source).toEqual({ knip: false });
          expect(
            Object.getOwnPropertyDescriptor(config, 'source')?.enumerable,
          ).toBe(false);
          expect(() => getActiveCheckers(config)).not.toThrow();
          expect(await readFile(path.join(root, 'calls.txt'), 'utf8')).toBe(
            'full\n',
          );
          const minimal = await loadConfig({
            configPath,
            cwd: root,
            configLoader,
            mode: 'minimal',
          });
          expect(Object.hasOwn(minimal, 'source')).toBe(false);
          expect(Object.hasOwn(minimal, 'graph')).toBe(false);
          expect(Object.hasOwn(minimal, 'proof')).toBe(false);
          expect(await readFile(path.join(root, 'calls.txt'), 'utf8')).toBe(
            'full\nminimal\n',
          );
        },
        { workspace: 'metadata' },
      );
    },
  );

  it('keeps defineConfig identity while public types reject empty domains', () => {
    // @ts-expect-error A configured graph must explicitly declare its rules.
    const graph = defineConfig({ graph: {} });
    // @ts-expect-error A configured proof must explicitly declare its allowlist.
    const proof = defineConfig({ proof: {} });
    // @ts-expect-error A configured source must declare a supported field.
    const source = defineConfig({ source: {} });
    // @ts-expect-error Removed configuration is rejected.
    const declarations = defineConfig({ source: { declarations: {} } });
    // @ts-expect-error Import authority must explicitly declare grants.
    const authority = defineConfig({ source: { importAuthority: {} } });
    // @ts-expect-error Knip objects must declare root or workspaces.
    const knip = defineConfig({ source: { knip: {} } });
    expect([graph, proof, source, declarations, authority, knip]).toEqual([
      { graph: {} },
      { proof: {} },
      { source: {} },
      { source: { declarations: {} } },
      { source: { importAuthority: {} } },
      { source: { knip: {} } },
    ]);
  });
});
