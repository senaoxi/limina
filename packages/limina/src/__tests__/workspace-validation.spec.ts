import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import { compareCodeUnits } from '#utils/collections';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EpochInputReplay,
  EpochInputs,
} from '../core/analysis-cache/epoch-inputs';
import { getBuildGraphWorkspace } from '../core/build-graph/workspace-input';
import { collectExpectedSourceFiles } from '../core/workspace/expected-source-files';
import { createWorkspaceLookupIndex } from '../core/workspace/lookup';
import {
  bindWorkspaceSelection,
  collectValidatedWorkspaceContext,
  type DirectoryReplay,
  type ValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
  WorkspaceWatchScope,
} from '../core/workspace/validated-context';
import * as workspacePaths from '../core/workspace/validated/shared';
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

function expectRegionMembership(
  context: ValidatedWorkspaceContext,
  rootDirectory: string,
  expected: Record<string, boolean>,
): void {
  const file = createFixturePathResolver(rootDirectory);
  const pathIndex = new WorkspaceRegionPathIndex(context);
  const lookup = createWorkspaceLookupIndex({
    importers: [],
    owners: [],
    packages: context.packages,
    pathIndex,
  });
  for (const [relative, inside] of Object.entries(expected)) {
    const target = file(relative);
    expect(pathIndex.isInsideActivatedRegion(target), target).toBe(inside);
    expect(lookup.isInsideActivatedRegion(target), target).toBe(inside);
  }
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
  it.each([true, false])(
    'projects empty directories, re-entry and literal output cuts with root active %s',
    async (rootActive) => {
      const fixture = await createFixture({
        'a/package.json': privateManifest('a'),
        'a/b/package.json': privateManifest('b'),
        'a/b/skip/index.ts': '',
        'a/b/c/package.json': privateManifest('c'),
        'a/b/c/src/index.ts': '',
        'a/b/c/tsconfig.json': outputsTsconfig('dist[beta]'),
        'a/b/c/dist[beta]/nested/unowned.ts': '',
        'a/b/c/fixture/package.json': privateManifest('child-boundary'),
        'a/b/c/fixture/src/hidden.ts': '',
        'a/fixtures/package.json': privateManifest('nested'),
        'a/fixtures/private/unknown.ts': '',
        'a/tsconfig.json': outputsTsconfig('dist[beta]'),
        'a/dist[beta]/nested/index.ts': '',
        'a/distb/index.ts': '',
        'a/.tsbuild/state/index.ts': '',
        'a/node_modules/x/index.ts': '',
        'a/.git/x/index.ts': '',
        'a/.limina/x/index.ts': '',
        'other/ignored.ts': '',
      });
      await mkdir(fixture.path('a/empty'));
      excludeWorkspacePackages(
        fixture.config,
        rootActive ? ['a/b'] : ['.', 'a/b'],
        'Independently governed.',
      );
      const context = await validateFixture(fixture, [
        ['.', 'fixture-root'],
        ['a', 'a'],
        ['a/b', 'b'],
        ['a/b/c', 'c'],
      ]);
      const scope = new WorkspaceWatchScope(
        context,
        new WorkspaceRegionPathIndex(context),
      );
      expectRegionMembership(context, fixture.rootDir, {
        'other/ignored.ts': rootActive,
        'a/b/skip/index.ts': false,
        'a/b/c/src/index.ts': true,
        'a/b/c/fixture/src/hidden.ts': false,
        'a/b/c/dist[beta]/nested/unowned.ts': false,
        'a/distb/index.ts': true,
        'a/.tsbuild/state/index.ts': true,
      });
      expect(context.sourceConfigPaths).toContain(
        fixture.path('a/b/c/tsconfig.json'),
      );
      expect(context.outputRoots).toContain(fixture.path('a/b/c/dist[beta]'));
      expect(
        scope.descriptors.has(fixture.path('a/b/c/fixture/package.json')),
      ).toBe(true);
      const expected = ['a', 'a/empty', 'a/distb', 'a/b/c', 'a/b/c/src'];
      if (rootActive) expected.push('.', 'other');
      expect(new Set(scope.directories.keys())).toEqual(
        new Set(expected.map((name) => fixture.path(name))),
      );
      expect(
        scope.descriptors.has(fixture.path('a/fixtures/package.json')),
      ).toBe(true);
      expect(scope.descriptors.has(fixture.path('a/b/package.json'))).toBe(
        false,
      );
      expect(scope.descriptors.has(fixture.path('pnpm-workspace.yaml'))).toBe(
        false,
      );
      expect(
        scope.acceptsChild(fixture.path('a/empty'), 'tsconfig.new.json'),
      ).toBe(true);
      expect(scope.acceptsChild(fixture.path('a'), 'notes.yaml')).toBe(false);
    },
  );

  it('matches complete skipped segments below the active root even in missing paths', async () => {
    const root = 'node_modules/repo';
    const fixture = await createFixture({
      [`${root}/package.json`]: privateManifest('repo'),
      [`${root}/.git/separate/package.json`]: privateManifest('separate'),
      [`${root}/.git/separate/src/index.ts`]: '',
      [`${root}/.git/separate/child/package.json`]: privateManifest('child'),
    });
    const context = await validateFixture(fixture, [
      [root, 'repo'],
      [`${root}/.git/separate`, 'separate'],
    ]);
    expectRegionMembership(context, fixture.path(root), {
      '.git/other.ts': false,
      '.git/separate/src/index.ts': true,
      'new/deep/node_modules': false,
      'new/deep/node_modules/dep/file.ts': false,
      'new/deep/.git': false,
      'new/deep/.git/file.ts': false,
      'new/deep/.limina': false,
      'new/deep/.limina/file.ts': false,
      'new/deep/node_modules2/file.ts': true,
      'new/deep/.github/file.ts': true,
      'new/deep/.limina-local/file.ts': true,
    });
    const scope = new WorkspaceWatchScope(
      context,
      new WorkspaceRegionPathIndex(context),
    );
    const nested = createFixturePathResolver(
      fixture.path(root, '.git/separate'),
    );
    expect(scope.plan.roots.map(({ rootDir }) => rootDir)).toEqual([
      fixture.path(root),
      nested(),
    ]);
    expect(scope.plan.rootFor(nested('src'))).toBe(nested());
    expect(scope.descriptors.has(nested('child/package.json'))).toBe(true);
    expect(scope.ignores(nested('src/index.ts'))).toBe(false);
    expect(scope.ignores(nested('.limina/new.ts'))).toBe(true);
  });

  it('applies the same platform case policy to discovery, missing paths and events', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/NODE_MODULES/tsconfig.json': '{}',
      'packages/app/NODE_MODULES/a.ts': '',
      'packages/app/NODE_MODULES-x/b.ts': '',
    });
    const context = await validateFixture(fixture);
    const index = new WorkspaceRegionPathIndex(context);
    const scope = new WorkspaceWatchScope(context, index);
    const app = (name: string) => fixture.path('packages/app', name);
    const isCaseSensitive = process.platform === 'linux';
    expect(
      context.sourceConfigPaths.includes(app('NODE_MODULES/tsconfig.json')),
    ).toBe(isCaseSensitive);
    const sources = await collectExpectedSourceFiles(
      fixture.config,
      undefined,
      context,
      { pathIndex: index },
    );
    expect(sources.has(app('NODE_MODULES/a.ts'))).toBe(isCaseSensitive);
    expect(sources.has(app('NODE_MODULES-x/b.ts'))).toBe(true);
    for (const name of [
      'NODE_MODULES/a.ts',
      '.LIMINA/missing.ts',
      'src/.GiT',
    ]) {
      const file = app(name);
      expect(index.isInsideActivatedRegion(file)).toBe(isCaseSensitive);
      expect(scope.classifyEvent(file, file)).toBe(
        isCaseSensitive ? 'member' : 'ignored',
      );
    }
  });

  it('projects a linked external activation onto its physical directories only', async () => {
    const fixture = await createFixture();
    const external = await createManagedDirectory('limina-watch-external-');
    await writeFiles(external, {
      'package.json': privateManifest('external'),
      'src/index.ts': 'export {}',
    });
    await symlink(external, fixture.path('linked'), 'junction');
    const context = await validateFixture(fixture, [['linked', 'external']]);
    const scope = new WorkspaceWatchScope(
      context,
      new WorkspaceRegionPathIndex(context),
    );
    const file = createFixturePathResolver(external);
    expect(new Set(scope.directories.keys())).toEqual(
      new Set([file(), file('src')]),
    );
    expect(scope.directories.get(file('src'))?.logical).toBe(
      fixture.path('linked/src'),
    );
  });

  it('resets discovery at a registered package link even when its child links to another package', async () => {
    const fixture = await createFixture({
      'physical/package.json': privateManifest('linked'),
      'other/package.json': privateManifest('other'),
    });
    await mkdir(fixture.path('.git'));
    await mkdir(fixture.path('physical/.limina'));
    await symlink(
      fixture.path('physical'),
      fixture.path('.git/linked'),
      'junction',
    );
    for (const alias of [
      'physical/to-other',
      'physical/.limina/to-other',
      '.git/ordinary',
    ]) {
      await symlink(fixture.path('other'), fixture.path(alias), 'junction');
    }
    const context = await validateFixture(fixture, [
      ['.git/linked', 'linked'],
      ['other', 'other'],
    ]);
    expectRegionMembership(context, fixture.rootDir, {
      '.git/linked/to-other/new.ts': true,
      '.git/linked/.limina/to-other/new.ts': false,
      '.git/ordinary/new.ts': false,
      'other/new.ts': true,
    });
    const scope = new WorkspaceWatchScope(
      context,
      new WorkspaceRegionPathIndex(context),
    );
    const target = fixture.path('other/new.ts');
    expect(
      scope.classifyEvent(target, fixture.path('.git/linked/to-other/new.ts')),
    ).toBe('member');
    expect(
      scope.classifyEvent(
        target,
        fixture.path('.git/linked/.LIMINA/to-other/new.ts'),
      ),
    ).toBe(process.platform === 'linux' ? 'member' : 'ignored');
    expect(
      scope.classifyEvent(target, fixture.path('.git/ordinary/new.ts')),
    ).toBe('ignored');
  });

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
      'packages/app/tsconfig.json': json({
        compilerOptions: { outDir: 'generated' },
      }),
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
    const app = fixture.path('packages/app');
    expectRegionMembership(automatic, app, { 'generated/new.ts': true });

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
    expectRegionMembership(selected, app, {
      'generated/new.ts': false,
      'dist/new.ts': true,
      'src/generated/new.ts': true,
    });
    expect(
      selected.outputMutationAuthorities?.has(
        fixture.path('packages/app/.tools/tsconfig.json'),
      ),
    ).toBe(true);

    fixture.config.regions = {};
    setPackageOutput(fixture.config, 'packages/app/dist');
    expectRegionMembership(await validateFixture(fixture), app, {
      'generated/new.ts': true,
      'dist/new.ts': false,
      'src/dist/new.ts': true,
    });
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

  it('respects native Unicode case folding when projecting sibling output roots', async () => {
    const fixture = await createFixture({
      ...privateAppFiles,
      'packages/app/Straße/tsconfig.json': '{}',
      'packages/app/src/tsconfig.json': '{}',
    });
    fixture.config.package = {
      entries: ['a', 'b', 'strasse'].map((name) => ({
        checks: [],
        name: `@fixture/${name}`,
        outDir: `packages/app/${name}`,
      })),
    };
    const context = await validateFixture(fixture);
    const source = fixture.path('packages/app/src/tsconfig.json');
    expect(context.sourceConfigPaths).toEqual(
      existsSync(fixture.path('packages/app/strasse'))
        ? [source]
        : [fixture.path('packages/app/Straße/tsconfig.json'), source],
    );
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

  it('shares package identities across output declarations for one projection and refreshes them on re-entry', async () => {
    const fixture = await createFixture({
      'a/package.json': privateManifest('a'),
      'b/package.json': privateManifest('b'),
      'a/tsconfig.json': outputsTsconfig('dist'),
      'b/tsconfig.json': outputsTsconfig('dist'),
      'member/package.json': privateManifest('member'),
    });
    const linked = fixture.path('linked');
    await symlink(fixture.path('member'), linked, 'junction');
    const packages: PackageEntry[] = [
      ['a', 'a'],
      ['b', 'b'],
      ['linked', 'member'],
    ];
    const project = vi.spyOn(workspacePaths, 'canonicalProjectedPath');
    try {
      const context = await validateFixture(fixture, packages);
      expect(context.outputRoots).toEqual([
        fixture.path('a/dist'),
        fixture.path('b/dist'),
      ]);
      expect(
        project.mock.calls.filter(([file]) => file === linked),
      ).toHaveLength(1);
      await rm(linked);
      await mkdir(fixture.path('b/dist'), { recursive: true });
      await symlink(fixture.path('b/dist'), linked, 'junction');
      await expectValidationIssue(validateFixture(fixture, packages), {
        code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
      });
    } finally {
      project.mockRestore();
    }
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

it('checks execution ancestors independently of another target and of full publication', async () => {
  const fixture = await createFixture({
    'src/used.ts': 'export {}',
    'src/tsconfig.json': '{}',
    'empty/placeholder.txt': '',
  });
  const context = await validateFixture(fixture, [['.', 'fixture-root']]);
  bindWorkspaceSelection(context);
  const inputs = new EpochInputs();
  await inputs.collect(() =>
    getBuildGraphWorkspace({
      config: fixture.config,
      workspaceContext: context,
    }),
  );
  const used = inputs.select(new Set([fixture.path('src/used.ts')]));
  const sibling = inputs.select(
    new Set([fixture.path('empty/placeholder.txt')]),
  );
  // A tool-created root entry can change the directory stamp after binding.
  // A full replay accepts the same package topology. Both selected guards
  // must then use that verified baseline without widening their scope.
  await writeText(fixture.path('tool-output.txt'), 'tool output');
  await inputs.assertStable();
  await writeText(fixture.path('empty/package.json'), privateManifest('other'));
  const replay = new EpochInputReplay();
  await expect(used.assertStable(undefined, replay)).resolves.toBeUndefined();
  await expect(sibling.assertStable(undefined, replay)).rejects.toThrow(
    'Analysis input changed',
  );
  await expect(inputs.assertStable(undefined, replay)).rejects.toThrow(
    'Analysis input changed',
  );
  await rm(fixture.path('empty/package.json'));
  await writeText(fixture.path('src/package.json'), privateManifest('new-cut'));
  await expect(used.assertStable()).rejects.toThrow('Analysis input changed');
});

it('keeps a replayed member listing behind its parent package cut', async () => {
  const fixture = await createFixture({
    ...privateAppFiles,
    'packages/app/tsconfig.json': '{}',
    'packages/app/src/index.ts': 'export {}',
  });
  const options = {
    config: fixture.config,
    rawPackages: [
      workspacePackage(fixture.rootDir, 'fixture-root'),
      workspacePackage(fixture.path('packages/app'), '@fixture/app'),
    ],
  };
  const replay: DirectoryReplay = { current: new Map() };
  const initial = await collectValidatedWorkspaceContext({
    ...options,
    replay,
  });
  const scope = new WorkspaceWatchScope(
    initial,
    new WorkspaceRegionPathIndex(initial),
  );
  const second = await collectValidatedWorkspaceContext({
    ...options,
    replay: {
      previous: replay.current,
      current: new Map(),
      coveredDirectory: (directory) => scope.directory(directory),
    },
  });
  expect(second.sourceConfigPaths).toEqual([
    fixture.path('packages/app/tsconfig.json'),
  ]);
  expect(second.boundaries).toEqual(initial.boundaries);
  expect(second.descriptorCandidates).toEqual(initial.descriptorCandidates);
});

it('verifies every sibling output chain under a shared trusted base and refreshes on re-entry', async () => {
  const external = await createManagedDirectory('limina-output-escape-target-');
  const fixture = await createFixture({
    'packages/a/package.json': privateManifest('@fixture/a'),
    'packages/b/package.json': privateManifest('@fixture/b'),
    'artifacts/out-0/placeholder.txt': 'ok\n',
    'artifacts/out-1/placeholder.txt': 'ok\n',
  });
  fixture.config.package = {
    entries: [
      { checks: [], name: '@fixture/out-0', outDir: 'artifacts/out-0' },
      { checks: [], name: '@fixture/out-1', outDir: 'artifacts/out-1' },
      { checks: [], name: '@fixture/out-2', outDir: 'artifacts/out-2' },
    ],
  };
  const packages: PackageEntry[] = [
    ['packages/a', '@fixture/a'],
    ['packages/b', '@fixture/b'],
  ];

  const initial = await validateFixture(fixture, packages);
  expect([...(initial.outputMutationAuthorities?.keys() ?? [])]).toEqual([
    `${fixture.path('limina.config.mjs')}#package.entries[0].outDir`,
    `${fixture.path('limina.config.mjs')}#package.entries[1].outDir`,
    `${fixture.path('limina.config.mjs')}#package.entries[2].outDir`,
  ]);

  // Swap one sibling output into a symlink escaping the shared trusted base.
  // A fresh validation pass must reject it instead of reusing prior pass state.
  await rm(fixture.path('artifacts/out-1'), { force: true, recursive: true });
  await symlink(external, fixture.path('artifacts/out-1'), 'junction');
  await expectValidationIssue(validateFixture(fixture, packages), {
    code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
  });
});

it('preserves symlinked descriptors, cut-and-reentry order, and inventory-backed expected source files', async () => {
  const externalRoot = await createManagedDirectory(
    'limina-island-external-pkg-',
  );
  const externalPath = createFixturePathResolver(externalRoot);
  await writeFiles(externalRoot, {
    'manifest.json': privateManifest('@fixture/symlinked-boundary'),
    'linked-pkg/package.json': privateManifest('@fixture/linked'),
    'linked-pkg/src/entry.ts': 'export const linked = 1;\n',
    'linked-pkg/tsconfig.json': outputsTsconfig('out'),
    'linked-pkg/out/generated.d.ts': 'export declare const linked: number;\n',
  });
  const fixture = await createFixture({
    'packages/a/package.json': privateManifest('@fixture/a'),
    'packages/a/tsconfig.json': outputsTsconfig('dist'),
    'packages/a/src/z/z.ts': 'export const z = 1;\n',
    'packages/a/src/a/a.ts': 'export const a = 1;\n',
    'packages/a/dist/out.d.ts': 'export declare const a: number;\n',
    'packages/a/cut-b/package.json': privateManifest('@fixture/cut-b'),
    'packages/a/cut-b/src/hidden.ts': 'export const hidden = 1;\n',
    'packages/a/cut-b/active-c/package.json': privateManifest('@fixture/c'),
    'packages/a/cut-b/active-c/tsconfig.json': outputsTsconfig('build'),
    'packages/a/cut-b/active-c/src/c.ts': 'export const c = 1;\n',
    'packages/a/cut-b/active-c/build/c.d.ts': 'export {};\n',
    'packages/a/cut-b/active-c/cut-d/package.json':
      privateManifest('@fixture/cut-d'),
    'packages/a/cut-b/active-c/cut-d/src/d.ts': 'export const d = 1;\n',
  });
  await mkdir(fixture.path('packages/a/sym-nested'), { recursive: true });
  await symlink(
    externalPath('manifest.json'),
    fixture.path('packages/a/sym-nested/package.json'),
    'file',
  );
  await symlink(
    externalPath('linked-pkg'),
    fixture.path('packages/linked'),
    'junction',
  );

  const context = await validateFixture(fixture, [
    ['packages/a', '@fixture/a'],
    ['packages/a/cut-b/active-c', '@fixture/c'],
    ['packages/linked', '@fixture/linked'],
  ]);

  const symlinkedBoundaryDescriptor = context.descriptorCandidates.find(
    (candidate) =>
      candidate.path === fixture.path('packages/a/sym-nested/package.json'),
  );
  expect(symlinkedBoundaryDescriptor?.canonicalPath).toBe(
    externalPath('manifest.json'),
  );

  const linkedTsconfigDescriptor = context.descriptorCandidates.find(
    (candidate) =>
      candidate.path === fixture.path('packages/linked/tsconfig.json'),
  );
  expect(linkedTsconfigDescriptor?.canonicalPath).toBe(
    externalPath('linked-pkg/tsconfig.json'),
  );

  const pathIndex = new WorkspaceRegionPathIndex(context);
  const expectedFiles = await collectExpectedSourceFiles(
    fixture.config,
    undefined,
    context,
    { pathIndex },
  );
  expect([...expectedFiles].sort(compareCodeUnits)).toEqual([
    fixture.path('packages/a/cut-b/active-c/src/c.ts'),
    fixture.path('packages/a/src/a/a.ts'),
    fixture.path('packages/a/src/z/z.ts'),
    fixture.path('packages/linked/src/entry.ts'),
  ]);
  expect(
    pathIndex.classifyPath(fixture.path('packages/a/dist/out.d.ts')).output
      ?.rootDir,
  ).toBe(fixture.path('packages/a/dist'));
  expect(
    pathIndex.classifyPath(fixture.path('packages/linked/out/generated.d.ts'))
      .output?.rootDir,
  ).toBe(fixture.path('packages/linked/out'));
});
