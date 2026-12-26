import type { RegionScopeConfig, ResolvedLiminaConfig } from '#config/runner';
import { createAnalysisProviders } from '#core';
import type {
  PackageManifest,
  WorkspacePackage,
} from '#core/workspace/actions';
import {
  collectPackageOwners,
  collectRawWorkspacePackages,
  collectWorkspacePackages,
} from '#core/workspace/actions';
import { access, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectWorkspaceRegionBoundaries,
  collectWorkspaceRegionTopology,
  getWorkspaceRegionBoundaryExclusionReason,
  isWorkspaceRegionBoundaryExcluded,
} from '../core/workspace/regions';
import {
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import {
  createTemporaryDirectory,
  stringifyConfig,
  writeFiles,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import {
  createFixturePathResolver,
  toPortableRelativePath,
} from './helpers/path';

type RegionExclusionRule = NonNullable<RegionScopeConfig['exclude']>[number];
type RawPackageSpec = readonly [relativeDirectory: string, name: string];

interface WorkspaceFixture {
  config: ResolvedLiminaConfig;
  path: (...segments: string[]) => string;
  rootDir: string;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const emptyWorkspaceYaml = 'packages: []\n';
const defaultWorkspaceYaml = workspaceYaml('packages/*');
const nestedWorkspaceExclusionReason =
  'Nested workspace context is discovered independently.';

function workspaceYaml(...patterns: string[]): string {
  return `packages:\n${patterns.map((pattern) => `  - ${pattern}\n`).join('')}`;
}

function privateManifest(
  name?: string,
  extra?: Record<string, unknown>,
): string {
  return stringifyConfig({
    ...(name !== undefined && { name }),
    private: true,
    ...extra,
  });
}

function tsconfigWithOutDirectory(outDirectory: string): string {
  return stringifyConfig({
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      target: 'ES2023',
      types: [],
    },
    include: ['src/**/*.ts'],
    liminaOptions: { outputs: { outDir: outDirectory } },
  });
}

function excludeRule(
  kind: RegionExclusionRule['kind'],
  include: string[],
  reason: string,
): RegionExclusionRule {
  return { include, kind, reason };
}

const packageAFiles: Record<string, string> = {
  'packages/a/package.json': privateManifest('@example/a'),
};

const overlapAppFiles: Record<string, string> = {
  'packages/app/package.json': privateManifest('@example/app'),
  'packages/app/pnpm-workspace.yaml': emptyWorkspaceYaml,
  'pnpm-workspace.yaml': workspaceYaml('packages/app'),
};

function createWorkspacePackageFixture(
  rootDirectory: string,
  relativeDirectory: string,
  manifest: PackageManifest,
): WorkspacePackage {
  return {
    directory: path.join(rootDirectory, relativeDirectory),
    manifest,
    ...(typeof manifest.name === 'string' &&
      manifest.name.trim().length > 0 && { name: manifest.name.trim() }),
  };
}

function withRegionScope(
  config: ResolvedLiminaConfig,
  regionScope?: RegionScopeConfig,
): ResolvedLiminaConfig {
  return regionScope === undefined
    ? config
    : { ...config, regions: { ...config.regions, scope: regionScope } };
}

async function createFixture(
  files: Record<string, string> = {},
): Promise<WorkspaceFixture> {
  const rootDirectory = await createTemporaryDirectory('limina-workspace-');
  cleanups.push(() => rm(rootDirectory, { force: true, recursive: true }));

  const fixturePath = createFixturePathResolver(rootDirectory);
  const allFiles: Record<string, string> = {
    'package.json': privateManifest('root'),
    'pnpm-workspace.yaml': defaultWorkspaceYaml,
    ...files,
  };
  await writeFiles(rootDirectory, allFiles);

  return {
    config: withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: rootDirectory,
    }),
    path: fixturePath,
    rootDir: rootDirectory,
  };
}

function collectBoundaries(fixture: WorkspaceFixture) {
  return collectWorkspaceRegionBoundaries(
    fixture.config,
    collectRawWorkspacePackages,
  );
}

