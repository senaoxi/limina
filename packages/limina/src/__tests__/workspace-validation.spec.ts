import type { ResolvedLiminaConfig } from '#config/runner';
import type { WorkspacePackage } from '#core/workspace/actions';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectValidatedWorkspaceContext,
  WorkspaceRegionPathIndex,
} from '../core/workspace/validated-context';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createTestMetricsRecorder } from './helpers/metrics';
import {
  createFixturePathResolver,
  toPortablePath,
  toPortableRelativePath,
} from './helpers/path';

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

async function createFixture(files: Record<string, string> = {}): Promise<{
  cleanup: () => Promise<void>;
  config: ResolvedLiminaConfig;
  path: (...segments: string[]) => string;
  rootDir: string;
}> {
  const rootDirectoryTemporaryPath = await mkdtemp(
    path.join(tmpdir(), 'limina-workspace-validation-'),
  );
  const rootDirectory = await realpath(rootDirectoryTemporaryPath);
  const fixturePath = createFixturePathResolver(rootDirectory);
  const allFiles = {
    'limina.config.mjs': `export default {};
`,
    'package.json': json({ name: 'fixture-root', private: true }),
    'pnpm-workspace.yaml': 'packages: []\n',
    ...files,
  };
  for (const [relativePath, content] of Object.entries(allFiles)) {
    await writeText(fixturePath(relativePath), content);
  }

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    config: withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: rootDirectory,
    }),
    path: fixturePath,
    rootDir: rootDirectory,
  };
}

function workspacePackage(directory: string, name: string): WorkspacePackage {
  return {
    directory,
    manifest: { name, private: true },
    name,
  };
}

