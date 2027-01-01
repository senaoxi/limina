import type {
  ImporterInfo,
  PackageManifest,
  PackageOwner,
  WorkspacePackage,
} from '#core/workspace/actions';
import { isPathInsideDirectory, normalizeAbsolutePath } from '#utils/path';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nativePath from 'node:path';
import path from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspaceLookupIndex } from '../core/workspace/lookup';
import type { WorkspaceRegionBoundary } from '../core/workspace/regions';
import {
  type ValidatedWorkspaceContext,
  type WorkspacePackageIdentity,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { canonicalProjectedPathSync } from '../core/workspace/validated/shared';
import {
  createTestMetricsRecorder,
  type TestMetricsRecorder,
} from './helpers/metrics';
import { createFixturePathResolver } from './helpers/path';

interface ContextOptions {
  boundaries?: WorkspaceRegionBoundary[];
  identities?: WorkspacePackageIdentity[];
  packages: WorkspacePackage[];
  rootDir: string;
  sourceConfigPaths?: string[];
}

const temporaryDirectories = new Set<string>();

async function createTemporaryDirectory(prefix: string) {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), prefix));
  const rootDirectory = await realpath(temporaryDirectory);
  temporaryDirectories.add(rootDirectory);
  return rootDirectory;
}

afterEach(async () => {
  await Promise.all(
    [...temporaryDirectories].map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  );
  temporaryDirectories.clear();
});