function collectTopology(
  fixture: WorkspaceFixture,
  options: {
    packages?: readonly RawPackageSpec[];
    provider?: () => Promise<WorkspacePackage[]>;
    regionScope?: RegionScopeConfig;
  } = {},
) {
  const packages = options.packages ?? [['packages/a', '@example/a']];
  return collectWorkspaceRegionTopology(
    withRegionScope(fixture.config, options.regionScope),
    {
      provider: options.provider ?? (async () => []),
      rawPackages: packages.map(([relativeDirectory, name]) =>
        createWorkspacePackageFixture(fixture.rootDir, relativeDirectory, {
          name,
          private: true,
        }),
      ),
    },
  );
}

function packageNames(
  packages: readonly { name?: string }[],
): (string | undefined)[] {
  return packages.map((workspacePackage) => workspacePackage.name);
}

function summarizePackages(
  rootDirectory: string,
  packages: readonly WorkspacePackage[],
): { directory: string; name: string | undefined }[] {
  return packages.map((workspacePackage) => ({
    directory: toPortableRelativePath(
      rootDirectory,
      workspacePackage.directory,
    ),
    name: workspacePackage.name,
  }));
}

function relativeBoundaryPaths(
  rootDirectory: string,
  boundaries: Awaited<
    ReturnType<typeof collectWorkspaceRegionTopology>
  >['boundaries'],
): string[] {
  return boundaries.map((boundary) =>
    toPortableRelativePath(
      rootDirectory,
      boundary.kind === 'package-scope'
        ? boundary.packageJsonPath
        : boundary.descriptor.path,
    ),
  );
}

function expectSingleBoundary(
  boundaries: readonly unknown[],
  expected: Record<string, unknown>,
): void {
  expect(boundaries).toEqual([expect.objectContaining(expected)]);
}

describe('collectWorkspacePackages', () => {
  it('collects workspace packages without names', async () => {
    const fixture = await createFixture({
      'package.json': privateManifest('root', { workspaces: ['packages/*'] }),
      'packages/a/package.json': privateManifest(),
    });
    const packages = await collectWorkspacePackages(fixture.config);

    expect(summarizePackages(fixture.rootDir, packages)).toEqual(
      expect.arrayContaining([
        { directory: '', name: 'root' },
        { directory: 'packages/a', name: undefined },
      ]),
    );
  });

  it('treats blank workspace package names as nameless and keeps deterministic order', async () => {
    const fixture = await createFixture({
      'package.json': privateManifest('root', { workspaces: ['packages/*'] }),
      ...packageAFiles,
      'packages/b/package.json': privateManifest(' '.repeat(3)),
      'packages/z/package.json': privateManifest('@example/z'),
    });
    const packages = await collectWorkspacePackages(fixture.config);

    expect(summarizePackages(fixture.rootDir, packages)).toEqual([
      { directory: 'packages/a', name: '@example/a' },
      { directory: 'packages/z', name: '@example/z' },
      { directory: '', name: 'root' },
      { directory: 'packages/b', name: undefined },
    ]);
  });

  it('discovers only package.json manifests selected by workspace patterns', async () => {
    const fixture = await createFixture({
      'packages/excluded/package.json': stringifyConfig({
        name: '@example/excluded',
      }),
      'packages/json/package.json': stringifyConfig({ name: '@example/json' }),
      'packages/json/package.json5': "{ name: '@example/json5-shadow' }\n",
      'packages/json/package.yaml': 'name: @example/yaml-shadow\n',
      'packages/json5/package.json5': "{ name: '@example/json5' }\n",
      'packages/yaml/package.yaml': 'name: @example/yaml\n',
      'pnpm-workspace.yaml': workspaceYaml(
        'packages/*',
        '"!packages/excluded"',
      ),
    });
    const packages = await collectRawWorkspacePackages(fixture.config);
    const owners = await collectPackageOwners(fixture.config);
    await Promise.all(owners.map((owner) => access(owner.packageJsonPath)));

    const ownerPaths = owners.map((owner) =>
      toPortableRelativePath(fixture.rootDir, owner.packageJsonPath),
    );
    expect(packageNames(packages)).toEqual(['@example/json', 'root']);
    expect(ownerPaths).toEqual(
      expect.arrayContaining(['package.json', 'packages/json/package.json']),
    );
    expect(
      owners.every((owner) => owner.packageJsonPath.endsWith('package.json')),
    ).toBe(true);
  });

  it('fails closed on invalid matched test fixture manifests', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/test/fixture/package.json': '{\n',
      'pnpm-workspace.yaml': workspaceYaml('packages/**'),
    });

    await expect(collectWorkspacePackages(fixture.config)).rejects.toThrow(
      SyntaxError,
    );
  });

  it('only validates the consumed pnpm workspace projection', async () => {
    const fixture = await createFixture({
      'pnpm-workspace.yaml': 'packages: []\ncatalogs: []\n',
    });

    await expect(collectRawWorkspacePackages(fixture.config)).resolves.toEqual([
      expect.objectContaining({ name: 'root' }),
    ]);
  });

  it('keeps an excluded overlap in raw evidence but removes activated authority', async () => {
    const fixture = await createFixture({
      'app/package.json': privateManifest('@example/app'),
      'app/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'package.json': privateManifest('root', {
        dependencies: { '@example/app': 'workspace:*' },
      }),
      'pnpm-workspace.yaml': workspaceYaml('app'),
    });
    const config = withRegionScope(fixture.config, {
      exclude: [
        excludeRule(
          'workspace-package',
          ['app/**'],
          'Nested app workspace is checked separately.',
        ),
      ],
    });
    const core = createAnalysisProviders(config);
    const rawPackages = await core.workspace.getRawPackages();
    const excludedEntry = expect.arrayContaining([
      expect.objectContaining({ name: '@example/app' }),
    ]);

    expect(packageNames(rawPackages)).toEqual(
      expect.arrayContaining(['@example/app']),
    );
    await expect(core.workspace.getPackages()).resolves.not.toEqual(
      excludedEntry,
    );
    await expect(
      core.workspace.findPackageBySpecifier('@example/app'),
    ).resolves.toBeNull();
  });
});