describe('validated workspace context', () => {
  it('blocks lexical package aliases with the same canonical identity', async () => {
    const fixture = await createFixture({
      'packages/real/package.json': json({
        name: '@fixture/real',
        private: true,
      }),
    });
    await symlink(
      fixture.path('packages/real'),
      fixture.path('packages/alias'),
    );

    try {
      const validation = collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/real'), '@fixture/real'),
          workspacePackage(fixture.path('packages/alias'), '@fixture/alias'),
        ],
      });
      await expect(validation).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_PACKAGE_IDENTITY_CONFLICT',
            filePath: 'packages/real/package.json',
          }),
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('validates canonical identity after lexical package exclusion', async () => {
    const fixture = await createFixture({
      'packages/real/package.json': json({
        name: '@fixture/real',
        private: true,
      }),
    });
    await symlink(
      fixture.path('packages/real'),
      fixture.path('packages/alias'),
    );
    (fixture.config.scope ??= {}).regions = {
      exclude: [
        {
          include: ['packages/alias'],
          kind: 'workspace-package',
          reason: 'The alias is not a separate package owner.',
        },
      ],
    };

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/real'), '@fixture/real'),
          workspacePackage(fixture.path('packages/alias'), '@fixture/alias'),
        ],
      });

      expect(context.rawPackages).toHaveLength(2);
      expect(
        context.packages.map((workspacePackage) => workspacePackage.name),
      ).toEqual(['@fixture/real']);
      expect(context.packageIdentities).toEqual([
        expect.objectContaining({ displayDirectory: 'packages/real' }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps config-relative parent selectors for external package exclusions', async () => {
    const fixture = await createFixture();
    const externalRootTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-external-package-'),
    );
    const externalRoot = await realpath(externalRootTemporaryPath);
    await writeText(
      path.join(externalRoot, 'package.json'),
      json({ name: '@fixture/external', private: true }),
    );
    (fixture.config.scope ??= {}).regions = {
      exclude: [
        {
          include: [toPortableRelativePath(fixture.rootDir, externalRoot)],
          kind: 'workspace-package',
          reason: 'The external package is checked separately.',
        },
      ],
    };

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [workspacePackage(externalRoot, '@fixture/external')],
      });

      expect(context.rawPackages).toHaveLength(1);
      expect(context.packages).toEqual([]);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('uses canonical identity for owner lookup while preserving lexical package display', async () => {
    const fixture = await createFixture();
    const physicalRootTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-physical-package-'),
    );
    const physicalRoot = await realpath(physicalRootTemporaryPath);
    await writeText(
      path.join(physicalRoot, 'package.json'),
      json({ name: '@fixture/external', private: true }),
    );
    await writeText(path.join(physicalRoot, 'src/index.ts'), 'export {};\n');
    await mkdir(fixture.path('packages'), { recursive: true });
    await symlink(physicalRoot, fixture.path('packages/external'));

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(
            fixture.path('packages/external'),
            '@fixture/external',
          ),
        ],
      });
      const pathIndex = new WorkspaceRegionPathIndex(context);

      expect(context.packageIdentities[0]?.displayDirectory).toBe(
        'packages/external',
      );
      expect(
        pathIndex.findPackageForPath(path.join(physicalRoot, 'src/index.ts'))
          ?.name,
      ).toBe('@fixture/external');
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(physicalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('memoizes projected canonical paths and positive and negative region lookups', async () => {
    const fixture = await createFixture({
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
      }),
    });

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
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
            metric.name === name &&
            (kind === undefined || metric.kind === kind),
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
      expect(metricCount('workspace-path-trie-segment-visit')).toBeGreaterThan(
        2,
      );
    } finally {
      await fixture.cleanup();
    }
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
      const fixture = await createFixture({
        'packages/app/package.json': json({
          name: '@fixture/app',
          private: true,
        }),
      });
      fixture.config.package = {
        entries: [
          { checks: [], name: '@fixture/output', outDir: outDirectory },
        ],
      };

      try {
        const validation = collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            workspacePackage(fixture.path('packages/app'), '@fixture/app'),
          ],
        });
        await expect(validation).rejects.toMatchObject({
          issues: [
            expect.objectContaining({
              code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
              task: 'workspace:validate',
            }),
          ],
        });
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.each(['packages/app/dist', '../shared/dist'])(
    'accepts a dedicated package artifact output at %s',
    async (outDirectory) => {
      const fixture = await createFixture({
        'packages/app/package.json': json({
          name: '@fixture/app',
          private: true,
        }),
      });
      fixture.config.package = {
        entries: [
          { checks: [], name: '@fixture/output', outDir: outDirectory },
        ],
      };

      try {
        const context = await collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            workspacePackage(fixture.path('packages/app'), '@fixture/app'),
          ],
        });

        expect(context.outputRoots).toEqual([fixture.path(outDirectory)]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('allows an output at an excluded overlap boundary without an active descendant', async () => {
    const fixture = await createFixture({
      'packages/parent/fixture/package.json': json({
        name: '@fixture/fixture',
        private: true,
      }),
      'packages/parent/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/parent/package.json': json({
        name: '@fixture/parent',
        private: true,
      }),
    });
    fixture.config.package = {
      entries: [
        {
          checks: [],
          name: '@fixture/output',
          outDir: 'packages/parent/fixture',
        },
      ],
    };
    (fixture.config.scope ??= {}).regions = {
      exclude: [
        {
          include: ['packages/parent/fixture'],
          kind: 'workspace-package',
          reason: 'The nested workspace is checked separately.',
        },
      ],
    };

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/parent'), '@fixture/parent'),
          workspacePackage(
            fixture.path('packages/parent/fixture'),
            '@fixture/fixture',
          ),
        ],
      });

      expect(
        context.packages.map((workspacePackage) => workspacePackage.name),
      ).toEqual(['@fixture/parent']);
      expect(context.outputRoots).toEqual([
        fixture.path('packages/parent/fixture'),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects an output containing an active descendant of an excluded overlap', async () => {
    const fixture = await createFixture({
      'packages/parent/fixture/nested/package.json': json({
        name: '@fixture/nested',
        private: true,
      }),
      'packages/parent/fixture/package.json': json({
        name: '@fixture/fixture',
        private: true,
      }),
      'packages/parent/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/parent/package.json': json({
        name: '@fixture/parent',
        private: true,
      }),
    });
    fixture.config.package = {
      entries: [
        {
          checks: [],
          name: '@fixture/output',
          outDir: 'packages/parent/fixture',
        },
      ],
    };
    (fixture.config.scope ??= {}).regions = {
      exclude: [
        {
          include: ['packages/parent/fixture'],
          kind: 'workspace-package',
          reason: 'The nested workspace is checked separately.',
        },
      ],
    };

    try {
      const validation = collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/parent'), '@fixture/parent'),
          workspacePackage(
            fixture.path('packages/parent/fixture'),
            '@fixture/fixture',
          ),
          workspacePackage(
            fixture.path('packages/parent/fixture/nested'),
            '@fixture/nested',
          ),
        ],
      });
      await expect(validation).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
            reason:
              'The output root equals or contains an activated package root.',
          }),
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([
    ['package.json', { name: 'nested' }, 'package-scope'],
    ['package.json', { workspaces: [] }, 'workspace-root'],
    ['pnpm-workspace.yaml', 'packages: []\n', 'workspace-root'],
  ])('retains the boundary of linked %s (%j)', async (name, data, kind) => {
    const fixture = await createFixture({
      'descriptor-data': typeof data === 'string' ? data : json(data),
      'packages/app/package.json': json({ name: '@fixture/app' }),
      'packages/app/nested/value.ts': 'export const value = 1;',
      'packages/app/nested/tsconfig.json': json({ files: ['value.ts'] }),
    });
    try {
      await symlink(
        fixture.path('descriptor-data'),
        fixture.path('packages/app/nested', name),
      );
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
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
      ).toMatchObject({ package: null, boundary: { kind } });
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not admit linked configs or traverse directory aliases', async () => {
    const fixture = await createFixture({
      'config-data': json({ files: ['value.ts'] }),
      'outside/tsconfig.json': json({ files: [] }),
      'packages/app/package.json': json({ name: '@fixture/app' }),
      'packages/app/value.ts': 'export const value = 1;',
    });
    try {
      await symlink(
        fixture.path('config-data'),
        fixture.path('packages/app/tsconfig.json'),
      );
      await symlink(
        fixture.path('outside'),
        fixture.path('packages/app/alias'),
        'dir',
      );
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
      expect(context.sourceConfigPaths).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['missing', 'directory'])(
    'rejects a descriptor linked to a %s target',
    async (target) => {
      const fixture = await createFixture({
        'packages/app/package.json': json({ name: '@fixture/app' }),
        'packages/app/nested/value.ts': 'export const value = 1;',
      });
      try {
        await symlink(
          fixture.path(target === 'missing' ? 'missing' : 'packages/app'),
          fixture.path('packages/app/nested/package.json'),
        );
        const validation = collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [
            workspacePackage(fixture.path('packages/app'), '@fixture/app'),
          ],
        });
        await expect(validation).rejects.toThrow();
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('never reads tsconfig output declarations behind a nested workspace boundary', async () => {
    const fixture = await createFixture({
      'packages/app/fixture/pnpm-workspace.yaml': 'packages: []\n',
      'packages/app/fixture/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '../../..' } },
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
      }),
    });

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });

      expect(context.sourceConfigPaths).toEqual([]);
      expect(context.boundaries).toEqual([
        expect.objectContaining({
          kind: 'workspace-root',
          rootDir: fixture.path('packages/app/fixture'),
        }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('never reads tsconfig output declarations inside unconditional package output', async () => {
    const fixture = await createFixture({
      'packages/app/generated/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '../../..' } },
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
      }),
    });
    fixture.config.package = {
      entries: [
        {
          checks: [],
          name: '@fixture/output',
          outDir: 'packages/app/generated',
        },
      ],
    };

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });

      expect(context.sourceConfigPaths).toEqual([]);
      expect(context.outputRoots).toEqual([
        fixture.path('packages/app/generated'),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('excludes package descriptors when their link or target is inside an output', async () => {
    const fixture = await createFixture({
      'packages/app/package.json': json({ name: '@fixture/app' }),
      'packages/app/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: './dist' } },
      }),
      'packages/app/dist/..artifacts/manifest': json({ name: 'generated' }),
      'packages/app/dist-next/manifest': json({ name: 'source' }),
      'packages/app/dist-other/package.json': json({ name: 'sibling' }),
    });
    try {
      const generated = fixture.path('packages/app/dist/..artifacts/manifest');
      const source = fixture.path('packages/app/dist-next/manifest');
      await symlink(source, fixture.path('packages/app/dist/package.json'));
      await symlink(
        generated,
        fixture.path('packages/app/dist-next/package.json'),
      );
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
      expect(context.boundaries.map((boundary) => boundary.rootDir)).toEqual([
        fixture.path('packages/app/dist-other'),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a mechanically discovered output parent symlink', async () => {
    const fixture = await createFixture();
    const physicalRootTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-output-physical-package-'),
    );
    const physicalRoot = await realpath(physicalRootTemporaryPath);
    await writeText(
      path.join(physicalRoot, 'package.json'),
      json({ name: '@fixture/external', private: true }),
    );
    await writeText(
      path.join(physicalRoot, 'generated/tsconfig.json'),
      json({ compilerOptions: { noEmit: true } }),
    );
    await symlink(physicalRoot, fixture.path('alias'));
    fixture.config.package = {
      entries: [
        {
          checks: [],
          name: '@fixture/output',
          outDir: 'alias/generated',
        },
      ],
    };

    try {
      await expect(
        collectValidatedWorkspaceContext({
          config: fixture.config,
          rawPackages: [workspacePackage(physicalRoot, '@fixture/external')],
        }),
      ).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
          }),
        ],
      });
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(physicalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('authenticates a package-local output through a symlinked workspace root', async () => {
    const containerTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-symlinked-workspace-'),
    );
    const container = await realpath(containerTemporaryPath);
    const physicalRoot = path.join(container, 'workspace');
    const logicalRoot = path.join(container, 'workspace-link');
    await writeText(
      path.join(physicalRoot, 'package.json'),
      json({ name: '@fixture/root', private: true }),
    );
    await writeText(
      path.join(physicalRoot, 'pnpm-workspace.yaml'),
      'packages: []\n',
    );
    await writeText(
      path.join(physicalRoot, 'limina.config.mjs'),
      `export default {};
`,
    );
    await writeText(
      path.join(physicalRoot, 'tsconfig.json'),
      json({ liminaOptions: { outputs: { outDir: './dist' } } }),
    );
    await symlink(physicalRoot, logicalRoot);

    try {
      const sourceConfigPath = path.join(logicalRoot, 'tsconfig.json');
      const context = await collectValidatedWorkspaceContext({
        config: withFixtureGovernanceRoot({
          configPath: path.join(logicalRoot, 'limina.config.mjs'),
          rootDir: logicalRoot,
        }),
        rawPackages: [workspacePackage(logicalRoot, '@fixture/root')],
      });
      const capability = context.outputMutationAuthorities?.get(
        toPortablePath(sourceConfigPath),
      );

      expect(toPortablePath(capability?.outputRoot ?? '')).toBe(
        toPortablePath(path.join(logicalRoot, 'dist')),
      );
      expect(
        toPortablePath(capability?.authority.trustedBaseLogicalPath ?? ''),
      ).toBe(toPortablePath(logicalRoot));
      expect(capability?.authority.trustedBaseIdentity.logicalEntry.kind).toBe(
        'symlink',
      );
    } finally {
      await rm(container, { force: true, recursive: true });
    }
  });

  it('authenticates output below a symlinked activated package root', async () => {
    const fixture = await createFixture();
    const physicalPackage = fixture.path('physical/app');
    const logicalPackage = fixture.path('packages/app');
    await writeText(
      path.join(physicalPackage, 'package.json'),
      json({ name: '@fixture/app', private: true }),
    );
    await writeText(
      path.join(physicalPackage, 'tsconfig.json'),
      json({ liminaOptions: { outputs: { outDir: './dist' } } }),
    );
    await mkdir(path.dirname(logicalPackage), { recursive: true });
    await symlink(physicalPackage, logicalPackage);

    try {
      const sourceConfigPath = path.join(logicalPackage, 'tsconfig.json');
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [workspacePackage(logicalPackage, '@fixture/app')],
      });
      const capability = context.outputMutationAuthorities?.get(
        toPortablePath(sourceConfigPath),
      );

      expect(toPortablePath(capability?.outputRoot ?? '')).toBe(
        toPortablePath(path.join(logicalPackage, 'dist')),
      );
      expect(
        toPortablePath(capability?.authority.trustedBaseLogicalPath ?? ''),
      ).toBe(toPortablePath(logicalPackage));
      expect(capability?.authority.trustedBaseIdentity.logicalEntry.kind).toBe(
        'symlink',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('signs an exact authority for a missing external output under ordinary parents', async () => {
    const containerTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-external-output-'),
    );
    const container = await realpath(containerTemporaryPath);
    const repoRoot = path.join(container, 'repo');
    const packageRoot = path.join(repoRoot, 'packages/a');
    await writeText(
      path.join(repoRoot, 'package.json'),
      json({ name: '@fixture/root', private: true }),
    );
    await writeText(
      path.join(repoRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    );
    await writeText(
      path.join(repoRoot, 'limina.config.mjs'),
      `export default {};
`,
    );
    await writeText(
      path.join(packageRoot, 'package.json'),
      json({ name: '@fixture/a', private: true }),
    );
    await writeText(
      path.join(packageRoot, 'tsconfig.json'),
      json({
        liminaOptions: { outputs: { outDir: '../../../artifacts/a' } },
      }),
    );

    try {
      const sourceConfigPath = path.join(packageRoot, 'tsconfig.json');
      const outputRoot = path.join(container, 'artifacts/a');
      const context = await collectValidatedWorkspaceContext({
        config: withFixtureGovernanceRoot({
          configPath: path.join(repoRoot, 'limina.config.mjs'),
          rootDir: repoRoot,
        }),
        rawPackages: [workspacePackage(packageRoot, '@fixture/a')],
      });
      const capability = context.outputMutationAuthorities?.get(
        toPortablePath(sourceConfigPath),
      );

      expect(toPortablePath(capability?.outputRoot ?? '')).toBe(
        toPortablePath(outputRoot),
      );
      expect(
        toPortablePath(capability?.authority.logicalMutationRoot ?? ''),
      ).toBe(toPortablePath(outputRoot));
      expect(
        toPortablePath(capability?.authority.trustedBaseLogicalPath ?? ''),
      ).toBe(toPortablePath(container));
    } finally {
      await rm(container, { force: true, recursive: true });
    }
  });

  it('does not sign an external output authority through an existing parent symlink', async () => {
    const containerTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-external-output-link-'),
    );
    const container = await realpath(containerTemporaryPath);
    const repoRoot = path.join(container, 'repo');
    const packageRoot = path.join(repoRoot, 'packages/a');
    const externalRoot = path.join(container, 'external');
    const markerPath = path.join(externalRoot, 'marker.txt');
    await writeText(markerPath, 'external marker\n');
    await writeText(
      path.join(repoRoot, 'package.json'),
      json({ name: '@fixture/root', private: true }),
    );
    await writeText(
      path.join(repoRoot, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    );
    await writeText(
      path.join(repoRoot, 'limina.config.mjs'),
      `export default {};
`,
    );
    await writeText(
      path.join(packageRoot, 'package.json'),
      json({ name: '@fixture/a', private: true }),
    );
    await writeText(
      path.join(packageRoot, 'tsconfig.json'),
      json({
        liminaOptions: { outputs: { outDir: '../../../artifacts/a' } },
      }),
    );
    await symlink(externalRoot, path.join(container, 'artifacts'));

    try {
      const validation = collectValidatedWorkspaceContext({
        config: withFixtureGovernanceRoot({
          configPath: path.join(repoRoot, 'limina.config.mjs'),
          rootDir: repoRoot,
        }),
        rawPackages: [workspacePackage(packageRoot, '@fixture/a')],
      });
      await expect(validation).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_OUTPUT_ROOT_INVALID',
          }),
        ],
      });
      await expect(readFile(markerPath, 'utf8')).resolves.toBe(
        'external marker\n',
      );
    } finally {
      await rm(container, { force: true, recursive: true });
    }
  });

  it('applies cross-island outputs in one workspace-global fixed point', async () => {
    const fixture = await createFixture({
      'packages/a/package.json': json({ name: '@fixture/a', private: true }),
      'packages/a/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '../b/generated' } },
      }),
      'packages/b/generated/pnpm-workspace.yaml': 'packages: []\n',
      'packages/b/package.json': json({ name: '@fixture/b', private: true }),
    });

    try {
      const context = await collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/a'), '@fixture/a'),
          workspacePackage(fixture.path('packages/b'), '@fixture/b'),
        ],
      });

      expect(context.outputRoots).toEqual([
        fixture.path('packages/b/generated'),
      ]);
      expect(context.sourceConfigPaths).toEqual([
        fixture.path('packages/a/tsconfig.json'),
      ]);
      const expectedBoundaries = expect.arrayContaining([
        expect.objectContaining({
          path: fixture.path('packages/b/generated/pnpm-workspace.yaml'),
        }),
      ]);
      expect(context.descriptorCandidates).not.toEqual(expectedBoundaries);
      expect(context.boundaries).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports a self-output visibility cycle', async () => {
    const fixture = await createFixture({
      'packages/app/config/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '.' } },
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
      }),
    });

    try {
      const validation = collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
      await expect(validation).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_OUTPUT_CYCLE',
          }),
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports a mutual-output visibility cycle', async () => {
    const fixture = await createFixture({
      'packages/app/a/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '../b' } },
      }),
      'packages/app/b/tsconfig.json': json({
        liminaOptions: { outputs: { outDir: '../a' } },
      }),
      'packages/app/package.json': json({
        name: '@fixture/app',
        private: true,
      }),
    });

    try {
      const validation = collectValidatedWorkspaceContext({
        config: fixture.config,
        rawPackages: [
          workspacePackage(fixture.path('packages/app'), '@fixture/app'),
        ],
      });
      await expect(validation).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            code: 'LIMINA_WORKSPACE_OUTPUT_CYCLE',
          }),
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  });
});
