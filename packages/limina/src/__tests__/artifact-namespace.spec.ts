import {
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeStaleGeneratedFiles } from '../core/build-graph/artifact-ledger';
import { writeGeneratedContent } from '../core/build-graph/artifact-writer';
import {
  createRelativePath,
  getGeneratedDtsConfigPath,
  getGeneratedOutDir as getGeneratedOutDirectory,
  getGeneratedOutputProjectConfigPath,
  getGeneratedOutputSolutionConfigPath,
  getGeneratedOutputTsBuildInfoPath,
  getGeneratedSolutionBuildConfigPath,
  getGeneratedTsBuildInfoPath,
} from '../core/build-graph/generated/paths';
import { assertDistinctGeneratedProjectPaths } from '../core/build-graph/generated/project-paths';
import { materializeGeneratedArtifactPlan } from '../core/build-graph/materializer';
import {
  ArtifactNamespaceContainmentError,
  createLiminaArtifactNamespace,
} from '../domain/artifacts/namespace';
import {
  type ArtifactChange,
  type ArtifactPlan,
} from '../domain/artifacts/plan';
import {
  createFixtureArtifactPlan,
  createFixtureMaterializationPlan,
  fixtureArtifactLedgerContent,
} from './helpers/artifact-plan';
import {
  createTemporaryDirectory,
  isFileExists,
} from './helpers/fixture-files';
import { createTestMetricsRecorder } from './helpers/metrics';
import { createFixturePathResolver } from './helpers/path';

describe('generated config paths', () => {
  it.each([
    ['C:/workspace/.limina/project.json', 'C:/workspace/dist', '../dist'],
    ['C:/workspace/.limina/project.json', 'D:/dist', 'D:/dist'],
    [
      '//server/project/.limina/project.json',
      '//server/output/dist',
      '//server/output/dist',
    ],
  ])(
    'serializes an absolute option from %s to %s',
    (config, target, expected) => {
      expect(createRelativePath(config, target)).toBe(expected);
    },
  );
});

async function createFixture(): Promise<{
  cleanup: () => Promise<void>;
  path: (...segments: string[]) => string;
  rootDir: string;
}> {
  const rootDirectory = await createTemporaryDirectory(
    'limina-artifact-namespace-',
  );
  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    path: createFixturePathResolver(rootDirectory),
    rootDir: rootDirectory,
  };
}

function createChange(
  filePath: string,
  content = 'generated\n',
): Exclude<ArtifactChange, { status: 'delete' }> {
  return {
    artifact: {
      content,
      kind: 'generated-config',
      origin: { domain: 'test' },
      path: filePath,
    },
    status: 'create',
  };
}

function createUnchangedChange(
  filePath: string,
  content = 'generated\n',
): Extract<ArtifactChange, { status: 'unchanged' }> {
  return {
    artifact: {
      content,
      kind: 'generated-config',
      origin: { domain: 'test' },
      path: filePath,
    },
    status: 'unchanged',
  };
}