describe('collectWorkspaceRegionBoundaries', () => {
  it('discovers nested pnpm workspaces as unconditional island boundaries', async () => {
    const fixture = await createFixture({
      '.git/modules/pnpm-workspace.yaml': emptyWorkspaceYaml,
      '.limina/generated/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'node_modules/pkg/pnpm-workspace.yaml': emptyWorkspaceYaml,
      ...packageAFiles,
      'packages/a/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
    });
    const boundaries = await collectBoundaries(fixture);

    expect(
      boundaries.map((boundary) => ({
        excluded: isWorkspaceRegionBoundaryExcluded(boundary),
        reason: getWorkspaceRegionBoundaryExclusionReason(boundary),
        root: toPortableRelativePath(fixture.rootDir, boundary.rootDir),
      })),
    ).toEqual([
      {
        excluded: true,
        reason: nestedWorkspaceExclusionReason,
        root: 'packages/a/fixture',
      },
    ]);
  });

  it('does not inspect a nested pnpm workspace manifest in the parent run', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\ncatalogs: []\n',
    });

    expectSingleBoundary(await collectBoundaries(fixture), {
      kind: 'workspace-root',
      rootDir: fixture.path('packages/a/fixture'),
    });
  });

  it('stops at the first nested workspace without inspecting descendants', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixture/deeper/pnpm-workspace.yaml':
        'packages: []\ncatalogs: []\n',
      'packages/a/fixture/package.json': '{\n',
      'packages/a/fixture/pnpm-workspace.yaml': 'packages: []\ncatalogs: []\n',
    });
    const provider = vi.fn(async () => {
      throw new Error('excluded workspace provider must not run');
    });
    const topology = await collectTopology(fixture, { provider });

    expect(provider).not.toHaveBeenCalled();
    expectSingleBoundary(topology.boundaries, {
      inspection: {
        reason: nestedWorkspaceExclusionReason,
        status: 'excluded',
      },
      kind: 'workspace-root',
      rootDir: fixture.path('packages/a/fixture'),
    });
  });

  it('ignores nested pnpm workspaces inside configured output directories', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/generated/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'packages/a/tsconfig.json': tsconfigWithOutDirectory('generated'),
    });

    await expect(collectBoundaries(fixture)).resolves.toEqual([]);
  });

  it('does not let nested-region tsconfig outDir hide its own workspace boundary', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'packages/a/fixture/tsconfig.json': tsconfigWithOutDirectory('.'),
    });
    const boundaries = await collectBoundaries(fixture);

    expect(boundaries.map((boundary) => boundary.rootDir)).toEqual([
      fixture.path('packages/a/fixture'),
    ]);
  });
});