async function createDirectorySymlink(targetPath: string, linkPath: string) {
  await symlink(
    targetPath,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

function createPackage(
  rootDirectory: string,
  relativeDirectory: string,
  name?: string,
): WorkspacePackage {
  const manifest: PackageManifest = name ? { name } : { private: true };
  return {
    directory: normalizeAbsolutePath(
      path.join(rootDirectory, relativeDirectory),
    ),
    manifest,
    ...(name && { name }),
  };
}

function createIdentity(
  rootDirectory: string,
  workspacePackage: WorkspacePackage,
  canonicalDirectory = workspacePackage.directory,
): WorkspacePackageIdentity {
  return {
    canonicalDirectory: normalizeAbsolutePath(canonicalDirectory),
    displayDirectory: path.relative(rootDirectory, workspacePackage.directory),
    package: workspacePackage,
  };
}

function createBoundary(rootDirectory: string): WorkspaceRegionBoundary {
  const normalizedRoot = normalizeAbsolutePath(rootDirectory);
  return {
    excluded: true,
    kind: 'package-scope',
    packageJsonPath: normalizeAbsolutePath(
      path.join(normalizedRoot, 'package.json'),
    ),
    rootDir: normalizedRoot,
  };
}

function createContext(options: ContextOptions): ValidatedWorkspaceContext {
  const rootDirectory = normalizeAbsolutePath(options.rootDir);
  return {
    boundaries: options.boundaries ?? [],
    configRootDir: rootDirectory,
    descriptorCandidates: [],
    extendedPackageScopes: [],
    outputRoots: [],
    packageIdentities:
      options.identities ??
      options.packages.map((workspacePackage) =>
        createIdentity(options.rootDir, workspacePackage),
      ),
    packages: options.packages,
    rawPackages: options.packages,
    sourceConfigPaths: options.sourceConfigPaths ?? [],
    workspaceRootDir: rootDirectory,
    governanceRoot: {
      kind: 'workspace',
      manifestPath: normalizeAbsolutePath(
        path.join(rootDirectory, 'package.json'),
      ),
      manifest: {},
      rootDir: rootDirectory,
      packageManager: 'pnpm',
      descriptor: {
        kind: 'pnpm-workspace',
        path: normalizeAbsolutePath(
          path.join(rootDirectory, 'pnpm-workspace.yaml'),
        ),
      },
    },
  };
}

function createOwner(workspacePackage: WorkspacePackage): PackageOwner {
  return {
    ...workspacePackage,
    packageJsonPath: normalizeAbsolutePath(
      path.join(workspacePackage.directory, 'package.json'),
    ),
  };
}

function createImporter(directory: string, name: string): ImporterInfo {
  return {
    declaredWorkspaceDependencies: new Set(),
    directory: normalizeAbsolutePath(directory),
    name,
  };
}

async function createFixture() {
  const rootDirectory = await createTemporaryDirectory(
    'limina-workspace-directory-index-',
  );
  const resolvePath = createFixturePathResolver(rootDirectory);
  return {
    boundary: (relativeDirectory: string) =>
      createBoundary(resolvePath(relativeDirectory)),
    context: (options: Omit<ContextOptions, 'rootDir'>) =>
      createContext({ ...options, rootDir: rootDirectory }),
    identity: (
      workspacePackage: WorkspacePackage,
      canonicalDirectory?: string,
    ) => createIdentity(rootDirectory, workspacePackage, canonicalDirectory),
    lookup: (options: {
      importers?: ImporterInfo[];
      metrics?: TestMetricsRecorder;
      owners?: PackageOwner[];
      packages: WorkspacePackage[];
      pathIndex: WorkspaceRegionPathIndex;
    }) =>
      createWorkspaceLookupIndex({
        importers: options.importers ?? [],
        ...(options.metrics !== undefined && { metrics: options.metrics }),
        owners: options.owners ?? options.packages.map(createOwner),
        packages: options.packages,
        pathIndex: options.pathIndex,
      }),
    package: (relativeDirectory: string, name?: string) =>
      createPackage(rootDirectory, relativeDirectory, name),
    path: resolvePath,
    paths: (...relativePaths: string[]) =>
      relativePaths.map((relativePath) => resolvePath(relativePath)),
    rootDir: rootDirectory,
  };
}

function isContainsCanonicalPath(filePath: string, directory: string): boolean {
  return (
    filePath === directory ||
    filePath.startsWith(directory.endsWith('/') ? directory : `${directory}/`)
  );
}

// Test-only oracle for Governance Trie semantic equivalence. Production region
// authority comes from WorkspaceRegionPathIndex, never this linear model.
function linearClassify(
  context: ValidatedWorkspaceContext,
  canonicalPath: string,
) {
  const identity = [...context.packageIdentities]
    .sort(
      (left, right) =>
        right.canonicalDirectory.length - left.canonicalDirectory.length,
    )
    .find((candidate) =>
      isContainsCanonicalPath(canonicalPath, candidate.canonicalDirectory),
    );
  if (!identity) return { boundary: null, package: null };

  const boundary =
    context.boundaries
      .filter((candidate) =>
        isContainsCanonicalPath(candidate.rootDir, identity.package.directory),
      )
      .map((candidate) => ({
        boundary: candidate,
        canonicalRootDir: canonicalProjectedPathSync(candidate.rootDir),
      }))
      .sort(
        (left, right) =>
          right.canonicalRootDir.length - left.canonicalRootDir.length,
      )
      .find((candidate) =>
        isContainsCanonicalPath(canonicalPath, candidate.canonicalRootDir),
      )?.boundary ?? null;
  return { boundary, package: boundary ? null : identity.package };
}

function linearImporterForFile(options: {
  context: ValidatedWorkspaceContext;
  filePath: string;
  importers: ImporterInfo[];
}): ImporterInfo | null {
  const normalizedFilePath = normalizeAbsolutePath(options.filePath);
  return normalizedFilePath.split('/').includes('node_modules') ||
    !linearClassify(options.context, normalizedFilePath).package
    ? null
    : (options.importers
        .filter((importer) =>
          Boolean(
            linearClassify(
              options.context,
              normalizeAbsolutePath(importer.directory),
            ).package,
          ),
        )
        .find((importer) =>
          isPathInsideDirectory(normalizedFilePath, importer.directory),
        ) ?? null);
}

function metricCount(
  metrics: TestMetricsRecorder,
  name: string,
  kind?: string,
  provider?: string,
): number {
  return (
    metrics
      .snapshot()
      .find(
        (metric) =>
          metric.name === name &&
          (kind === undefined || metric.kind === kind) &&
          (provider === undefined || metric.provider === provider),
      )?.count ?? 0
  );
}

function expectMetrics(
  metrics: TestMetricsRecorder,
  assertions: readonly (readonly [
    name: string,
    expected: number,
    kind?: string,
    provider?: string,
  ])[],
) {
  for (const [name, expected, kind, provider] of assertions) {
    expect(metricCount(metrics, name, kind, provider)).toBe(expected);
  }
}

function ancestorCount(filePath: string): number {
  let count = 0;
  let currentDirectory = normalizeAbsolutePath(filePath);
  while (true) {
    count += 1;
    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) return count;
    currentDirectory = parentDirectory;
  }
}

function expectDifferentialClassifications(
  context: ValidatedWorkspaceContext,
  paths: readonly string[],
) {
  const current = new WorkspaceRegionPathIndex(context);
  for (const filePath of paths) {
    const expected = linearClassify(
      context,
      canonicalProjectedPathSync(filePath),
    );
    const actual = current.classifyPath(filePath);
    expect(actual.package, filePath).toBe(expected.package);
    expect(actual.boundary, filePath).toBe(expected.boundary);
  }
}

describe('workspace canonical directory indexes', () => {
  it('keeps package identity while excluding both compiler and physical output paths from direct ownership', async () => {
    const fixture = await createFixture();
    const owner = fixture.package('.', 'root');
    const output = fixture.path('product');
    await mkdir(output);
    await mkdir(fixture.path('src'));
    await createDirectorySymlink(output, fixture.path('from-source'));
    await createDirectorySymlink(
      fixture.path('src'),
      fixture.path('product/from-output'),
    );
    const index = new WorkspaceRegionPathIndex({
      ...fixture.context({ packages: [owner] }),
      outputRoots: [output, fixture.path('product/nested/types')],
    });
    const lookup = fixture.lookup({ packages: [owner], pathIndex: index });
    for (const file of fixture.paths(
      'product',
      'product/unseen.ts',
      'product/nested/manual.ts',
      'from-source/unseen.ts',
      'product/from-output/unseen.ts',
    )) {
      expect(index.classifyPath(file)).toMatchObject({
        package: owner,
        output: { rootDir: output },
      });
      expect(index.isInsideActivatedRegion(file), file).toBe(false);
      expect(lookup.isInsideActivatedRegion(file), file).toBe(false);
      expect(lookup.findPackageForFile(file), file).toBe(owner);
      expect(index.isInsideDeclarationRegion(file), file).toBe(true);
    }
    expect(
      index.classifyPath(fixture.path('product/nested/types/a.d.ts')).output
        ?.rootDir,
    ).toBe(fixture.path('product/nested/types'));
    for (const file of fixture.paths('product-2/unseen.ts', 'src/unseen.ts')) {
      expect(index.classifyPath(file).output).toBeUndefined();
      expect(index.isInsideActivatedRegion(file), file).toBe(true);
      expect(lookup.isInsideActivatedRegion(file), file).toBe(true);
    }
  });

  it('checks both spellings for discovery but follows the physical package for declarations', async () => {
    const fixture = await createFixture();
    const app = fixture.package('.', 'app');
    const library = fixture.package('packages/lib', 'lib');
    const packages = [app, library];
    for (const directory of fixture.paths(
      'packages/lib/src',
      'node_modules/dep',
      'nested/.git',
      '.limina',
      'src',
    )) {
      await mkdir(directory, { recursive: true });
    }
    for (const [target, link] of [
      ['packages/lib', 'node_modules/lib'],
      ['node_modules/dep', 'src/dep'],
      ['nested/.git', 'src/history'],
      ['src', '.limina/alias'],
      ['src', 'linked'],
    ] as const) {
      await createDirectorySymlink(fixture.path(target), fixture.path(link));
    }
    const pathIndex = new WorkspaceRegionPathIndex(
      fixture.context({ packages }),
    );
    const lookup = fixture.lookup({ packages, pathIndex });
    for (const [relative, owner, discoverable, declaration] of [
      ['node_modules/lib/src/a.d.ts', library, false, true],
      ['packages/lib/src/a.d.ts', library, true, true],
      ['src/dep/a.d.ts', app, false, false],
      ['src/history/a.d.ts', app, false, true],
      ['.limina/alias/a.d.ts', app, false, true],
      ['linked/a.d.ts', app, true, true],
    ] as const) {
      const file = fixture.path(relative);
      expect(pathIndex.findPackageForPath(file), relative).toBe(owner);
      expect(pathIndex.isInsideActivatedRegion(file), relative).toBe(
        discoverable,
      );
      expect(lookup.isInsideActivatedRegion(file), relative).toBe(discoverable);
      expect(pathIndex.isInsideDeclarationRegion(file), relative).toBe(
        declaration,
      );
    }

    const file = fixture.path('linked/a.d.ts');
    await rm(fixture.path('linked'));
    await createDirectorySymlink(
      fixture.path('nested/.git'),
      fixture.path('linked'),
    );
    const rebound = pathIndex.classifyPhysicalPath(
      canonicalProjectedPathSync(file),
      file,
    );
    expect(rebound.canonicalPath).toBe(fixture.path('nested/.git/a.d.ts'));
    expect(pathIndex.isInsideActivatedRegion(file, rebound)).toBe(false);
    expect(pathIndex.isInsideActivatedRegion(file)).toBe(true);
  });

  it('reuses normalized source membership without sharing it across aliases', async () => {
    const fixture = await createFixture();
    const app = fixture.package('node_modules/app', 'app');
    const source = 'node_modules/app/src';
    const alias = 'node_modules/app/.limina';
    const config = fixture.path(source, 'tsconfig.json');
    await mkdir(fixture.path(source), { recursive: true });
    await writeFile(config, '{}');
    await createDirectorySymlink(fixture.path(source), fixture.path(alias));
    const metrics = createTestMetricsRecorder();
    const pathIndex = new WorkspaceRegionPathIndex(
      fixture.context({
        packages: [app],
        sourceConfigPaths: [config],
      }),
      metrics,
    );
    const lookup = fixture.lookup({ packages: [app], pathIndex });
    for (const [directory, expected] of [
      [source, true],
      [alias, false],
    ] as const) {
      const file = fixture.path(directory, 'tsconfig.json');
      const raw = `${fixture.path(directory)}/./tsconfig.json`;
      expect(pathIndex.classifyPath(raw).canonicalPath).toBe(config);
      const visits = metricCount(metrics, 'workspace-path-trie-segment-visit');
      const hits = metricCount(metrics, 'workspace-path-classification-hit');
      expect(pathIndex.isInsideActivatedRegion(raw)).toBe(expected);
      expect(lookup.isSourceConfigPath(file)).toBe(expected);
      expect(lookup.isInsideActivatedRegion(file)).toBe(expected);
      expectMetrics(metrics, [
        ['workspace-path-classification-hit', hits + 3],
        ['workspace-path-trie-segment-visit', visits],
      ]);
    }
  });

  it('matches the old linear package and boundary selection oracle', async () => {
    const fixture = await createFixture();
    const rootPackage = fixture.package('.', 'root');
    const fooPackage = fixture.package('packages/foo', '@fixture/foo');
    const foobarPackage = fixture.package('packages/foobar', '@fixture/foobar');
    const namelessPackage = fixture.package('packages/foo/nested');
    const reentryPackage = fixture.package(
      'fixtures/deep/reentry',
      '@fixture/reentry',
    );
    const fixtureBoundary = fixture.boundary('fixtures');
    const equalRootBoundary = fixture.boundary('fixtures');
    const deepBoundary = fixture.boundary('fixtures/deep');
    const packageBoundary = fixture.boundary('packages/foo/generated');
    const context = fixture.context({
      boundaries: [
        fixtureBoundary,
        equalRootBoundary,
        deepBoundary,
        packageBoundary,
      ],
      packages: [
        rootPackage,
        fooPackage,
        foobarPackage,
        namelessPackage,
        reentryPackage,
      ],
    });
    const pathIndex = new WorkspaceRegionPathIndex(context);
    const paths = [
      fixture.rootDir,
      ...fixture.paths(
        'README.md',
        'packages/foo',
        'packages/foo/package.json',
        'packages/foo/src/missing/index.ts',
        'packages/foobar/src/index.ts',
        'packages/foo/nested/src/index.ts',
        'fixtures/file.ts',
        'fixtures/deep/file.ts',
        'fixtures/deep/reentry/src/index.ts',
        'packages/foo/generated/file.ts',
        '../outside.ts',
      ),
    ];

    for (const filePath of paths) {
      const actual = pathIndex.classifyPath(filePath);
      const expected = linearClassify(context, actual.canonicalPath);
      expect(actual.package, filePath).toBe(expected.package);
      expect(actual.boundary, filePath).toBe(expected.boundary);
      expect(pathIndex.findPackageForPath(filePath), filePath).toBe(
        expected.package,
      );
      expect(pathIndex.findBoundaryForPath(filePath), filePath).toBe(
        expected.boundary,
      );
      expect(pathIndex.isInsideActivatedRegion(filePath), filePath).toBe(
        Boolean(expected.package),
      );
    }

    expect(
      pathIndex.findBoundaryForPath(fixture.path('fixtures/file.ts')),
    ).toBe(fixtureBoundary);
    expect(
      pathIndex.findBoundaryForPath(fixture.path('fixtures/deep/file.ts')),
    ).toBe(deepBoundary);
    expect(
      pathIndex.findPackageForPath(
        fixture.path('fixtures/deep/reentry/src/index.ts'),
      ),
    ).toBe(reentryPackage);
  });

  it('preserves stable duplicate identity priority and caches all null combinations', async () => {
    const fixture = await createFixture();
    const firstPackage = fixture.package('.', 'first');
    const secondPackage = fixture.package('.', 'second');
    const duplicateContext = fixture.context({
      identities: [
        fixture.identity(firstPackage),
        fixture.identity(secondPackage),
      ],
      packages: [firstPackage, secondPackage],
    });
    expect(
      new WorkspaceRegionPathIndex(duplicateContext).findPackageForPath(
        fixture.rootDir,
      ),
    ).toBe(firstPackage);

    const boundary = fixture.boundary('generated');
    const metrics = createTestMetricsRecorder();
    const pathIndex = new WorkspaceRegionPathIndex(
      fixture.context({ boundaries: [boundary], packages: [firstPackage] }),
      metrics,
    );

    for (const entry of [
      {
        boundary: null,
        filePath: fixture.path('src/index.ts'),
        package: firstPackage,
      },
      {
        boundary,
        filePath: fixture.path('generated/index.ts'),
        package: null,
      },
      {
        boundary: null,
        filePath: fixture.path('../outside.ts'),
        package: null,
      },
    ]) {
      const first = pathIndex.classifyPath(entry.filePath);
      expect(pathIndex.classifyPath(entry.filePath)).toBe(first);
      expect(first).toMatchObject({
        boundary: entry.boundary,
        package: entry.package,
      });
      expect(pathIndex.findPackageForPath(entry.filePath)).toBe(entry.package);
      expect(pathIndex.findBoundaryForPath(entry.filePath)).toBe(
        entry.boundary,
      );
    }

    expectMetrics(metrics, [
      ['workspace-path-classification-miss', 3, 'package-boundary'],
      ['workspace-path-classification-hit', 9, 'package-boundary'],
      ['workspace-directory-index-entry', 1, 'package', 'workspace-path-index'],
      [
        'workspace-directory-index-entry',
        1,
        'boundary',
        'workspace-path-index',
      ],
    ]);
  });

  it('keeps drive, trailing-separator, and segment-prefix behavior portable', () => {
    const driveRoot = 'C:/repo';
    const fooPackage = createPackage(driveRoot, 'packages/foo', '@fixture/foo');
    const foobarPackage = createPackage(
      driveRoot,
      'packages/foobar',
      '@fixture/foobar',
    );
    const driveIndex = new WorkspaceRegionPathIndex(
      createContext({
        packages: [fooPackage, foobarPackage],
        rootDir: driveRoot,
      }),
    );

    expect(
      driveIndex.findPackageForPath('C:\\repo\\packages\\foo\\src\\index.ts'),
    ).toBe(fooPackage);
    expect(
      driveIndex.findPackageForPath('C:/repo/packages/foobar/src/index.ts'),
    ).toBe(foobarPackage);
    expect(driveIndex.findPackageForPath('C:/repo/packages/foo/')).toBe(
      fooPackage,
    );
  });

  it('shares canonical symlink projection while keeping importer matching lexical', async () => {
    const fixture = await createFixture();
    const physicalRoot = await createTemporaryDirectory(
      'limina-workspace-index-physical-',
    );
    const aliasRoot = path.join(fixture.rootDir, 'alias');
    await mkdir(path.join(physicalRoot, 'generated'), { recursive: true });
    await createDirectorySymlink(physicalRoot, aliasRoot);
    const workspacePackage = fixture.package('alias', '@fixture/alias');
    const boundary = createBoundary(path.join(aliasRoot, 'generated'));
    const metrics = createTestMetricsRecorder();
    const pathIndex = new WorkspaceRegionPathIndex(
      fixture.context({
        boundaries: [boundary],
        identities: [fixture.identity(workspacePackage, physicalRoot)],
        packages: [workspacePackage],
      }),
      metrics,
    );
    const aliasClassification = pathIndex.classifyPath(
      path.join(aliasRoot, 'generated/missing.ts'),
    );
    const physicalClassification = pathIndex.classifyPath(
      path.join(physicalRoot, 'generated/missing.ts'),
    );
    const physicalSource = path.join(physicalRoot, 'src/index.ts');
    const aliasSource = path.join(aliasRoot, 'src/index.ts');

    expect(aliasClassification.canonicalPath).toBe(
      physicalClassification.canonicalPath,
    );
    expect(aliasClassification).toMatchObject({ boundary, package: null });
    expect(physicalClassification).toMatchObject({ boundary, package: null });
    expect(pathIndex.findPackageForPath(physicalSource)).toBe(workspacePackage);
    const platformAliasRoot = physicalRoot.replace(
      /^\/private\/var\//u,
      '/var/',
    );
    expect(
      pathIndex.classifyPath(path.join(platformAliasRoot, 'src/index.ts'))
        .canonicalPath,
    ).toBe(pathIndex.classifyPath(physicalSource).canonicalPath);
    expect(pathIndex.classifyPath(boundary.rootDir)).toMatchObject({
      boundary,
      package: null,
    });

    const aliasImporter = createImporter(aliasRoot, '@fixture/alias');
    const lookup = fixture.lookup({
      importers: [aliasImporter],
      packages: [workspacePackage],
      pathIndex,
    });
    expect(lookup.findImporterForFile(aliasSource)).toBe(aliasImporter);
    expect(lookup.findImporterForFile(physicalSource)).toBeNull();

    const physicalImporter = createImporter(physicalRoot, '@fixture/physical');
    const sameCanonicalLookup = fixture.lookup({
      importers: [aliasImporter, physicalImporter],
      packages: [workspacePackage],
      pathIndex,
    });
    expect(sameCanonicalLookup.findImporterForFile(physicalSource)).toBe(
      physicalImporter,
    );
    expect(
      metricCount(metrics, 'canonical-path-cache-hit', 'projected-path'),
    ).toBeGreaterThan(0);
  });

  it('matches the old package, owner, and original-order importer oracle', async () => {
    const fixture = await createFixture();
    const rootPackage = fixture.package('.', 'root');
    const appPackage = fixture.package('packages/app', '@fixture/app');
    const otherPackage = fixture.package('packages/other', '@fixture/other');
    const packages = [rootPackage, appPackage, otherPackage];
    const context = fixture.context({ packages });
    const owners = packages.map(createOwner);
    const rootImporter = createImporter(fixture.rootDir, 'root');
    const appImporter = createImporter(appPackage.directory, '@fixture/app');
    const duplicateAppImporter = createImporter(
      appPackage.directory,
      '@fixture/app-duplicate',
    );
    const importers = [
      rootImporter,
      appImporter,
      duplicateAppImporter,
      createImporter(otherPackage.directory, '@fixture/other'),
      createImporter(fixture.path('../outside'), 'outside'),
    ];
    const pathIndex = new WorkspaceRegionPathIndex(context);
    const lookup = fixture.lookup({ importers, owners, packages, pathIndex });
    const paths = fixture.paths(
      'packages/app/src/index.ts',
      'packages/other/src/index.ts',
      'README.md',
      'packages/app/node_modules/pkg/index.js',
      '../outside.ts',
    );

    for (const filePath of paths) {
      const classification = pathIndex.classifyPath(filePath);
      const expectedPackage = filePath.split('/').includes('node_modules')
        ? null
        : classification.package;
      const expectedOwner = expectedPackage
        ? (owners.find(
            (owner) => owner.directory === expectedPackage.directory,
          ) ?? null)
        : null;
      expect(lookup.findPackageForFile(filePath), filePath).toBe(
        expectedPackage,
      );
      expect(lookup.findOwnerForFile(filePath), filePath).toBe(expectedOwner);
      expect(lookup.findImporterForFile(filePath), filePath).toBe(
        linearImporterForFile({ context, filePath, importers }),
      );
      expect(lookup.isInsideActivatedRegion(filePath), filePath).toBe(
        Boolean(expectedPackage),
      );
    }

    const appFile = fixture.path('packages/app/src/index.ts');
    expect(lookup.findImporterForFile(appFile)).toBe(rootImporter);

    for (const [orderedImporters, expectedImporter] of [
      [[appImporter, rootImporter], appImporter],
      [[appImporter, duplicateAppImporter], appImporter],
    ] as const) {
      const variantLookup = fixture.lookup({
        importers: [...orderedImporters],
        owners,
        packages,
        pathIndex: new WorkspaceRegionPathIndex(context),
      });
      expect(variantLookup.findImporterForFile(appFile)).toBe(expectedImporter);
    }
  });

  it('stops region visits at the governance prefix regardless of source depth', async () => {
    const fixture = await createFixture();
    const packageCount = 1000;
    const packages = Array.from({ length: packageCount }, (_, index) =>
      fixture.package(
        `packages/p${index.toString().padStart(4, '0')}`,
        `@fixture/p${index}`,
      ),
    );
    const metrics = createTestMetricsRecorder();
    const pathIndex = new WorkspaceRegionPathIndex(
      fixture.context({ packages }),
      metrics,
    );
    const targetPackage = packages.at(-1);
    expect(targetPackage).toBeDefined();
    if (!targetPackage) return;
    const queryCount = 200;

    for (let index = 0; index < queryCount; index += 1) {
      const filePath = path.join(
        targetPackage.directory,
        `src/file-${index}.ts`,
      );
      expect(pathIndex.findPackageForPath(filePath)).toBe(targetPackage);
      expect(pathIndex.findBoundaryForPath(filePath)).toBeNull();
    }

    const expectedPrefixVisits = targetPackage.directory.split('/').length + 1;
    expectMetrics(metrics, [
      [
        'workspace-path-trie-segment-visit',
        queryCount * expectedPrefixVisits,
        'package-boundary',
      ],
      [
        'workspace-directory-index-entry',
        packageCount,
        'package',
        'workspace-path-index',
      ],
    ]);

    const visitsBeforeDeepQuery = metricCount(
      metrics,
      'workspace-path-trie-segment-visit',
    );
    const deepFile = path.join(
      targetPackage.directory,
      'src/features/editor/components/internal/views/missing.ts',
    );
    const deepClassification = pathIndex.classifyPath(deepFile);
    expect(deepClassification.package).toBe(targetPackage);
    expect(
      metricCount(metrics, 'workspace-path-trie-segment-visit') -
        visitsBeforeDeepQuery,
    ).toBe(expectedPrefixVisits);
    const visitsAfterDeepQuery = metricCount(
      metrics,
      'workspace-path-trie-segment-visit',
    );
    expect(pathIndex.classifyPath(deepFile)).toBe(deepClassification);
    expectMetrics(metrics, [
      ['workspace-path-trie-segment-visit', visitsAfterDeepQuery],
    ]);

    const rootPackage = fixture.package('.', 'root');
    const importerMetrics = createTestMetricsRecorder();
    const importers = Array.from({ length: packageCount }, (_, index) =>
      createImporter(
        fixture.path(`importers/i${index.toString().padStart(4, '0')}`),
        `importer-${index}`,
      ),
    );
    const lookup = fixture.lookup({
      importers,
      metrics: importerMetrics,
      owners: [],
      packages: [rootPackage],
      pathIndex: new WorkspaceRegionPathIndex(
        fixture.context({ packages: [rootPackage] }),
        importerMetrics,
      ),
    });
    const importerFile = path.join(
      importers.at(-1)?.directory ?? '',
      'src/index.ts',
    );
    expect(lookup.findImporterForFile(importerFile)).toBe(importers.at(-1));
    const importerVisits = metricCount(
      importerMetrics,
      'workspace-importer-ancestor-visit',
      'importer',
    );
    expect(importerVisits).toBe(ancestorCount(importerFile));
    expect(importerVisits).toBeLessThan(packageCount / 10);
    expectMetrics(importerMetrics, [
      [
        'workspace-directory-index-entry',
        packageCount,
        'importer',
        'workspace-lookup-index',
      ],
    ]);
  });
});

describe('workspace region adversarial cases', () => {
  it('preserves empty, root-package, drive-prefix and same-root cut semantics', async () => {
    const fixture = await createFixture();
    const rootDirectory = fixture.path();
    const rootPackage = createPackage(rootDirectory, '.', 'root');
    const paths = [
      rootDirectory,
      `${rootDirectory}/`,
      ...fixture.paths('missing.ts', 'foo/bar.ts'),
    ];
    for (const context of [
      createContext({ packages: [], rootDir: rootDirectory }),
      createContext({ packages: [rootPackage], rootDir: rootDirectory }),
      createContext({
        boundaries: [createBoundary(rootDirectory)],
        packages: [rootPackage],
        rootDir: rootDirectory,
      }),
    ]) {
      expectDifferentialClassifications(context, paths);
    }

    expectDifferentialClassifications(
      createContext({
        packages: [
          createPackage('C:/', 'repo/foo', 'c'),
          createPackage('D:/', 'repo/foo', 'd'),
        ],
        rootDir: 'C:/repo',
      }),
      [
        'C:\\repo\\foo\\src.ts',
        'D:/repo/foo/src.ts',
        'C:/repo/foobar/src.ts',
        'E:/repo/foo/src.ts',
        'C:/repo/foo/',
      ],
    );
  });

  it('restores owner cuts before visiting sibling governance branches', async () => {
    const fixture = await createFixture();
    const owner = fixture.package('a', 'owner');
    const reentry = fixture.package('a/cut/reentry', 'reentry');
    const sibling = fixture.package('a/branch/leaf', 'sibling');
    const boundary = fixture.boundary('a/cut');
    const paths = fixture.paths(
      'a/cut/missing.ts',
      'a/cut/reentry/src.ts',
      'a/branch/missing.ts',
      'a/branch/leaf/src.ts',
    );
    // The cut subtree is inserted first, then becomes one of two children.
    // Its owner-scoped cut must not leak to the sibling's intermediate node.
    for (const packages of [
      [owner, reentry, sibling],
      [sibling, reentry, owner],
    ]) {
      const context = fixture.context({ boundaries: [boundary], packages });
      expectDifferentialClassifications(context, paths);
      const index = new WorkspaceRegionPathIndex(context);
      const branchMissing = fixture.path('a/branch/missing.ts');
      expect(index.findPackageForPath(branchMissing)).toBe(owner);
      expect(index.findBoundaryForPath(branchMissing)).toBeNull();
    }
  });

  it('selects the nearest owner cut before and after repeated re-entry', async () => {
    const fixture = await createFixture();
    const rootPackage = fixture.package('a', 'a');
    const nestedPackage = fixture.package('a/b/c', 'c');
    const externalPackage = fixture.package('../external', 'external');
    const boundaries = ['a/b', 'a/b/deeper', 'a/b/c/d', 'a/b/c/d/deeper'].map(
      (relativePath) => fixture.boundary(relativePath),
    );
    const paths = fixture.paths(
      'a',
      'a/src.ts',
      'a/b',
      'a/b/src.ts',
      'a/b/deeper/src.ts',
      'a/b/c',
      'a/b/c/src.ts',
      'a/b/c/d',
      'a/b/c/d/src.ts',
      'a/b/c/d/deeper/src.ts',
      'a/b/c/different/src.ts',
      'ab/src.ts',
      '../external/src.ts',
    );

    for (const ordered of [boundaries, boundaries.toReversed()]) {
      const context = fixture.context({
        boundaries: ordered,
        packages: [rootPackage, nestedPackage, externalPackage],
      });
      expectDifferentialClassifications(context, paths);
      const pathIndex = new WorkspaceRegionPathIndex(context);
      const lookup = fixture.lookup({ packages: context.packages, pathIndex });
      for (const filePath of paths) {
        const classification = pathIndex.classifyPath(filePath);
        expect(lookup.findPackageForFile(filePath), filePath).toBe(
          classification.package,
        );
        expect(lookup.findOwnerForFile(filePath)?.directory ?? null).toBe(
          classification.package?.directory ?? null,
        );
        expect(lookup.isInsideActivatedRegion(filePath), filePath).toBe(
          classification.package !== null,
        );
      }
      expect(lookup.findPackageForFile(fixture.path('a/src.ts'))).toBe(
        rootPackage,
      );
      expect(lookup.findPackageForFile(fixture.path('a/b/src.ts'))).toBeNull();
      expect(pathIndex.findBoundaryForPath(fixture.path('a/b/src.ts'))).toBe(
        boundaries[0],
      );
      expect(lookup.findPackageForFile(fixture.path('a/b/c/src.ts'))).toBe(
        nestedPackage,
      );
      expect(
        lookup.findPackageForFile(fixture.path('../external/src.ts')),
      ).toBe(externalPackage);
    }
  });

  it('challenges event ordering and missing descendants across generated topologies', async () => {
    const fixture = await createFixture();
    // Enumerate activation/cut combinations independently at three nested roots.
    // This includes cuts without owners, same-root cuts, repeated cuts, and re-entry.
    const directories = ['a', 'a/b', 'a/b/c'];
    const paths = directories.flatMap((directory) => [
      fixture.path(directory),
      fixture.path(directory, 'missing/deep/file.ts'),
      fixture.path(`${directory}bar`, 'file.ts'),
    ]);
    for (let mask = 0; mask < 64; mask += 1) {
      const packages = directories
        .filter((_, index) => mask & (1 << index))
        .map((directory) => fixture.package(directory, directory));
      const boundaries = directories
        .filter((_, index) => mask & (1 << (index + 3)))
        .map((directory) => fixture.boundary(directory));
      expectDifferentialClassifications(
        fixture.context({ boundaries, packages }),
        paths,
      );
    }
  });

  it('keeps canonical owner attribution when a lexical cut projects above activation', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('physical/owner'), { recursive: true });
    await createDirectorySymlink(
      fixture.path('physical'),
      fixture.path('physical/owner/back'),
    );
    const owner = fixture.package('physical/owner', 'owner');
    const boundary = fixture.boundary('physical/owner/back');
    const context = fixture.context({
      boundaries: [boundary],
      packages: [owner],
    });
    expectDifferentialClassifications(
      context,
      fixture.paths(
        'physical/owner/missing.ts',
        'physical/owner/back/owner/missing.ts',
        'physical/outside.ts',
      ),
    );
    expect(
      new WorkspaceRegionPathIndex(context).findBoundaryForPath(
        fixture.path('physical/owner/missing.ts'),
      ),
    ).toBe(boundary);
  });

  it('preserves source config aliases, missing tails, lexical cache identity and filesystem errors', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('physical/generated'), { recursive: true });
    await writeFile(fixture.path('physical/tsconfig.json'), '{}');
    await writeFile(fixture.path('physical/generated/tsconfig.json'), '{}');
    await createDirectorySymlink(
      fixture.path('physical'),
      fixture.path('alias'),
    );
    const owner = fixture.package('alias', 'owner');
    const context = fixture.context({
      boundaries: [fixture.boundary('alias/generated')],
      identities: [fixture.identity(owner, fixture.path('physical'))],
      packages: [owner],
      sourceConfigPaths: fixture.paths(
        'alias/tsconfig.json',
        'alias/generated/tsconfig.json',
      ),
    });
    const metrics = createTestMetricsRecorder();
    const index = new WorkspaceRegionPathIndex(context, metrics);
    const nativeAliasConfig = nativePath.join(
      fixture.rootDir,
      'alias',
      'tsconfig.json',
    );
    expect(index.isSourceConfigPath(nativeAliasConfig)).toBe(true);
    expect(index.classifyPath(nativeAliasConfig)).toBe(
      index.classifyPath(fixture.path('alias/tsconfig.json')),
    );
    for (const relativePath of [
      'alias/tsconfig.json',
      'physical/tsconfig.json',
    ]) {
      expect(index.isSourceConfigPath(fixture.path(relativePath))).toBe(true);
    }
    for (const relativePath of [
      'alias/generated/tsconfig.json',
      'physical/generated/tsconfig.json',
      'physical/other.json',
    ]) {
      expect(index.isSourceConfigPath(fixture.path(relativePath))).toBe(false);
    }
    const paths = fixture.paths(
      'alias/missing/deep.ts',
      'physical/missing/deep.ts',
      'alias/tsconfig.json/package.json',
      'physical/tsconfig.json/package.json',
      'alias/generated/missing.ts',
      'outside.ts',
    );
    expect(
      canonicalProjectedPathSync(
        fixture.path('alias/tsconfig.json/package.json'),
      ),
    ).toBe(fixture.path('physical/tsconfig.json/package.json'));
    expectDifferentialClassifications(context, paths);
    for (const filePath of paths) {
      const first = index.classifyPath(filePath);
      const before = metrics
        .snapshot()
        .filter((metric) => metric.name.startsWith('canonical-'));
      expect(index.classifyPath(filePath)).toBe(first);
      expect(
        metrics
          .snapshot()
          .filter((metric) => metric.name.startsWith('canonical-')),
      ).toEqual(before);
    }
    // A link loop produces ELOOP, not a missing-tail projection or outside result.
    if (process.platform === 'win32') return;
    await symlink(fixture.path('loop'), fixture.path('loop'), 'dir');
    expect(() => index.classifyPath(fixture.path('loop/file.ts'))).toThrow(
      expect.objectContaining({ code: 'ELOOP' }),
    );
  });

  it('preserves canonical projection across shared absent prefixes, dangling links, sibling symlinks, and UNC roots', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('pkg/src'), { recursive: true });
    await mkdir(fixture.path('external-target'), { recursive: true });
    await writeFile(fixture.path('pkg/src/real.ts'), 'export {};');
    await createDirectorySymlink(
      fixture.path('external-target'),
      fixture.path('pkg/src/linked-sibling'),
    );
    await symlink(
      fixture.path('does-not-exist-anywhere'),
      fixture.path('pkg/src/dangling'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const targetPackage = fixture.package('pkg', '@fixture/pkg');
    const context = fixture.context({ packages: [targetPackage] });
    const index = new WorkspaceRegionPathIndex(context);

    const probes = fixture.paths(
      'pkg/src/absent-dir/deep/a/b/first.ts',
      'pkg/src/absent-dir/deep/a/b/second.ts',
      'pkg/src/absent-dir/deep/other/third.ts',
      'pkg/src/dangling',
      'pkg/src/dangling/nested/file.ts',
      'pkg/src/linked-sibling/missing.ts',
      'pkg/src/real.ts/not-a-dir/child.ts',
    );
    for (const probe of probes) {
      expect(index.classifyPath(probe).canonicalPath, probe).toBe(
        canonicalProjectedPathSync(probe),
      );
    }
    expectDifferentialClassifications(context, probes);

    // Zero-allocation trie lookup must preserve UNC and POSIX root segments.
    const uncPackage: WorkspacePackage = {
      directory: '//server/share/repo/packages/app',
      manifest: { name: 'unc' },
      name: 'unc',
    };
    const uncIndex = new WorkspaceRegionPathIndex(
      createContext({
        identities: [
          {
            canonicalDirectory: '//server/share/repo/packages/app',
            displayDirectory: 'packages/app',
            package: uncPackage,
          },
        ],
        packages: [uncPackage],
        rootDir: '//server/share/repo',
      }),
    );
    expect(
      uncIndex.classifyPhysicalPath('//server/share/repo/packages/app/src.ts')
        .package,
    ).toBe(uncPackage);
    expect(
      uncIndex.classifyPhysicalPath('//server/share/repo/packages/app/')
        .package,
    ).toBe(uncPackage);
    expect(
      uncIndex.classifyPhysicalPath('//server/share/other/packages/app/src.ts')
        .package,
    ).toBeNull();
  });

  it('preserves canonical resolution for regular, symlinked, missing, and differently cased siblings after parent dirent caching', async () => {
    const fixture = await createFixture();
    await mkdir(fixture.path('pkg/src'), { recursive: true });
    await mkdir(fixture.path('outside'), { recursive: true });
    await writeFile(fixture.path('pkg/src/a.ts'), 'export {};');
    await writeFile(fixture.path('pkg/src/b.ts'), 'export {};');
    await writeFile(fixture.path('pkg/src/c.ts'), 'export {};');
    await writeFile(fixture.path('pkg/src/MixedCase.ts'), 'export {};');
    await writeFile(fixture.path('outside/target.ts'), 'export {};');
    await symlink(
      fixture.path('outside/target.ts'),
      fixture.path('pkg/src/linked-file.ts'),
    );
    const targetPackage = fixture.package('pkg', '@fixture/pkg');
    const context = fixture.context({ packages: [targetPackage] });
    const index = new WorkspaceRegionPathIndex(context);

    const probes = fixture.paths(
      'pkg/src/a.ts',
      'pkg/src/b.ts',
      'pkg/src/c.ts',
      'pkg/src/linked-file.ts',
      'pkg/src/absent-sibling.ts',
      'pkg/src/mixedcase.ts',
    );
    for (const probe of probes) {
      expect(index.classifyPath(probe).canonicalPath, probe).toBe(
        canonicalProjectedPathSync(probe),
      );
    }
    expect(
      index.findPackageForPath(fixture.path('pkg/src/linked-file.ts')),
    ).toBeNull();
    expect(index.findPackageForPath(fixture.path('pkg/src/c.ts'))).toBe(
      targetPackage,
    );
  });
});
