import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import {
  createTemporaryDirectory,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder } from './helpers/metrics';
import {
  createFixturePathResolver,
  toPortablePath,
  toPortableRelativePath,
} from './helpers/path';

type PackageEntry = readonly [relativeDirectory: string, name: string];

interface ValidationFixture {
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
const defaultConfigModule = 'export default {};\n';

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function privateManifest(name: string): string {
  return json({ name, private: true });
}

function outputsTsconfig(outDirectory: string): string {
  return json({ liminaOptions: { outputs: { outDir: outDirectory } } });
}

const privateAppFiles: Record<string, string> = {
  'packages/app/package.json': privateManifest('@fixture/app'),
};

const overlapFixtureFiles: Record<string, string> = {
  'packages/parent/fixture/package.json': privateManifest('@fixture/fixture'),
  'packages/parent/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
  'packages/parent/package.json': privateManifest('@fixture/parent'),
};

async function createManagedDirectory(prefix: string): Promise<string> {
  const rootDirectory = await createTemporaryDirectory(prefix);
  cleanups.push(() => rm(rootDirectory, { force: true, recursive: true }));
  return rootDirectory;
}

function createGovernanceConfig(rootDirectory: string): ResolvedLiminaConfig {
  return withFixtureGovernanceRoot({
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
  });
}

async function createFixture(
  files: Record<string, string> = {},
): Promise<ValidationFixture> {
  const rootDirectory = await createManagedDirectory(
    'limina-workspace-validation-',
  );
  const fixturePath = createFixturePathResolver(rootDirectory);
  const allFiles: Record<string, string> = {
    'limina.config.mjs': defaultConfigModule,
    'package.json': privateManifest('fixture-root'),
    'pnpm-workspace.yaml': emptyWorkspaceYaml,
    ...files,
  };
  for (const [relativePath, content] of Object.entries(allFiles)) {
    await writeText(fixturePath(relativePath), content);
  }

  return {
    config: withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: rootDirectory,
    }),
    path: fixturePath,
    rootDir: rootDirectory,
  };
}

async function createAliasedPackageFixture(): Promise<ValidationFixture> {
  const fixture = await createFixture({
    'packages/real/package.json': privateManifest('@fixture/real'),
  });
  await symlink(fixture.path('packages/real'), fixture.path('packages/alias'));
  return fixture;
}

async function createExcludedOverlapOutputFixture(
  extraFiles: Record<string, string> = {},
): Promise<ValidationFixture> {
  const fixture = await createFixture({
    ...overlapFixtureFiles,
    ...extraFiles,
  });
  setPackageOutput(fixture.config, 'packages/parent/fixture');
  excludeWorkspacePackages(
    fixture.config,
    ['packages/parent/fixture'],
    'The nested workspace is checked separately.',
  );
  return fixture;
}

async function createExternalOutputContainer(prefix: string): Promise<{
  container: string;
  packageRoot: string;
  repoRoot: string;
}> {
  const container = await createManagedDirectory(prefix);
  const repoRoot = path.join(container, 'repo');
  const packageRoot = path.join(repoRoot, 'packages/a');
  await writeFiles(repoRoot, {
    'limina.config.mjs': defaultConfigModule,
    'package.json': privateManifest('@fixture/root'),
    'packages/a/package.json': privateManifest('@fixture/a'),
    'packages/a/tsconfig.json': outputsTsconfig('../../../artifacts/a'),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
  });
  return { container, packageRoot, repoRoot };
}

function workspacePackage(directory: string, name: string): WorkspacePackage {
  return { directory, manifest: { name, private: true }, name };
}

function validateFixture(
  fixture: ValidationFixture,
  packages: readonly PackageEntry[] = [['packages/app', '@fixture/app']],
) {
  return collectValidatedWorkspaceContext({
    config: fixture.config,
    rawPackages: packages.map(([relativeDirectory, name]) =>
      workspacePackage(fixture.path(relativeDirectory), name),
    ),
  });
}