describe('trusted artifact namespace', () => {
  it('rejects distinct projects assigned the same generated configuration path', async () => {
    const fixture = await createFixture();
    try {
      const first = {
        checkerName: 'tsc' as const,
        configPath: fixture.path('packages/app/tsconfig.json'),
        dtsConfigPath: fixture.path('.limina/shared.json'),
        outputConfigPath: fixture.path('.limina/output.json'),
        outputOptions: null,
        packageRootDir: fixture.path('packages/app'),
      };
      const second = {
        ...first,
        configPath: fixture.path('packages/app/tsconfig.tsconfig.json'),
      };
      expect(() =>
        assertDistinctGeneratedProjectPaths({
          rootDir: fixture.rootDir,
          projects: [first, second],
        }),
      ).toThrow('Generated project path collision');
      expect(() =>
        assertDistinctGeneratedProjectPaths({
          rootDir: fixture.rootDir,
          projects: [first, first],
        }),
      ).not.toThrow();
    } finally {
      await fixture.cleanup();
    }
  });

  it('maps every external generated path through external/<stable-id> without dot-dot segments', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-external-package-',
    );
    const sourceConfigPath = path.join(
      externalRoot,
      'configs/tsconfig.lib.json',
    );
    await mkdir(path.dirname(sourceConfigPath), { recursive: true });
    await writeFile(sourceConfigPath, '{}\n');
    const sharedOptions = {
      checkerName: 'tsc',
      packageRootDir: externalRoot,
      rootDir: fixture.rootDir,
      sourceConfigPath,
    };
    const generatedPaths = [
      getGeneratedDtsConfigPath(sharedOptions),
      getGeneratedOutDirectory(sharedOptions),
      getGeneratedOutputProjectConfigPath(sharedOptions),
      getGeneratedOutputSolutionConfigPath(sharedOptions),
      getGeneratedOutputTsBuildInfoPath(sharedOptions),
      getGeneratedSolutionBuildConfigPath(sharedOptions),
      getGeneratedTsBuildInfoPath(sharedOptions),
    ];

    try {
      for (const generatedPath of generatedPaths) {
        const relativePath = path.relative(
          fixture.path('.limina'),
          generatedPath,
        );
        expect(relativePath.split(path.sep)).not.toContain('..');
        expect(relativePath.replaceAll(path.sep, '/')).toMatch(
          /(?:^|\/)external\/[a-f0-9]{64}(?:\/|$)/u,
        );
      }
      expect(new Set(generatedPaths).size).toBe(generatedPaths.length);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects an external source config outside its activated package root', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-external-package-',
    );
    const outsideRoot = await createTemporaryDirectory(
      'limina-external-outside-',
    );

    try {
      expect(() =>
        getGeneratedDtsConfigPath({
          checkerName: 'tsc',
          packageRootDir: externalRoot,
          rootDir: fixture.rootDir,
          sourceConfigPath: path.join(outsideRoot, 'tsconfig.json'),
        }),
      ).toThrow(/outside its activated package root/u);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
        rm(outsideRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects lexical escapes while planning', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });

    const outsidePath = fixture.path('outside.json');
    try {
      await expect(
        createFixtureArtifactPlan(namespace, [createChange(outsidePath)], []),
      ).rejects.toThrow(ArtifactNamespaceContainmentError);
      await expect(
        createFixtureArtifactPlan(namespace, [], [outsidePath]),
      ).rejects.toThrow(ArtifactNamespaceContainmentError);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects stale generation plans before creating a file', async () => {
    const fixture = await createFixture();
    const generationZero = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const generationOne = createLiminaArtifactNamespace({
      generation: 1,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/generated.json');
    const plan = await createFixtureArtifactPlan(
      generationZero,
      [createChange(targetPath)],
      [targetPath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(generationOne, plan),
      ).rejects.toThrow(/different preflight generation/u);
      await expect(isFileExists(targetPath)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps coexisting generation plans attributed to their own resources', async () => {
    const fixture = await createFixture();
    const generationZero = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const generationOne = createLiminaArtifactNamespace({
      generation: 1,
      rootDir: fixture.rootDir,
    });
    const generationZeroPath = fixture.path('.limina/generation-zero.json');
    const generationOnePath = fixture.path('.limina/generation-one.json');
    const generationZeroPlan = await createFixtureMaterializationPlan(
      generationZero,
      [createChange(generationZeroPath, 'generation-zero\n')],
    );

    try {
      await materializeGeneratedArtifactPlan(
        generationZero,
        generationZeroPlan,
      );
      const generationOnePlan = await createFixtureMaterializationPlan(
        generationOne,
        [
          createUnchangedChange(generationZeroPath, 'generation-zero\n'),
          createChange(generationOnePath, 'generation-one\n'),
        ],
      );
      await materializeGeneratedArtifactPlan(generationOne, generationOnePlan);

      await expect(
        materializeGeneratedArtifactPlan(generationOne, generationZeroPlan),
      ).rejects.toThrow(/different preflight generation/u);
      await expect(readFile(generationZeroPath, 'utf8')).resolves.toBe(
        'generation-zero\n',
      );
      await expect(readFile(generationOnePath, 'utf8')).resolves.toBe(
        'generation-one\n',
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a forged plan even when it copies an authentic generation token', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/generated.json');
    const authentic = await createFixtureArtifactPlan(
      namespace,
      [createChange(targetPath)],
      [targetPath],
    );
    const forged = { ...authentic } as ArtifactPlan;

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, forged),
      ).rejects.toThrow(/Unauthenticated generated artifact plan/u);
      await expect(isFileExists(targetPath)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a symlinked .limina root without touching its destination', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-artifact-destination-',
    );
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/generated.json');
    await symlink(externalRoot, namespace.rootDir, 'dir');
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createChange(targetPath)],
      [targetPath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
      await expect(
        isFileExists(path.join(externalRoot, 'generated.json')),
      ).resolves.toBe(false);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects an intermediate directory symlink before any plan mutation', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-artifact-destination-',
    );
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const safePath = fixture.path('.limina/a-safe.json');
    const unsafePath = fixture.path('.limina/z-linked/generated.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await symlink(externalRoot, fixture.path('.limina/z-linked'), 'dir');
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createChange(safePath), createChange(unsafePath)],
      [safePath, unsafePath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
      await expect(isFileExists(safePath)).resolves.toBe(false);
      await expect(
        isFileExists(path.join(externalRoot, 'generated.json')),
      ).resolves.toBe(false);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects existing symlink and non-file targets for create, update, and delete', async () => {
    const fixture = await createFixture();
    const externalPath = fixture.path('external.json');
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const linkedTarget = fixture.path('.limina/linked.json');
    const directoryTarget = fixture.path('.limina/directory.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(externalPath, 'external\n');
    await symlink(externalPath, linkedTarget);
    await mkdir(directoryTarget);

    try {
      for (const plan of [
        await createFixtureArtifactPlan(
          namespace,
          [
            {
              artifact: {
                ...createChange(linkedTarget).artifact,
                content: 'updated\n',
              },
              status: 'update',
            },
          ],
          [linkedTarget],
        ),
        await createFixtureArtifactPlan(
          namespace,
          [{ path: linkedTarget, status: 'delete' }],
          [],
        ),
        await createFixtureArtifactPlan(
          namespace,
          [createChange(directoryTarget)],
          [directoryTarget],
        ),
      ]) {
        await expect(
          materializeGeneratedArtifactPlan(namespace, plan),
        ).rejects.toThrow(ArtifactNamespaceContainmentError);
      }
      expect(await readFile(externalPath, 'utf8')).toBe('external\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a symlinked .limina root for an all-unchanged plan', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-artifact-destination-',
    );
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/generated.json');
    await writeFile(path.join(externalRoot, 'generated.json'), 'generated\n');
    await symlink(externalRoot, namespace.rootDir, 'dir');
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createUnchangedChange(targetPath)],
      [targetPath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
      expect(
        await readFile(path.join(externalRoot, 'generated.json'), 'utf8'),
      ).toBe('generated\n');
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects a symlinked intermediate directory for an all-unchanged plan', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-artifact-destination-',
    );
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/configs/generated.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(path.join(externalRoot, 'generated.json'), 'generated\n');
    await symlink(externalRoot, fixture.path('.limina/configs'), 'dir');
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createUnchangedChange(targetPath)],
      [targetPath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('rejects an unchanged target that is itself a symlink', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const externalPath = fixture.path('external.json');
    const targetPath = fixture.path('.limina/generated.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(externalPath, 'generated\n');
    await symlink(externalPath, targetPath);
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createUnchangedChange(targetPath)],
      [targetPath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
      expect(await readFile(externalPath, 'utf8')).toBe('generated\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects an unsafe unchanged target in a mixed plan before any mutation', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const externalPath = fixture.path('external.json');
    const safePath = fixture.path('.limina/a-safe.json');
    const unsafePath = fixture.path('.limina/z-unsafe.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(externalPath, 'generated\n');
    await symlink(externalPath, unsafePath);
    const plan = await createFixtureArtifactPlan(
      namespace,
      [createChange(safePath), createUnchangedChange(unsafePath)],
      [safePath, unsafePath],
    );

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan),
      ).rejects.toThrow(/crosses a symbolic link/u);
      await expect(isFileExists(safePath)).resolves.toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not change unchanged regular-file content or mtime', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const targetPath = fixture.path('.limina/generated.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(targetPath, 'generated\n');
    await utimes(targetPath, 1_700_000_000, 1_700_000_000);
    const before = await stat(targetPath);
    const plan = await createFixtureMaterializationPlan(namespace, [
      createUnchangedChange(targetPath),
    ]);

    try {
      await materializeGeneratedArtifactPlan(namespace, plan);
      const after = await stat(targetPath);
      expect(await readFile(targetPath, 'utf8')).toBe('generated\n');
      expect(after.mtimeMs).toBe(before.mtimeMs);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['create', 'update', 'delete'] as const)(
    'immediately rechecks a %s target after batch validation',
    async (status) => {
      const fixture = await createFixture();
      const namespace = createLiminaArtifactNamespace({
        generation: 0,
        rootDir: fixture.rootDir,
      });
      const externalPath = fixture.path('external.json');
      const targetPath = fixture.path(`.limina/${status}.json`);
      await mkdir(namespace.rootDir, { recursive: true });
      await writeFile(externalPath, 'external\n');
      if (status !== 'create') await writeFile(targetPath, 'generated\n');
      const change: ArtifactChange =
        status === 'delete'
          ? { path: targetPath, status }
          : {
              artifact: createChange(targetPath).artifact,
              status,
            };
      const plan = await createFixtureArtifactPlan(
        namespace,
        [change],
        [targetPath],
      );

      try {
        await expect(
          materializeGeneratedArtifactPlan(namespace, plan, {
            afterPlanSafetyValidation: async () => {
              await rm(targetPath, { force: true });
              await symlink(externalPath, targetPath);
            },
          }),
        ).rejects.toThrow(/crosses a symbolic link/u);
        expect(await readFile(externalPath, 'utf8')).toBe('external\n');
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('checks every unique batch safety node at most once', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const firstPath = fixture.path('.limina/shared/nested/first.json');
    const secondPath = fixture.path('.limina/shared/nested/second.json');
    await mkdir(path.dirname(firstPath), { recursive: true });
    await writeFile(firstPath, 'generated\n');
    await writeFile(secondPath, 'generated\n');
    const metrics = createTestMetricsRecorder();
    const plan = await createFixtureMaterializationPlan(namespace, [
      createUnchangedChange(firstPath),
      createUnchangedChange(secondPath),
    ]);

    try {
      await materializeGeneratedArtifactPlan(namespace, plan, { metrics });
      const snapshot = metrics.snapshot();
      const uniqueNodes = snapshot.find(
        (metric) => metric.name === 'artifact-safety-unique-node',
      )?.count;
      const lstatCalls = snapshot.find(
        (metric) => metric.name === 'artifact-safety-lstat',
      )?.count;
      expect(uniqueNodes).toBe(6);
      expect(lstatCalls).toBeLessThanOrEqual(uniqueNodes ?? 0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('batch-validates and immediately rechecks a stale owned deletion', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const stalePath = fixture.path('.limina/stale.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(stalePath, 'stale\n');
    await writeFile(
      fixture.path('.limina/manifest.json'),
      fixtureArtifactLedgerContent(['manifest.json', 'stale.json']),
    );
    const metrics = createTestMetricsRecorder();
    const plan = await createFixtureMaterializationPlan(namespace, [
      { path: stalePath, status: 'delete' },
    ]);

    try {
      await materializeGeneratedArtifactPlan(namespace, plan, {
        beforeMutation(change) {
          if (change.status !== 'delete') return;
          expect(
            metrics
              .snapshot()
              .find(
                (metric) => metric.name === 'artifact-safety-immediate-recheck',
              )?.count,
          ).toBe(1);
        },
        metrics,
      });
      await expect(isFileExists(stalePath)).resolves.toBe(false);
      const snapshot = metrics.snapshot();
      expect(
        snapshot.find((metric) => metric.name === 'artifact-safety-lstat')
          ?.count,
      ).toBeGreaterThan(0);
      expect(
        snapshot.find(
          (metric) =>
            metric.name === 'artifact-mutation' && metric.kind === 'delete',
        )?.count,
      ).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps the manifest last and unchanged when an earlier mutation fails', async () => {
    const fixture = await createFixture();
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const firstPath = fixture.path('.limina/a-first.json');
    const failingPath = fixture.path('.limina/z-failing.json');
    const manifestPath = fixture.path('.limina/manifest.json');
    await mkdir(namespace.rootDir, { recursive: true });
    await writeFile(failingPath, 'old\n');
    const oldManifest = fixtureArtifactLedgerContent([
      'manifest.json',
      'z-failing.json',
    ]);
    await writeFile(manifestPath, oldManifest);
    const plan = await createFixtureMaterializationPlan(namespace, [
      createChange(firstPath),
      { artifact: createChange(failingPath).artifact, status: 'update' },
    ]);
    const pendingMutations: string[] = [];

    try {
      await expect(
        materializeGeneratedArtifactPlan(namespace, plan, {
          beforeMutation(change) {
            const targetPath =
              change.status === 'delete' ? change.path : change.artifact.path;
            pendingMutations.push(targetPath);
            if (targetPath === failingPath) throw new Error('injected failure');
          },
        }),
      ).rejects.toThrow(/injected failure/u);
      expect(pendingMutations).toEqual([firstPath, failingPath]);
      expect(await readFile(firstPath, 'utf8')).toBe('generated\n');
      expect(await readFile(manifestPath, 'utf8')).toBe(oldManifest);
    } finally {
      await fixture.cleanup();
    }
  });

  it('materializes and deletes multi-directory batches safely while rejecting late symlink swaps', async () => {
    const fixture = await createFixture();
    const externalRoot = await createTemporaryDirectory(
      'limina-artifact-batch-ext-',
    );
    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: fixture.rootDir,
    });
    const paths = Array.from({ length: 24 }, (_, index) =>
      fixture.path(
        '.limina',
        'tsconfig',
        `group-${index % 4}`,
        `pkg-${index}`,
        'tsconfig.dts.json',
      ),
    );
    const firstPlan = await createFixtureMaterializationPlan(
      namespace,
      paths.map((filePath, index) => createChange(filePath, `v1-${index}\n`)),
    );

    try {
      await materializeGeneratedArtifactPlan(namespace, firstPlan);
      for (const [index, filePath] of paths.entries()) {
        expect(await readFile(filePath, 'utf8')).toBe(`v1-${index}\n`);
      }

      // Parallel stale deletion removes every retired artifact across nested directories.
      const removalPlan = await createFixtureMaterializationPlan(
        namespace,
        paths.map((filePath) => ({ path: filePath, status: 'delete' })),
      );
      await materializeGeneratedArtifactPlan(namespace, removalPlan);
      for (const filePath of paths) {
        await expect(isFileExists(filePath)).resolves.toBe(false);
      }

      // A late parent-directory symlink injected after plan safety validation is still rejected
      // before any file in the multi-artifact write batch escapes the namespace.
      const escapePlan = await createFixtureMaterializationPlan(
        namespace,
        paths
          .slice(0, 4)
          .map((filePath, index) => createChange(filePath, `v2-${index}\n`)),
      );
      await expect(
        materializeGeneratedArtifactPlan(namespace, escapePlan, {
          afterPlanSafetyValidation: async () => {
            await rm(fixture.path('.limina', 'tsconfig', 'group-2'), {
              force: true,
              recursive: true,
            });
            await symlink(
              externalRoot,
              fixture.path('.limina', 'tsconfig', 'group-2'),
              'dir',
            );
          },
        }),
      ).rejects.toThrow(/crosses a symbolic link/u);
      await expect(
        isFileExists(path.join(externalRoot, 'pkg-2', 'tsconfig.dts.json')),
      ).resolves.toBe(false);
    } finally {
      await Promise.all([
        fixture.cleanup(),
        rm(externalRoot, { force: true, recursive: true }),
      ]);
    }
  });

  it('tracks create/unchanged/update statuses and preserves stale delete order across parallel checks', async () => {
    const fixture = await createFixture();
    const targetPath = fixture.path('.limina/configs/a.json');
    const stalePaths = [
      fixture.path('.limina/configs/stale-0.json'),
      fixture.path('.limina/configs/missing-1.json'),
      fixture.path('.limina/configs/stale-2.json'),
      fixture.path('.limina/configs/stale-3.json'),
    ];
    await mkdir(fixture.path('.limina/configs'), { recursive: true });
    await writeFile(stalePaths[0]!, 'old-0\n');
    await writeFile(stalePaths[2]!, 'old-2\n');
    await writeFile(stalePaths[3]!, 'old-3\n');

    try {
      const initialContext = {
        changed: false,
        changes: [] as ArtifactChange[],
        expectedFiles: new Set<string>(),
        files: new Map<string, string>(),
        rootDir: fixture.rootDir,
      };
      await writeGeneratedContent({
        content: '{"v":1}\n',
        context: initialContext,
        filePath: targetPath,
      });
      expect(initialContext.changes.map((change) => change.status)).toEqual([
        'create',
      ]);

      await writeFile(targetPath, '{"v":1}\n');
      const unchangedContext = {
        changed: false,
        changes: [] as ArtifactChange[],
        expectedFiles: new Set<string>(),
        files: new Map<string, string>(),
        rootDir: fixture.rootDir,
      };
      await writeGeneratedContent({
        content: '{"v":1}\n',
        context: unchangedContext,
        filePath: targetPath,
      });
      expect(unchangedContext.changes.map((change) => change.status)).toEqual([
        'unchanged',
      ]);
      expect(unchangedContext.changed).toBe(false);

      const updateContext = {
        changed: false,
        changes: [] as ArtifactChange[],
        expectedFiles: new Set<string>(),
        files: new Map<string, string>(),
        rootDir: fixture.rootDir,
      };
      await writeGeneratedContent({
        content: '{"v":2}\n',
        context: updateContext,
        filePath: targetPath,
      });
      expect(updateContext.changes.map((change) => change.status)).toEqual([
        'update',
      ]);

      await removeStaleGeneratedFiles({
        context: updateContext,
        previousOwnedPaths: stalePaths,
      });
      expect(
        updateContext.changes
          .filter((change) => change.status === 'delete')
          .map((change) => change.path),
      ).toEqual([stalePaths[0], stalePaths[2], stalePaths[3]]);
    } finally {
      await fixture.cleanup();
    }
  });
});