describe('collectWorkspaceRegionTopology', () => {
  it('stops at the first nested package scope by default', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/src/nested/deeper/package.json': privateManifest(),
      'packages/a/src/nested/package.json': privateManifest(),
    });
    const topology = await collectTopology(fixture);

    expect(relativeBoundaryPaths(fixture.rootDir, topology.boundaries)).toEqual(
      ['packages/a/src/nested/package.json'],
    );
    expect(topology.extendedPackageScopes).toEqual([]);
  });

  it('extends consecutive eligible manifests but stops when name is present', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/src/empty-name/package.json': stringifyConfig({ name: '' }),
      'packages/a/src/nested/deeper/package.json': privateManifest(),
      'packages/a/src/nested/package.json': privateManifest(),
      'packages/a/src/null-name/package.json': stringifyConfig({ name: null }),
    });
    const topology = await collectTopology(fixture, {
      regionScope: { extendNestedPackageScopes: true },
    });

    expect(
      topology.extendedPackageScopes.map((scope) =>
        toPortableRelativePath(fixture.rootDir, scope.packageJsonPath),
      ),
    ).toEqual([
      'packages/a/src/nested/package.json',
      'packages/a/src/nested/deeper/package.json',
    ]);
    expect(relativeBoundaryPaths(fixture.rootDir, topology.boundaries)).toEqual(
      [
        'packages/a/src/empty-name/package.json',
        'packages/a/src/null-name/package.json',
      ],
    );
  });

  it('does not read a nested workspace context to claim parent-island manifests', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/src/claimed/package.json': privateManifest(),
      'tools/package.json': privateManifest('tools'),
      'tools/pnpm-workspace.yaml': emptyWorkspaceYaml,
    });
    const claimedPackage = createWorkspacePackageFixture(
      fixture.rootDir,
      'packages/a/src/claimed',
      { private: true },
    );
    const provider = vi.fn(async () => [claimedPackage]);
    const topology = await collectTopology(fixture, {
      provider,
      regionScope: { extendNestedPackageScopes: true },
    });
    const claimedPath = fixture.path('packages/a/src/claimed/package.json');

    expect(
      topology.boundaries.some(
        (boundary) =>
          boundary.kind === 'package-scope' &&
          boundary.packageJsonPath === claimedPath,
      ),
    ).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  });

  it('keeps nested pnpm workspaces hard even when extension is enabled', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixture/package.json': privateManifest(),
      'packages/a/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
    });
    const topology = await collectTopology(fixture, {
      regionScope: { extendNestedPackageScopes: true },
    });

    expect(topology.extendedPackageScopes).toEqual([]);
    expectSingleBoundary(topology.boundaries, {
      kind: 'workspace-root',
      rootDir: fixture.path('packages/a/fixture'),
    });
  });

  it.each<
    [
      string,
      {
        expectedError: RegExp | string;
        files: Record<string, string>;
        packages?: readonly RawPackageSpec[];
        regionScope: RegionScopeConfig;
      },
    ]
  >([
    [
      'rejects exclude entries that do not match a recognized root',
      {
        expectedError: /does not match an exact governance candidate/u,
        files: {
          ...packageAFiles,
          'packages/a/src/index.ts': 'export const value = 1;\n',
        },
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/a/src/**'],
              'Ordinary directories are not governance roots.',
            ),
          ],
        },
      },
    ],
    [
      'rejects multiple rules that match the same candidate',
      {
        expectedError:
          /Multiple regions\.scope\.exclude rules match nested-package packages\/a\/src\/nested/u,
        files: {
          ...packageAFiles,
          'packages/a/src/nested/package.json': privateManifest(),
        },
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/a/src/**'],
              'All nested scopes.',
            ),
            excludeRule(
              'nested-package',
              ['packages/a/src/nested'],
              'The nested scope.',
            ),
          ],
        },
      },
    ],
    [
      'validates unmatched workspace-package rules before overlap',
      {
        expectedError:
          'regions.scope.exclude[0].include[0] ("packages/missing") does not match an exact governance candidate for kind \'workspace-package\'.',
        files: overlapAppFiles,
        packages: [['packages/app', '@example/app']],
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/missing'],
              'This rule is invalid.',
            ),
          ],
        },
      },
    ],
    [
      'validates each include entry independently for workspace-package rules',
      {
        expectedError:
          'regions.scope.exclude[0].include[1] ("packages/missing") does not match an exact governance candidate for kind \'workspace-package\'.',
        files: packageAFiles,
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/a', 'packages/missing'],
              'Second selector does not exist.',
            ),
          ],
        },
      },
    ],
    [
      'explains when an unmatched nested-package include entry matches a workspace package',
      {
        expectedError:
          "regions.scope.exclude[0].include[1] (\"packages/a\") does not match an exact governance candidate for kind 'nested-package'. Matched workspace package(s): packages/a. Use kind 'workspace-package' to exclude workspace packages.",
        files: {
          ...packageAFiles,
          'packages/a/src/nested/package.json': privateManifest(),
        },
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/a/src/nested', 'packages/a'],
              'Workspace package cannot be matched as a nested package.',
            ),
          ],
        },
      },
    ],
    [
      'explains when a nested-package rule matches a nested pnpm-workspace root with a package manifest',
      {
        expectedError:
          "regions.scope.exclude[0].include[0] (\"packages/a/nested\") does not match an exact governance candidate for kind 'nested-package'. Matched nested workspace root(s): packages/a/nested. Nested workspace roots are fixed boundaries and cannot be excluded with kind 'nested-package'.",
        files: {
          ...packageAFiles,
          'packages/a/nested/package.json': privateManifest(),
          'packages/a/nested/pnpm-workspace.yaml': emptyWorkspaceYaml,
        },
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/a/nested'],
              'Nested pnpm workspace roots are fixed boundaries.',
            ),
          ],
        },
      },
    ],
    [
      'does not expose a workspace-package excluded beneath an active parent as a nested-package candidate',
      {
        expectedError:
          "regions.scope.exclude[1].include[0] (\"packages/excluded\") does not match an exact governance candidate for kind 'nested-package'. Matched workspace package(s): packages/excluded. Use kind 'workspace-package' to exclude workspace packages.",
        files: {
          'package.json': privateManifest('root'),
          'packages/excluded/package.json': privateManifest(),
          'pnpm-workspace.yaml': workspaceYaml('packages/*'),
        },
        packages: [
          ['.', 'root'],
          ['packages/excluded', ''],
        ],
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/excluded'],
              'Excluded as workspace package.',
            ),
            excludeRule(
              'nested-package',
              ['packages/excluded'],
              'Should not match an excluded workspace package.',
            ),
          ],
        },
      },
    ],
    [
      'validates duplicate workspace-package rules before overlap',
      {
        expectedError:
          'Multiple regions.scope.exclude rules match workspace-package packages/app.',
        files: overlapAppFiles,
        packages: [['packages/app', '@example/app']],
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/app'],
              'First matching rule.',
            ),
            excludeRule(
              'workspace-package',
              ['packages/**'],
              'Second matching rule.',
            ),
          ],
        },
      },
    ],
  ])('%s', async (_title, { expectedError, files, packages, regionScope }) => {
    const fixture = await createFixture(files);
    await expect(
      collectTopology(fixture, { packages, regionScope }),
    ).rejects.toThrow(expectedError);
  });

  it('does not match descriptor paths or a different candidate kind', async () => {
    const fixture = await createFixture(packageAFiles);
    for (const rule of [
      excludeRule(
        'workspace-package',
        ['packages/a/package.json'],
        'Descriptor paths are not selectors.',
      ),
      excludeRule(
        'workspace-package',
        ['@example/a'],
        'Package names are not selectors.',
      ),
    ]) {
      await expect(
        collectTopology(fixture, { regionScope: { exclude: [rule] } }),
      ).rejects.toThrow(/does not match an exact governance candidate/u);
    }
  });

  it('allows exact root package exclusion without cascading to descendants', async () => {
    const fixture = await createFixture({
      'packages/app/package.json': privateManifest('@example/app'),
      'pnpm-workspace.yaml': workspaceYaml('packages/app'),
    });
    const topology = await collectTopology(fixture, {
      packages: [
        ['.', 'root'],
        ['packages/app', '@example/app'],
      ],
      regionScope: {
        exclude: [
          excludeRule(
            'workspace-package',
            ['.'],
            'Only the root package is excluded.',
          ),
        ],
      },
    });

    expect(packageNames(topology.packages)).toEqual(['@example/app']);
  });

  it.each<
    [
      string,
      {
        expectedIssue: Record<string, unknown>;
        files: Record<string, string>;
        packages: readonly RawPackageSpec[];
        regionScope?: RegionScopeConfig;
      },
    ]
  >([
    [
      'reports an activated package that is also a non-root workspace root',
      {
        expectedIssue: {
          code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
          filePath: 'packages/app/pnpm-workspace.yaml',
          reason:
            'An activated non-root workspace package is also the root of another workspace.',
        },
        files: overlapAppFiles,
        packages: [['packages/app', '@example/app']],
      },
    ],
    [
      'does not let a nested-package rule suppress activated package overlap',
      {
        expectedIssue: { code: 'LIMINA_WORKSPACE_REGION_OVERLAP' },
        files: overlapAppFiles,
        packages: [['packages/app', '@example/app']],
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/app'],
              'Nested package rules do not remove package identity.',
            ),
          ],
        },
      },
    ],
    [
      'reports an unrelated activated overlap after applying a valid exclusion',
      {
        expectedIssue: {
          code: 'LIMINA_WORKSPACE_REGION_OVERLAP',
          filePath: 'packages/overlap/pnpm-workspace.yaml',
        },
        files: {
          'packages/excluded/package.json':
            privateManifest('@example/excluded'),
          'packages/excluded/pnpm-workspace.yaml': emptyWorkspaceYaml,
          'packages/overlap/package.json': privateManifest('@example/overlap'),
          'packages/overlap/pnpm-workspace.yaml': emptyWorkspaceYaml,
        },
        packages: [
          ['packages/excluded', '@example/excluded'],
          ['packages/overlap', '@example/overlap'],
        ],
        regionScope: {
          exclude: [
            excludeRule(
              'workspace-package',
              ['packages/excluded'],
              'This workspace is checked separately.',
            ),
          ],
        },
      },
    ],
  ])('%s', async (_title, { expectedIssue, files, packages, regionScope }) => {
    const fixture = await createFixture(files);
    await expect(
      collectTopology(fixture, { packages, regionScope }),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining(expectedIssue)],
    });
  });

  it('preserves an excluded overlap boundary and active descendant re-entry', async () => {
    const fixture = await createFixture({
      'packages/parent/fixture/nested/package.json':
        privateManifest('@example/nested'),
      'packages/parent/fixture/nested/src/index.ts':
        'export const nested = true;\n',
      'packages/parent/fixture/package.json':
        privateManifest('@example/fixture'),
      'packages/parent/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'packages/parent/fixture/src/index.ts': 'export const fixture = true;\n',
      'packages/parent/package.json': privateManifest('@example/parent'),
      'pnpm-workspace.yaml': workspaceYaml(
        'packages/parent',
        'packages/parent/fixture',
        'packages/parent/fixture/nested',
      ),
    });
    const topology = await collectTopology(fixture, {
      packages: [
        ['packages/parent', '@example/parent'],
        ['packages/parent/fixture', '@example/fixture'],
        ['packages/parent/fixture/nested', '@example/nested'],
      ],
      regionScope: {
        exclude: [
          excludeRule(
            'workspace-package',
            ['packages/parent/fixture'],
            'The nested workspace is checked separately.',
          ),
        ],
      },
    });
    const pathIndex = new WorkspaceRegionPathIndex(
      topology as ValidatedWorkspaceContext,
    );
    const fixtureEntry = fixture.path('packages/parent/fixture/src/index.ts');
    const nestedEntry = fixture.path(
      'packages/parent/fixture/nested/src/index.ts',
    );

    expect(packageNames(topology.rawPackages)).toEqual([
      '@example/parent',
      '@example/fixture',
      '@example/nested',
    ]);
    expect(packageNames(topology.packages)).toEqual([
      '@example/parent',
      '@example/nested',
    ]);
    expectSingleBoundary(topology.boundaries, {
      kind: 'workspace-root',
      rootDir: fixture.path('packages/parent/fixture'),
    });
    expect(pathIndex.findPackageForPath(fixtureEntry)).toBeNull();
    expect(pathIndex.findBoundaryForPath(fixtureEntry)).toMatchObject({
      kind: 'workspace-root',
      rootDir: fixture.path('packages/parent/fixture'),
    });
    expect(pathIndex.findPackageForPath(nestedEntry)?.name).toBe(
      '@example/nested',
    );
    expect(pathIndex.findBoundaryForPath(nestedEntry)).toBeNull();
  });

  it.each<
    [
      string,
      {
        checkExtendedEmpty?: boolean;
        exclusionReason: string;
        files: Record<string, string>;
        regionScope: RegionScopeConfig;
      },
    ]
  >([
    [
      'turns an excluded extended scope into a hard boundary',
      {
        checkExtendedEmpty: true,
        exclusionReason: 'Nested fixture scope is not part of this run.',
        files: {
          ...packageAFiles,
          'packages/a/src/nested/package.json': privateManifest(),
        },
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/a/src/nested/**'],
              'Nested fixture scope is not part of this run.',
            ),
          ],
          extendNestedPackageScopes: true,
        },
      },
    ],
    [
      'stops traversal below an excluded nested-package candidate',
      {
        exclusionReason: 'Nested fixtures are checked separately.',
        files: {
          ...packageAFiles,
          'packages/a/src/nested/fixture/pnpm-workspace.yaml':
            emptyWorkspaceYaml,
          'packages/a/src/nested/package.json': privateManifest(),
        },
        regionScope: {
          exclude: [
            excludeRule(
              'nested-package',
              ['packages/a/src/nested'],
              'Nested fixtures are checked separately.',
            ),
          ],
        },
      },
    ],
  ])(
    '%s',
    async (
      _title,
      { checkExtendedEmpty, exclusionReason, files, regionScope },
    ) => {
      const fixture = await createFixture(files);
      const topology = await collectTopology(fixture, { regionScope });

      if (checkExtendedEmpty) {
        expect(topology.extendedPackageScopes).toEqual([]);
      }
      expectSingleBoundary(topology.boundaries, {
        excluded: true,
        exclusionReason,
        kind: 'package-scope',
        rootDir: fixture.path('packages/a/src/nested'),
      });
    },
  );

  it('keeps activated descendants when only their parent package scope is excluded', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixtures/child/package.json':
        privateManifest('@example/child'),
      'packages/a/fixtures/package.json': privateManifest(),
      'pnpm-workspace.yaml': workspaceYaml(
        'packages/*',
        'packages/*/fixtures/*',
      ),
    });
    const topology = await collectTopology(fixture, {
      packages: [
        ['packages/a', '@example/a'],
        ['packages/a/fixtures/child', '@example/child'],
      ],
      regionScope: {
        exclude: [
          excludeRule(
            'nested-package',
            ['packages/a/fixtures'],
            'Fixture container is an accepted package boundary.',
          ),
        ],
      },
    });
    const pathIndex = new WorkspaceRegionPathIndex(
      topology as ValidatedWorkspaceContext,
    );

    expect(packageNames(topology.packages)).toEqual([
      '@example/a',
      '@example/child',
    ]);
    expectSingleBoundary(topology.boundaries, {
      excluded: true,
      exclusionReason: 'Fixture container is an accepted package boundary.',
      rootDir: fixture.path('packages/a/fixtures'),
    });
    expect(
      pathIndex.isInsideActivatedRegion(
        path.join(fixture.rootDir, 'packages/a/fixtures/child/src/index.ts'),
      ),
    ).toBe(true);
  });

  it('excludes the root package without hiding deeper workspace packages', async () => {
    const fixture = await createFixture({
      'packages/child/package.json': privateManifest('@example/child'),
      'packages/child/src/nested/package.json': privateManifest(),
      'packages/package.json': privateManifest(),
      'tools/fixture/package.json': privateManifest(),
    });
    const topology = await collectTopology(fixture, {
      packages: [
        ['.', 'root'],
        ['packages/child', '@example/child'],
      ],
      regionScope: {
        exclude: [
          excludeRule(
            'workspace-package',
            ['.'],
            'Root tooling is checked separately.',
          ),
        ],
      },
    });
    const pathIndex = new WorkspaceRegionPathIndex(
      topology as ValidatedWorkspaceContext,
    );

    expect(packageNames(topology.packages)).toEqual(['@example/child']);
    expectSingleBoundary(topology.boundaries, {
      excluded: false,
      kind: 'package-scope',
      rootDir: fixture.path('packages/child/src/nested'),
    });
    expect(
      pathIndex.isInsideActivatedRegion(
        path.join(fixture.rootDir, 'scripts/release.ts'),
      ),
    ).toBe(false);
    expect(
      pathIndex.isInsideActivatedRegion(
        path.join(fixture.rootDir, 'packages/child/src/index.ts'),
      ),
    ).toBe(true);
  });

  it('does not extend a nameless excluded workspace package beneath an active parent', async () => {
    const fixture = await createFixture({
      'package.json': privateManifest('root'),
      'packages/excluded/package.json': privateManifest(),
      'packages/excluded/src/index.ts': 'export const value = 1;\n',
      'pnpm-workspace.yaml': workspaceYaml('packages/*'),
    });
    const topology = await collectTopology(fixture, {
      packages: [
        ['.', 'root'],
        ['packages/excluded', ''],
      ],
      regionScope: {
        exclude: [
          excludeRule(
            'workspace-package',
            ['packages/excluded'],
            'Excluded workspace package.',
          ),
        ],
        extendNestedPackageScopes: true,
      },
    });
    const pathIndex = new WorkspaceRegionPathIndex(
      topology as ValidatedWorkspaceContext,
    );

    expect(topology.extendedPackageScopes).toEqual([]);
    expectSingleBoundary(topology.boundaries, {
      excluded: false,
      kind: 'package-scope',
      rootDir: fixture.path('packages/excluded'),
    });
    expect(
      pathIndex.isInsideActivatedRegion(
        fixture.path('packages/excluded/src/index.ts'),
      ),
    ).toBe(false);
  });

  it('does not list a nested workspace while discovering the parent island', async () => {
    const fixture = await createFixture({
      ...packageAFiles,
      'packages/a/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
    });
    const provider = vi.fn(async () => {
      throw new Error('pnpm list unavailable');
    });
    const topology = await collectTopology(fixture, { provider });

    expect(provider).not.toHaveBeenCalled();
    expectSingleBoundary(topology.boundaries, {
      inspection: {
        reason: nestedWorkspaceExclusionReason,
        status: 'excluded',
      },
      kind: 'workspace-root',
      rootDir: fixture.path('packages/a/fixture'),
    });
  });
});