function setPackageOutput(
  config: ResolvedLiminaConfig,
  outDirectory: string,
): void {
  config.package = {
    entries: [{ checks: [], name: '@fixture/output', outDir: outDirectory }],
  };
}

function excludeWorkspacePackages(
  config: ResolvedLiminaConfig,
  include: string[],
  reason: string,
): void {
  (config.regions ??= {}).scope = {
    exclude: [{ include, kind: 'workspace-package', reason }],
  };
}

async function expectValidationIssue(
  validation: Promise<unknown>,
  issue: Record<string, unknown>,
): Promise<void> {
  await expect(validation).rejects.toMatchObject({
    issues: [expect.objectContaining(issue)],
  });
}

function expectOutputAuthority(
  context: Awaited<ReturnType<typeof collectValidatedWorkspaceContext>>,
  sourceConfigPath: string,
  expected: {
    logicalEntryKind?: string;
    logicalMutationRoot?: string;
    outputRoot: string;
    trustedBaseLogicalPath: string;
  },
): void {
  const capability = context.outputMutationAuthorities?.get(
    toPortablePath(sourceConfigPath),
  );

  expect(toPortablePath(capability?.outputRoot ?? '')).toBe(
    toPortablePath(expected.outputRoot),
  );
  if (expected.logicalMutationRoot !== undefined) {
    expect(
      toPortablePath(capability?.authority.logicalMutationRoot ?? ''),
    ).toBe(toPortablePath(expected.logicalMutationRoot));
  }
  expect(
    toPortablePath(capability?.authority.trustedBaseLogicalPath ?? ''),
  ).toBe(toPortablePath(expected.trustedBaseLogicalPath));
  if (expected.logicalEntryKind !== undefined) {
    expect(capability?.authority.trustedBaseIdentity.logicalEntry.kind).toBe(
      expected.logicalEntryKind,
    );
  }
}

describe('validated workspace context', () => {
  it('blocks lexical package aliases with the same canonical identity', async () => {
    const fixture = await createAliasedPackageFixture();

    await expectValidationIssue(
      validateFixture(fixture, [
        ['packages/real', '@fixture/real'],
        ['packages/alias', '@fixture/alias'],
      ]),
      {
        code: 'LIMINA_WORKSPACE_PACKAGE_IDENTITY_CONFLICT',
        filePath: 'packages/real/package.json',
      },
    );
  });

  it('validates canonical identity after lexical package exclusion', async () => {
    const fixture = await createAliasedPackageFixture();
    excludeWorkspacePackages(
      fixture.config,
      ['packages/alias'],
      'The alias is not a separate package owner.',
    );

    const context = await validateFixture(fixture, [
      ['packages/real', '@fixture/real'],
      ['packages/alias', '@fixture/alias'],
    ]);

    expect(context.rawPackages).toHaveLength(2);
    expect(context.packages.map((packageEntry) => packageEntry.name)).toEqual([
      '@fixture/real',
    ]);
    expect(context.packageIdentities).toEqual([
      expect.objectContaining({ displayDirectory: 'packages/real' }),
    ]);
  });

  it('keeps config-relative parent selectors for external package exclusions', async () => {
    const fixture = await createFixture();
    const externalRoot = await createManagedDirectory(
      'limina-external-package-',
    );
    await writeText(
      path.join(externalRoot, 'package.json'),
      privateManifest('@fixture/external'),
    );
    excludeWorkspacePackages(
      fixture.config,
      [toPortableRelativePath(fixture.rootDir, externalRoot)],
      'The external package is checked separately.',
    );

    const context = await collectValidatedWorkspaceContext({
      config: fixture.config,
      rawPackages: [workspacePackage(externalRoot, '@fixture/external')],
    });

    expect(context.rawPackages).toHaveLength(1);
    expect(context.packages).toEqual([]);
  });

  it('uses canonical identity for owner lookup while preserving lexical package display', async () => {
    const fixture = await createFixture();
    const physicalRoot = await createManagedDirectory(
      'limina-physical-package-',
    );
    await writeFiles(physicalRoot, {
      'package.json': privateManifest('@fixture/external'),
      'src/index.ts': 'export {};\n',
    });
    await mkdir(fixture.path('packages'), { recursive: true });
    await symlink(physicalRoot, fixture.path('packages/external'));

    const context = await validateFixture(fixture, [
      ['packages/external', '@fixture/external'],
    ]);
    const pathIndex = new WorkspaceRegionPathIndex(context);

    expect(context.packageIdentities[0]?.displayDirectory).toBe(
      'packages/external',
    );
    expect(
      pathIndex.findPackageForPath(path.join(physicalRoot, 'src/index.ts'))
        ?.name,
    ).toBe('@fixture/external');
  });

  it('memoizes projected canonical paths and positive and negative region lookups', async () => {
    const fixture = await createFixture(privateAppFiles);
    const context = await validateFixture(fixture);
    const metrics = createTestMetricsRecorder();
    const pathIndex = new WorkspaceRegionPathIndex(context, metrics);
    const packageFile = fixture.path('packages/app/src/index.ts');
    const outsideFile = path.join(fixture.rootDir, '..', 'outside.ts');

    expect(pathIndex.findPackageForPath(packageFile)?.name).toBe(
      '@fixture/app',
    );
    expect(pathIndex.findBoundaryForPath(packageFile)).toBeNull();
    expect(pathIndex.findPackageForPath(packageFile)?.name).toBe(
      '@fixture/app',
    );
    expect(pathIndex.findBoundaryForPath(packageFile)).toBeNull();
    expect(pathIndex.findPackageForPath(outsideFile)).toBeNull();
    expect(pathIndex.findPackageForPath(outsideFile)).toBeNull();

    const snapshot = metrics.snapshot();
    const metricCount = (name: string, kind?: string): number =>
      snapshot.find(
        (metric) =>
          metric.name === name && (kind === undefined || metric.kind === kind),
      )?.count ?? 0;

    expect(metricCount('canonical-path')).toBe(
      metricCount('canonical-path-cache-miss'),
    );
    expect(metricCount('canonical-path-cache-hit')).toBe(0);
    expect(
      metricCount('provider-cache-hit', 'package-boundary'),
    ).toBeGreaterThan(0);
    expect(metricCount('provider-cache-miss', 'package-boundary')).toBe(2);
    expect(metricCount('workspace-negative-lookup')).toBeGreaterThan(0);
    expect(
      metricCount('workspace-path-classification-miss', 'package-boundary'),
    ).toBe(2);
    expect(
      metricCount('workspace-path-classification-hit', 'package-boundary'),
    ).toBe(4);
    expect(metricCount('workspace-path-trie-segment-visit')).toBeGreaterThan(2);
  });

  it.each([
    ['config root', '.'],
    ['config ancestor', '..'],
    ['internal namespace', '.limina'],
    ['activated package root', 'packages/app'],
    ['activated package ancestor', 'packages'],
  ])(
    'rejects a package output rooted at the %s',
    async (_label, outDirectory) => {
      const fixture = await createFixture(privateAppFiles);
      setPackageOutput(fixture.config, outDirectory);

      await expectValidationIssue(validateFixture(fixture), {
        code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
        task: 'workspace:validate',
      });
    },
  );

  it.each(['packages/app/dist', '../shared/dist'])(
    'accepts a dedicated package artifact output at %s',
    async (outDirectory) => {
      const fixture = await createFixture(privateAppFiles);
      setPackageOutput(fixture.config, outDirectory);
      const context = await validateFixture(fixture);

      expect(context.outputRoots).toEqual([fixture.path(outDirectory)]);
    },
  );

  it('keeps hidden configs out of region inputs and output authority until selected', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': '{}',
      'packages/app/.tools/tsconfig.json': outputsTsconfig('../generated'),
      'packages/app/.tools/.cache/tsconfig.json': outputsTsconfig('../..'),
      'packages/app/.cache/tsconfig.build.json': outputsTsconfig('..'),
      'packages/app/generated/tsconfig.json': '{}',
    });
    const automatic = await validateFixture(fixture);
    expect(automatic.sourceConfigPaths).toEqual([
      fixture.path('packages/app/generated/tsconfig.json'),
      fixture.path('packages/app/tsconfig.json'),
    ]);
    expect(automatic.outputRoots).toEqual([]);
    expect(automatic.outputMutationAuthorities?.size).toBe(0);

    fixture.config.regions = {
      checkers: { tsc: { include: ['packages/app/*.tools/**/tsconfig.json'] } },
    };
    const selected = await validateFixture(fixture);
    expect(selected.sourceConfigPaths).toEqual([
      fixture.path('packages/app/.tools/tsconfig.json'),
      fixture.path('packages/app/tsconfig.json'),
    ]);
    expect(selected.outputRoots).toEqual([
      fixture.path('packages/app/generated'),
    ]);
    expect(
      selected.outputMutationAuthorities?.has(
        fixture.path('packages/app/.tools/tsconfig.json'),
      ),
    ).toBe(true);
  });

  it('allows transitive solution references into dot directories without admitting siblings', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': json({
        files: [],
        references: [{ path: './.tools' }],
      }),
      'packages/app/.tools/tsconfig.json': json({
        files: [],
        references: [{ path: './.inner/tsconfig.lib.json' }],
      }),
      'packages/app/.tools/.inner/tsconfig.lib.json': outputsTsconfig('dist'),
      'packages/app/.tools/.inner/tsconfig.other.json':
        outputsTsconfig('../../..'),
    });
    const context = await validateFixture(fixture);
    expect(context.sourceConfigPaths).toEqual([
      fixture.path('packages/app/.tools/.inner/tsconfig.lib.json'),
      fixture.path('packages/app/.tools/tsconfig.json'),
      fixture.path('packages/app/tsconfig.json'),
    ]);
    expect(context.outputRoots).toEqual([
      fixture.path('packages/app/.tools/.inner/dist'),
    ]);
    fixture.config.regions = {
      checkers: { auto: { exclude: ['packages/app/tsconfig.json'] } },
    };
    expect((await validateFixture(fixture)).outputRoots).toEqual([]);
  });

  it('separates visible descriptors from output declarations of active projects', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': outputsTsconfig('dist'),
      'packages/app/tools/tsconfig.json': outputsTsconfig('../generated'),
      'packages/app/tsconfig.unused.json': outputsTsconfig('..'),
      'packages/app/generated/tsconfig.json': '{}',
    });
    const producer = 'packages/app/tools/tsconfig.json';
    const auto = { exclude: [producer] };
    fixture.config.regions = { checkers: { auto } };
    const skipped = await validateFixture(fixture);
    expect(skipped.sourceConfigPaths).toContain(fixture.path(producer));
    expect(skipped.sourceConfigPaths).toContain(
      fixture.path('packages/app/generated/tsconfig.json'),
    );
    expect(skipped.outputRoots).toEqual([fixture.path('packages/app/dist')]);
    expect(skipped.outputMutationAuthorities?.has(fixture.path(producer))).toBe(
      false,
    );
    fixture.config.regions = {
      checkers: { auto, tsc: { include: [producer] } },
    };
    const named = await validateFixture(fixture);
    expect(named.outputRoots).toEqual([
      fixture.path('packages/app/dist'),
      fixture.path('packages/app/generated'),
    ]);
    expect(named.outputMutationAuthorities?.has(fixture.path(producer))).toBe(
      true,
    );
    expect(named.sourceConfigPaths).not.toContain(
      fixture.path('packages/app/generated/tsconfig.json'),
    );
  });

  it('admits a solution member by physical identity but never through an output path', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': json({
        files: [],
        references: [{ path: './alias/tsconfig.lib.json' }],
      }),
      'packages/app/real/tsconfig.lib.json': outputsTsconfig('../product'),
    });
    const alias = fixture.path('packages/app/alias');
    const member = fixture.path('packages/app/alias/tsconfig.lib.json');
    await symlink(fixture.path('packages/app/real'), alias, 'junction');
    const context = await validateFixture(fixture);
    expect(
      new WorkspaceRegionPathIndex(context).isSourceConfigPath(member),
    ).toBe(true);
    expect(context.outputRoots).toEqual([fixture.path('packages/app/product')]);
    expect(context.outputMutationAuthorities?.has(member)).toBe(true);

    setPackageOutput(fixture.config, 'packages/app/generated');
    await mkdir(fixture.path('packages/app/generated'));
    await symlink(
      fixture.path('packages/app/real'),
      fixture.path('packages/app/generated/alias'),
      'junction',
    );
    await writeText(
      fixture.path('packages/app/tsconfig.json'),
      json({
        files: [],
        references: [{ path: './generated/alias/tsconfig.lib.json' }],
      }),
    );
    const excluded = await validateFixture(fixture);
    expect(excluded.outputRoots).toEqual([
      fixture.path('packages/app/generated'),
    ]);
    expect(
      new WorkspaceRegionPathIndex(excluded).isSourceConfigPath(
        fixture.path('packages/app/generated/alias/tsconfig.lib.json'),
      ),
    ).toBe(false);
  });

  it('keeps a shared output cut while switching write authority to the remaining producer', async () => {
    const first = 'packages/app/a/tsconfig.json';
    const second = 'packages/app/b/tsconfig.json';
    const fixture = await createFixture({
      ...privateAppFiles,
      [first]: outputsTsconfig('../product'),
      [second]: outputsTsconfig('../product'),
    });
    const product = fixture.path('packages/app/product');
    const both = await validateFixture(fixture);
    expect(both.outputRoots).toEqual([product]);
    expect(both.outputMutationAuthorities?.size).toBe(2);
    for (const [excluded, active] of [
      [first, second],
      [second, first],
    ] as const) {
      fixture.config.regions = { checkers: { auto: { exclude: [excluded] } } };
      const current = await validateFixture(fixture);
      expect(current.outputRoots).toEqual([product]);
      expect(current.outputMutationAuthorities?.keys().toArray()).toEqual([
        fixture.path(active),
      ]);
      const index = new WorkspaceRegionPathIndex(current);
      expect(
        index.classifyPath(fixture.path('packages/app/product/entry.ts')).output
          ?.declaredBy,
      ).toEqual([fixture.path(active)]);
    }
  });

  it('follows only solution references, including when the root inherits its inputs', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': json({
        extends: './base.json',
        references: [{ path: './tools' }],
      }),
      'packages/app/base.json': json({ include: ['src/*.ts'] }),
      'packages/app/src/main.ts': 'export {};',
      'packages/app/tools/tsconfig.json': outputsTsconfig('../product'),
    });
    const producer = 'packages/app/tools/tsconfig.json';
    fixture.config.regions = { checkers: { auto: { exclude: [producer] } } };
    expect((await validateFixture(fixture)).outputRoots).toEqual([]);
    await writeText(
      fixture.path('packages/app/base.json'),
      json({ files: [] }),
    );
    const selected = await validateFixture(fixture);
    expect(selected.outputRoots).toEqual([
      fixture.path('packages/app/product'),
    ]);
    expect(
      selected.outputMutationAuthorities?.has(fixture.path(producer)),
    ).toBe(true);
  });

  it('only reports unsafe declarations that survive output visibility changes', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': outputsTsconfig('generated'),
      'packages/app/generated/tsconfig.json': outputsTsconfig('..'),
    });
    const selected = await validateFixture(fixture);
    expect(selected.outputRoots).toEqual([
      fixture.path('packages/app/generated'),
    ]);
    fixture.config.regions = {
      checkers: { auto: { exclude: ['packages/app/tsconfig.json'] } },
    };
    await expectValidationIssue(validateFixture(fixture), {
      code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
    });
  });

  it('withdraws hidden output authority when another output removes the referring solution', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/tsconfig.json': outputsTsconfig('generated'),
      'packages/app/generated/tsconfig.json': json({
        files: [],
        references: [{ path: '../.tools' }],
      }),
      'packages/app/.tools/tsconfig.json': outputsTsconfig('../real'),
      'packages/app/real/tsconfig.json': '{}',
    });
    const context = await validateFixture(fixture);
    expect(context.outputRoots).toEqual([
      fixture.path('packages/app/generated'),
    ]);
    expect(context.sourceConfigPaths).toEqual([
      fixture.path('packages/app/real/tsconfig.json'),
      fixture.path('packages/app/tsconfig.json'),
    ]);
  });

  it('allows an output at an excluded overlap boundary without an active descendant', async () => {
    const fixture = await createExcludedOverlapOutputFixture();
    const context = await validateFixture(fixture, [
      ['packages/parent', '@fixture/parent'],
      ['packages/parent/fixture', '@fixture/fixture'],
    ]);

    expect(context.packages.map((packageEntry) => packageEntry.name)).toEqual([
      '@fixture/parent',
    ]);
    expect(context.outputRoots).toEqual([
      fixture.path('packages/parent/fixture'),
    ]);
  });

  it('rejects an output containing an active descendant of an excluded overlap', async () => {
    const fixture = await createExcludedOverlapOutputFixture({
      'packages/parent/fixture/nested/package.json':
        privateManifest('@fixture/nested'),
    });

    await expectValidationIssue(
      validateFixture(fixture, [
        ['packages/parent', '@fixture/parent'],
        ['packages/parent/fixture', '@fixture/fixture'],
        ['packages/parent/fixture/nested', '@fixture/nested'],
      ]),
      {
        code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
        reason: 'The output root equals or contains an activated package root.',
      },
    );
  });

  it.each([
    ['package.json', { name: 'nested' }, 'package-scope'],
    ['package.json', { workspaces: [] }, 'workspace-root'],
    ['pnpm-workspace.yaml', emptyWorkspaceYaml, 'workspace-root'],
  ])('retains the boundary of linked %s (%j)', async (name, data, kind) => {
    const fixture = await createFixture({
      'descriptor-data': typeof data === 'string' ? data : json(data),
      'packages/app/nested/tsconfig.json': json({ files: ['value.ts'] }),
      'packages/app/nested/value.ts': 'export const value = 1;',
      'packages/app/package.json': json({ name: '@fixture/app' }),
    });
    await symlink(
      fixture.path('descriptor-data'),
      fixture.path('packages/app/nested', name),
    );
    const context = await validateFixture(fixture);

    expect(context.boundaries).toEqual([
      expect.objectContaining({
        kind,
        rootDir: fixture.path('packages/app/nested'),
      }),
    ]);
    expect(context.sourceConfigPaths).toEqual([]);
    expect(
      new WorkspaceRegionPathIndex(context).classifyPath(
        fixture.path('packages/app/nested/value.ts'),
      ),
    ).toMatchObject({ boundary: { kind }, package: null });
  });

  it('does not admit linked configs or traverse directory aliases', async () => {
    const fixture = await createFixture({
      'config-data': json({ files: ['value.ts'] }),
      'outside/tsconfig.json': json({ files: [] }),
      'packages/app/package.json': json({ name: '@fixture/app' }),
      'packages/app/value.ts': 'export const value = 1;',
    });
    await symlink(
      fixture.path('config-data'),
      fixture.path('packages/app/tsconfig.json'),
    );
    await symlink(
      fixture.path('outside'),
      fixture.path('packages/app/alias'),
      'dir',
    );
    const context = await validateFixture(fixture);

    expect(context.sourceConfigPaths).toEqual([]);
  });

  it.each(['missing', 'directory'])(
    'rejects a descriptor linked to a %s target',
    async (target) => {
      const fixture = await createFixture({
        'packages/app/nested/value.ts': 'export const value = 1;',
        'packages/app/package.json': json({ name: '@fixture/app' }),
      });
      await symlink(
        fixture.path(target === 'missing' ? 'missing' : 'packages/app'),
        fixture.path('packages/app/nested/package.json'),
      );

      await expect(validateFixture(fixture)).rejects.toThrow();
    },
  );

  it('never reads tsconfig output declarations behind a nested workspace boundary', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/fixture/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'packages/app/fixture/tsconfig.json': outputsTsconfig('../../..'),
    });
    const context = await validateFixture(fixture);

    expect(context.sourceConfigPaths).toEqual([]);
    expect(context.boundaries).toEqual([
      expect.objectContaining({
        kind: 'workspace-root',
        rootDir: fixture.path('packages/app/fixture'),
      }),
    ]);
  });

  it('never reads tsconfig output declarations inside unconditional package output', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/generated/tsconfig.json': outputsTsconfig('../../..'),
    });
    setPackageOutput(fixture.config, 'packages/app/generated');
    const context = await validateFixture(fixture);

    expect(context.sourceConfigPaths).toEqual([]);
    expect(context.outputRoots).toEqual([
      fixture.path('packages/app/generated'),
    ]);
  });

  it('excludes package descriptors when their link or target is inside an output', async () => {
    const fixture = await createFixture({
      'packages/app/dist-next/manifest': json({ name: 'source' }),
      'packages/app/dist-other/package.json': json({ name: 'sibling' }),
      'packages/app/dist/..artifacts/manifest': json({ name: 'generated' }),
      'packages/app/package.json': json({ name: '@fixture/app' }),
      'packages/app/tsconfig.json': outputsTsconfig('./dist'),
    });
    await symlink(
      fixture.path('packages/app/dist-next/manifest'),
      fixture.path('packages/app/dist/package.json'),
    );
    await symlink(
      fixture.path('packages/app/dist/..artifacts/manifest'),
      fixture.path('packages/app/dist-next/package.json'),
    );
    const context = await validateFixture(fixture);

    expect(context.boundaries.map((boundary) => boundary.rootDir)).toEqual([
      fixture.path('packages/app/dist-other'),
    ]);
  });

  it('rejects a mechanically discovered output parent symlink', async () => {
    const fixture = await createFixture();
    const physicalRoot = await createManagedDirectory(
      'limina-output-physical-package-',
    );
    await writeFiles(physicalRoot, {
      'generated/tsconfig.json': json({ compilerOptions: { noEmit: true } }),
      'package.json': privateManifest('@fixture/external'),
    });
    await symlink(physicalRoot, fixture.path('alias'));
    setPackageOutput(fixture.config, 'alias/generated');

    await expectValidationIssue(
      collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [workspacePackage(physicalRoot, '@fixture/external')],
      }),
      { code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID' },
    );
  });

  it('authenticates a package-local output through a symlinked workspace root', async () => {
    const container = await createManagedDirectory(
      'limina-symlinked-workspace-',
    );
    const physicalRoot = path.join(container, 'workspace');
    const logicalRoot = path.join(container, 'workspace-link');
    await writeFiles(physicalRoot, {
      'limina.config.mjs': defaultConfigModule,
      'package.json': privateManifest('@fixture/root'),
      'pnpm-workspace.yaml': emptyWorkspaceYaml,
      'tsconfig.json': outputsTsconfig('./dist'),
    });
    await symlink(physicalRoot, logicalRoot);

    const context = await collectValidatedWorkspaceContext({
      config: createGovernanceConfig(logicalRoot),
      rawPackages: [workspacePackage(logicalRoot, '@fixture/root')],
    });

    expectOutputAuthority(context, path.join(logicalRoot, 'tsconfig.json'), {
      logicalEntryKind: 'symlink',
      outputRoot: path.join(logicalRoot, 'dist'),
      trustedBaseLogicalPath: logicalRoot,
    });
  });

  it('authenticates output below a symlinked activated package root', async () => {
    const fixture = await createFixture();
    const physicalPackage = fixture.path('physical/app');
    const logicalPackage = fixture.path('packages/app');
    await writeFiles(physicalPackage, {
      'package.json': privateManifest('@fixture/app'),
      'tsconfig.json': outputsTsconfig('./dist'),
    });
    await mkdir(path.dirname(logicalPackage), { recursive: true });
    await symlink(physicalPackage, logicalPackage);

    const context = await validateFixture(fixture);

    expectOutputAuthority(context, path.join(logicalPackage, 'tsconfig.json'), {
      logicalEntryKind: 'symlink',
      outputRoot: path.join(logicalPackage, 'dist'),
      trustedBaseLogicalPath: logicalPackage,
    });
  });

  it('signs an exact authority for a missing external output under ordinary parents', async () => {
    const { container, packageRoot, repoRoot } =
      await createExternalOutputContainer('limina-external-output-');
    const outputRoot = path.join(container, 'artifacts/a');
    const context = await collectValidatedWorkspaceContext({
      config: createGovernanceConfig(repoRoot),
      rawPackages: [workspacePackage(packageRoot, '@fixture/a')],
    });

    expectOutputAuthority(context, path.join(packageRoot, 'tsconfig.json'), {
      logicalMutationRoot: outputRoot,
      outputRoot,
      trustedBaseLogicalPath: container,
    });
  });

  it('does not sign an external output authority through an existing parent symlink', async () => {
    const { container, packageRoot, repoRoot } =
      await createExternalOutputContainer('limina-external-output-link-');
    const externalRoot = path.join(container, 'external');
    const markerPath = path.join(externalRoot, 'marker.txt');
    await writeText(markerPath, 'external marker\n');
    await symlink(externalRoot, path.join(container, 'artifacts'));

    await expectValidationIssue(
      collectValidatedWorkspaceContext({
        config: createGovernanceConfig(repoRoot),
        rawPackages: [workspacePackage(packageRoot, '@fixture/a')],
      }),
      { code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID' },
    );
    await expect(readFile(markerPath, 'utf8')).resolves.toBe(
      'external marker\n',
    );
  });

  it('applies cross-island outputs in one workspace-global fixed point', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': privateManifest('@fixture/a'),
      'packages/a/tsconfig.json': outputsTsconfig('../b/generated'),
      'packages/b/generated/pnpm-workspace.yaml': emptyWorkspaceYaml,
      'packages/b/package.json': privateManifest('@fixture/b'),
    });
    const context = await validateFixture(fixture, [
      ['packages/a', '@fixture/a'],
      ['packages/b', '@fixture/b'],
    ]);
    const expectedBoundaries = expect.arrayContaining([
      expect.objectContaining({
        path: fixture.path('packages/b/generated/pnpm-workspace.yaml'),
      }),
    ]);

    expect(context.outputRoots).toEqual([fixture.path('packages/b/generated')]);
    expect(context.sourceConfigPaths).toEqual([
      fixture.path('packages/a/tsconfig.json'),
    ]);
    expect(context.descriptorCandidates).not.toEqual(expectedBoundaries);
    expect(context.boundaries).toEqual([]);
  });

  it.each([
    [
      'self-output',
      { 'packages/app/config/tsconfig.json': outputsTsconfig('.') },
    ],
    [
      'mutual-output',
      {
        'packages/app/a/tsconfig.json': outputsTsconfig('../b'),
        'packages/app/b/tsconfig.json': outputsTsconfig('../a'),
      },
    ],
  ])('reports a %s visibility cycle', async (_kind, files) => {
    const fixture = await createFixture({ ...privateAppFiles, ...files });

    const declarations = Object.keys(files).map((file) =>
      expect.stringContaining(file),
    );
    await expectValidationIssue(validateFixture(fixture), {
      code: 'LIMINA_WORKSPACE_OUTPUT_CYCLE',
      evidence: [
        expect.objectContaining({
          lines: expect.arrayContaining(declarations),
        }),
      ],
    });
  });
});
