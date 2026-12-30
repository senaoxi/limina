import type {
  ReleaseContentHashConfigArguments,
  ResolvedLiminaConfig,
} from '#config/runner';
import type { NamedWorkspacePackage } from '#core/workspace/actions';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PackageArtifactProvider } from '../core/facts/package-artifacts';
import { assertPackageReleaseConsistency } from '../package-check/release-consistency';
import { createReleaseConsistencyState } from '../package-check/release/consistency/dependencies';
import { PackageReleaseConsistencyError } from '../package-check/release/consistency/error';
import { loadReleaseRegistryConfig } from '../package-check/release/registry/config';
import { visitWorkspacePackageDependencies } from '../package-check/release/workspace/dependencies';
import { packOutputTarball } from '../package-check/tarball';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver } from './helpers/path';

const fixturePath = createFixturePathResolver(
  path.resolve('release-policy-fixture'),
);
const name = (value: string) => `@fixture/${value}`;

describe('release policy for every importer', () => {
  const graphs: Record<string, string[]>[] = [
    {
      root: ['left', 'right'],
      left: ['shared'],
      right: ['shared'],
      shared: [],
    },
    {
      root: ['right', 'left'],
      left: ['shared'],
      right: ['shared'],
      shared: [],
    },
    { root: ['left', 'shared'], left: ['shared'], shared: [] },
    { root: ['a'], a: ['b'], b: ['a'] },
  ];
  it.each(graphs)(
    'checks all edges in %j without recursively revisiting packages',
    async (graph) => {
      const packages = new Map<string, NamedWorkspacePackage>(
        Object.entries(graph).map(([key, targets]) => [
          name(key),
          {
            name: name(key),
            directory: fixturePath(key),
            manifest: {
              name: name(key),
              version: '1.0.0',
              dependencies: Object.fromEntries(
                targets.map((target) => [name(target), 'workspace:*']),
              ),
            },
          },
        ]),
      );
      const state = createReleaseConsistencyState(
        loadReleaseRegistryConfig(fixturePath(), {
          HOME: fixturePath(),
          NPM_CONFIG_PREFIX: fixturePath(),
        }),
      );
      state.visitedPackages.add(name('root'));
      for (const key of packages.keys()) {
        state.registryMetadataCache.set(
          JSON.stringify([
            state.registryConfiguration.authorityFor(key).baseUrl,
            key,
          ]),
          {
            kind: 'found',
            metadata: { 'dist-tags': {}, versions: {} },
          },
        );
      }
      const tags: ReleaseContentHashConfigArguments[] = [];
      const ignores: ReleaseContentHashConfigArguments[] = [];
      const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
        rootDir: fixturePath(),
        configPath: fixturePath('limina.config.mjs'),
        release: {
          contentHash: {
            baselineTag: (arguments_) => {
              tags.push(arguments_);
              return `${arguments_.importerName}-baseline`;
            },
            ignore: (arguments_) => {
              ignores.push(arguments_);
              return arguments_.importerName === name('left')
                ? ['index.js']
                : [];
            },
          },
        },
      });
      const root = packages.get(name('root'))!;
      await visitWorkspacePackageDependencies({
        config,
        importerName: root.name,
        isRoot: true,
        manifest: root.manifest,
        manifestPath: fixturePath('root/package.json'),
        state,
        workspacePackagesByName: packages,
      });
      const expected = Object.entries(graph)
        .flatMap(([importer, targets]) =>
          targets.map(
            (dependency) => `${name(importer)} -> ${name(dependency)}`,
          ),
        )
        .sort((left, right) => Number(left > right) - Number(left < right));
      const pairs = (values: ReleaseContentHashConfigArguments[]) =>
        values
          .map((value) => `${value.importerName} -> ${value.dependencyName}`)
          .sort((left, right) => Number(left > right) - Number(left < right));
      expect(pairs(tags)).toEqual(expected);
      expect(pairs(ignores)).toEqual(expected);
      expect(
        state.findings
          .flatMap((finding) =>
            finding.code === 'LIMINA_RELEASE_REGISTRY' &&
            finding.facts.kind === 'dist-tag-missing'
              ? [
                  `${finding.facts.importerName} -> ${finding.facts.dependencyName}`,
                ]
              : [],
          )
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual(expected);
      expect(state.visitedPackages.size).toBe(packages.size);
      expect(state.registryMetadataCache.size).toBe(packages.size);
    },
  );
});

const servers: Server[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }),
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function sha512Integrity(data: Buffer): string {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`;
}

async function createBuiltWorkspacePackage(options: {
  dependencies?: Record<string, string>;
  indexContent?: string;
  name: string;
  root: ReturnType<typeof createFixturePathResolver>;
}): Promise<{ outDir: string; workspacePackage: NamedWorkspacePackage }> {
  const shortName = options.name.split('/').at(-1)!;
  const packageDirectory = options.root('packages', shortName);
  const outDirectory = options.root('packages', shortName, 'dist');
  await mkdir(outDirectory, { recursive: true });
  const sourceDependencies = options.dependencies ?? {};
  const outputDependencies = Object.fromEntries(
    Object.keys(sourceDependencies).map((dependency) => [dependency, '^1.0.0']),
  );
  const manifest = {
    dependencies: sourceDependencies,
    name: options.name,
    version: '1.0.0',
  };
  await writeFile(
    path.join(packageDirectory, 'package.json'),
    JSON.stringify(manifest),
  );
  await writeFile(
    path.join(outDirectory, 'package.json'),
    JSON.stringify({
      dependencies: outputDependencies,
      exports: { '.': './index.js' },
      license: 'MIT',
      name: options.name,
      types: './index.d.ts',
      version: '1.0.0',
    }),
  );
  await writeFile(
    path.join(outDirectory, 'index.js'),
    options.indexContent ?? 'export const value = 1;\n',
  );
  await writeFile(
    path.join(outDirectory, 'index.d.ts'),
    'export declare const value: number;\n',
  );
  await writeFile(path.join(outDirectory, 'README.md'), `# ${options.name}\n`);
  await writeFile(path.join(outDirectory, 'LICENSE.md'), 'MIT\n');
  return {
    outDir: outDirectory,
    workspacePackage: {
      directory: packageDirectory,
      manifest,
      name: options.name,
    },
  };
}

describe('release dependency deduplication, concurrency, and failure isolation', () => {
  it('deduplicates diamond metadata and tarballs across concurrent entries while preserving per-edge ignore rules and DFS finding order', async () => {
    const rawRoot = await mkdtemp(path.join(tmpdir(), 'limina-diamond-'));
    temporaryDirectories.push(rawRoot);
    const root = createFixturePathResolver(rawRoot);
    await writeFile(root('package.json'), '{}');

    const shared = await createBuiltWorkspacePackage({
      indexContent: 'export const value = 1;\n',
      name: '@fixture/shared',
      root,
    });
    const sharedRemoteTarball = await packOutputTarball(shared.outDir);
    const sharedTarballBytes = Buffer.from(sharedRemoteTarball.tarball);
    await sharedRemoteTarball.cleanup();

    // Mutate local shared output so edges without ignore rules fail while
    // edges ignoring index.js pass independently.
    await writeFile(
      path.join(shared.outDir, 'index.js'),
      'export const value = 2;\n',
    );

    const left = await createBuiltWorkspacePackage({
      dependencies: { '@fixture/shared': 'workspace:*' },
      name: '@fixture/left',
      root,
    });
    const right = await createBuiltWorkspacePackage({
      dependencies: { '@fixture/shared': 'workspace:*' },
      name: '@fixture/right',
      root,
    });
    const app1 = await createBuiltWorkspacePackage({
      dependencies: {
        '@fixture/left': 'workspace:*',
        '@fixture/right': 'workspace:*',
      },
      name: '@fixture/app-1',
      root,
    });
    const app2 = await createBuiltWorkspacePackage({
      dependencies: {
        '@fixture/left': 'workspace:*',
        '@fixture/right': 'workspace:*',
      },
      name: '@fixture/app-2',
      root,
    });

    const packedByName = new Map<string, Buffer>([
      ['@fixture/shared', sharedTarballBytes],
    ]);
    for (const package_ of [left, right]) {
      const packed = await packOutputTarball(package_.outDir);
      packedByName.set(
        package_.workspacePackage.name,
        Buffer.from(packed.tarball),
      );
      await packed.cleanup();
    }

    const metadataHits = new Map<string, number>();
    const tarballHits = new Map<string, number>();
    const delaysByPackage = new Map<string, number>([
      ['@fixture/left', 60],
      ['@fixture/right', 5],
      ['@fixture/shared', 25],
    ]);
    let baseUrl = '';
    baseUrl = await listen(
      createServer((request, response) => {
        const requestUrl = request.url ?? '/';
        if (requestUrl.startsWith('/tarballs/')) {
          const packageName = decodeURIComponent(
            requestUrl.slice('/tarballs/'.length, -'.tgz'.length),
          );
          tarballHits.set(packageName, (tarballHits.get(packageName) ?? 0) + 1);
          setTimeout(
            () => {
              response.writeHead(200, {
                'content-type': 'application/octet-stream',
              });
              response.end(packedByName.get(packageName)!);
            },
            delaysByPackage.get(packageName) ?? 0,
          );
          return;
        }
        const packageName = decodeURIComponent(requestUrl.slice(1));
        metadataHits.set(packageName, (metadataHits.get(packageName) ?? 0) + 1);
        const tarball = packedByName.get(packageName)!;
        setTimeout(
          () => {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                'dist-tags': { latest: '1.0.0' },
                versions: {
                  '1.0.0': {
                    dist: {
                      integrity: sha512Integrity(tarball),
                      tarball: `${baseUrl}/tarballs/${encodeURIComponent(packageName)}.tgz`,
                    },
                  },
                },
              }),
            );
          },
          delaysByPackage.get(packageName) ?? 0,
        );
      }),
    );

    const registryConfig = loadReleaseRegistryConfig(rawRoot, {
      LIMINA_INTERNAL_TEST_REGISTRY_URL: baseUrl,
    });
    const packageArtifacts = new PackageArtifactProvider();
    const workspacePackages = [
      app1.workspacePackage,
      app2.workspacePackage,
      left.workspacePackage,
      right.workspacePackage,
      shared.workspacePackage,
    ];
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: root('limina.config.mjs'),
      package: {
        entries: workspacePackages.map((package_) => ({
          name: package_.name,
          outDir: `packages/${package_.name.split('/').at(-1)!}/dist`,
        })),
      },
      release: {
        contentHash: {
          ignore: ({ dependencyName, importerName }) =>
            dependencyName === '@fixture/shared' &&
            importerName === '@fixture/left'
              ? ['index.js']
              : [],
        },
      },
      rootDir: root(),
    });

    const app1Packed = await packOutputTarball(app1.outDir, packageArtifacts);
    const app2Packed = await packOutputTarball(app2.outDir, packageArtifacts);
    const runEntry = async (
      entry: typeof app1,
      packed: Awaited<ReturnType<typeof packOutputTarball>>,
    ) => {
      try {
        await assertPackageReleaseConsistency({
          config,
          label: entry.workspacePackage.name,
          outDir: entry.outDir,
          outputManifest: {
            dependencies: {
              '@fixture/left': '^1.0.0',
              '@fixture/right': '^1.0.0',
            },
            name: entry.workspacePackage.name,
            version: '1.0.0',
          },
          packageArtifacts,
          packedTarball: packed.tarball,
          packedTarballPath: packed.tarballPath,
          registryConfiguration: registryConfig,
          workspacePackages,
        });
        return [];
      } catch (error) {
        if (error instanceof PackageReleaseConsistencyError) {
          return error.findings;
        }
        throw error;
      }
    };

    const [app1Findings, app2Findings] = await Promise.all([
      runEntry(app1, app1Packed),
      runEntry(app2, app2Packed),
    ]);

    for (const findings of [app1Findings, app2Findings]) {
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        code: 'LIMINA_RELEASE_CONTENT_HASH',
        facts: {
          dependencyName: '@fixture/shared',
          importerName: '@fixture/right',
          kind: 'content-diff',
        },
      });
    }

    // Exactly 1 metadata + 1 tarball download per unique dependency across both entries.
    const sortEntries = (entries: Map<string, number>) =>
      Array.from(entries).sort(([leftName], [rightName]) =>
        leftName.localeCompare(rightName),
      );
    expect(sortEntries(metadataHits)).toEqual([
      ['@fixture/left', 1],
      ['@fixture/right', 1],
      ['@fixture/shared', 1],
    ]);
    expect(sortEntries(tarballHits)).toEqual([
      ['@fixture/left', 1],
      ['@fixture/right', 1],
      ['@fixture/shared', 1],
    ]);
  });

  it('respects concurrency.releaseEntries=1 while running independent dependencies concurrently by default', async () => {
    const rawRoot = await mkdtemp(path.join(tmpdir(), 'limina-conc-'));
    temporaryDirectories.push(rawRoot);
    const root = createFixturePathResolver(rawRoot);
    await writeFile(root('package.json'), '{}');

    const dependencies = await Promise.all(
      ['d1', 'd2', 'd3', 'd4'].map((short) =>
        createBuiltWorkspacePackage({ name: `@fixture/${short}`, root }),
      ),
    );
    const app = await createBuiltWorkspacePackage({
      dependencies: Object.fromEntries(
        dependencies.map((dependency) => [
          dependency.workspacePackage.name,
          'workspace:*',
        ]),
      ),
      name: '@fixture/app',
      root,
    });

    const tarballs = new Map<string, Buffer>();
    for (const dependency of dependencies) {
      const packed = await packOutputTarball(dependency.outDir);
      tarballs.set(
        dependency.workspacePackage.name,
        Buffer.from(packed.tarball),
      );
      await packed.cleanup();
    }

    let active = 0;
    let maxConcurrent = 0;
    let baseUrl = '';
    baseUrl = await listen(
      createServer((request, response) => {
        active += 1;
        if (active > maxConcurrent) maxConcurrent = active;
        const finish = (
          status: number,
          body: Buffer | string,
          type: string,
        ) => {
          setTimeout(() => {
            active -= 1;
            response.writeHead(status, { 'content-type': type });
            response.end(body);
          }, 40);
        };
        const requestUrl = request.url ?? '/';
        if (requestUrl.startsWith('/tarballs/')) {
          const packageName = decodeURIComponent(
            requestUrl.slice('/tarballs/'.length, -'.tgz'.length),
          );
          finish(200, tarballs.get(packageName)!, 'application/octet-stream');
          return;
        }
        const packageName = decodeURIComponent(requestUrl.slice(1));
        const tarball = tarballs.get(packageName)!;
        finish(
          200,
          JSON.stringify({
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                dist: {
                  integrity: sha512Integrity(tarball),
                  tarball: `${baseUrl}/tarballs/${encodeURIComponent(packageName)}.tgz`,
                },
              },
            },
          }),
          'application/json',
        );
      }),
    );

    const workspacePackages = [
      app.workspacePackage,
      ...dependencies.map((dependency) => dependency.workspacePackage),
    ];
    const workspacePackagesByName = new Map(
      workspacePackages.map((package_) => [package_.name, package_]),
    );

    const runWithConfig = async (
      releaseEntriesConcurrency: number | undefined,
    ) => {
      active = 0;
      maxConcurrent = 0;
      const registryConfig = loadReleaseRegistryConfig(rawRoot, {
        LIMINA_INTERNAL_TEST_REGISTRY_URL: baseUrl,
      });
      const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
        ...(releaseEntriesConcurrency !== undefined && {
          concurrency: { releaseEntries: releaseEntriesConcurrency },
        }),
        configPath: root('limina.config.mjs'),
        rootDir: root(),
      });
      const state = createReleaseConsistencyState(registryConfig);
      state.visitedPackages.add(app.workspacePackage.name);
      await visitWorkspacePackageDependencies({
        config,
        importerName: app.workspacePackage.name,
        isRoot: true,
        manifest: app.workspacePackage.manifest,
        manifestPath: root('packages/app/package.json'),
        state,
        workspacePackagesByName,
      });
      expect(state.findings).toEqual([]);
      return maxConcurrent;
    };

    expect(await runWithConfig(1)).toBe(1);
    expect(await runWithConfig(undefined)).toBeGreaterThan(1);
  });

  it('isolates mid-tarball TCP disconnects and HTTP 500/429 errors without poisoning the shared cache', async () => {
    const rawRoot = await mkdtemp(path.join(tmpdir(), 'limina-faults-'));
    temporaryDirectories.push(rawRoot);
    const root = createFixturePathResolver(rawRoot);
    await writeFile(root('package.json'), '{}');

    const healthy = await createBuiltWorkspacePackage({
      name: '@fixture/healthy',
      root,
    });
    const tcpDrop = await createBuiltWorkspacePackage({
      name: '@fixture/tcp-drop',
      root,
    });
    const http500 = await createBuiltWorkspacePackage({
      name: '@fixture/http-500',
      root,
    });
    const http429 = await createBuiltWorkspacePackage({
      name: '@fixture/http-429',
      root,
    });
    const app = await createBuiltWorkspacePackage({
      dependencies: {
        '@fixture/healthy': 'workspace:*',
        '@fixture/http-429': 'workspace:*',
        '@fixture/http-500': 'workspace:*',
        '@fixture/tcp-drop': 'workspace:*',
      },
      name: '@fixture/app',
      root,
    });

    const tarballs = new Map<string, Buffer>();
    for (const package_ of [healthy, tcpDrop, http500, http429]) {
      const packed = await packOutputTarball(package_.outDir);
      tarballs.set(package_.workspacePackage.name, Buffer.from(packed.tarball));
      await packed.cleanup();
    }

    let shouldFailHttp500 = true;
    let baseUrl = '';
    baseUrl = await listen(
      createServer((request, response) => {
        const requestUrl = request.url ?? '/';
        if (requestUrl.startsWith('/tarballs/')) {
          const packageName = decodeURIComponent(
            requestUrl.slice('/tarballs/'.length, -'.tgz'.length),
          );
          const tarball = tarballs.get(packageName)!;
          if (packageName === '@fixture/tcp-drop') {
            response.writeHead(200, {
              'content-length': String(tarball.byteLength + 1024),
              'content-type': 'application/octet-stream',
            });
            response.write(tarball.subarray(0, 16));
            setTimeout(() => {
              response.socket?.destroy();
            }, 10);
            return;
          }
          response.writeHead(200, {
            'content-type': 'application/octet-stream',
          });
          response.end(tarball);
          return;
        }
        const packageName = decodeURIComponent(requestUrl.slice(1));
        if (packageName === '@fixture/http-500' && shouldFailHttp500) {
          response.writeHead(500, 'Internal Server Error');
          response.end();
          return;
        }
        if (packageName === '@fixture/http-429') {
          response.writeHead(429, 'Too Many Requests');
          response.end();
          return;
        }
        const tarball = tarballs.get(packageName)!;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            'dist-tags': { latest: '1.0.0' },
            versions: {
              '1.0.0': {
                dist: {
                  integrity: sha512Integrity(tarball),
                  tarball: `${baseUrl}/tarballs/${encodeURIComponent(packageName)}.tgz`,
                },
              },
            },
          }),
        );
      }),
    );

    const registryConfig = loadReleaseRegistryConfig(rawRoot, {
      LIMINA_INTERNAL_TEST_REGISTRY_URL: baseUrl,
    });
    const packageArtifacts = new PackageArtifactProvider();
    const workspacePackages = [
      app.workspacePackage,
      healthy.workspacePackage,
      tcpDrop.workspacePackage,
      http500.workspacePackage,
      http429.workspacePackage,
    ];
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: root('limina.config.mjs'),
      rootDir: root(),
    });
    const appPacked = await packOutputTarball(app.outDir, packageArtifacts);

    let firstFindings: readonly {
      facts: Record<string, unknown>;
      packageName?: string;
      reason?: string;
    }[] = [];
    try {
      await assertPackageReleaseConsistency({
        config,
        label: app.workspacePackage.name,
        outDir: app.outDir,
        outputManifest: {
          dependencies: {
            '@fixture/healthy': '^1.0.0',
            '@fixture/http-429': '^1.0.0',
            '@fixture/http-500': '^1.0.0',
            '@fixture/tcp-drop': '^1.0.0',
          },
          name: app.workspacePackage.name,
          version: '1.0.0',
        },
        packageArtifacts,
        packedTarball: appPacked.tarball,
        packedTarballPath: appPacked.tarballPath,
        registryConfiguration: registryConfig,
        workspacePackages,
      });
    } catch (error) {
      if (!(error instanceof PackageReleaseConsistencyError)) throw error;
      firstFindings = error.findings.map((finding) => ({
        facts: finding.facts as unknown as Record<string, unknown>,
        packageName: finding.packageName,
        reason: finding.reason,
      }));
    }

    // Exact DFS ordering of the 3 failing deps; @fixture/healthy passed cleanly.
    expect(
      firstFindings.map(({ packageName, reason }) => [packageName, reason]),
    ).toEqual([
      ['@fixture/http-429', 'metadata-http-status'],
      ['@fixture/http-500', 'metadata-http-status'],
      ['@fixture/tcp-drop', 'tarball-body-read'],
    ]);
    expect(firstFindings[0]?.facts.statusCode).toBe(429);
    expect(firstFindings[1]?.facts.statusCode).toBe(500);

    // Recover @fixture/http-500 and verify a fresh entry sharing the same
    // registryConfig succeeds for @fixture/http-500 (not poisoned by prior 500).
    shouldFailHttp500 = false;
    const recoveryApp = await createBuiltWorkspacePackage({
      dependencies: {
        '@fixture/healthy': 'workspace:*',
        '@fixture/http-500': 'workspace:*',
      },
      name: '@fixture/recovery-app',
      root,
    });
    const recoveryPacked = await packOutputTarball(
      recoveryApp.outDir,
      packageArtifacts,
    );
    await expect(
      assertPackageReleaseConsistency({
        config,
        label: recoveryApp.workspacePackage.name,
        outDir: recoveryApp.outDir,
        outputManifest: {
          dependencies: {
            '@fixture/healthy': '^1.0.0',
            '@fixture/http-500': '^1.0.0',
          },
          name: recoveryApp.workspacePackage.name,
          version: '1.0.0',
        },
        packageArtifacts,
        packedTarball: recoveryPacked.tarball,
        packedTarballPath: recoveryPacked.tarballPath,
        registryConfiguration: registryConfig,
        workspacePackages: [...workspacePackages, recoveryApp.workspacePackage],
      }),
    ).resolves.toBeUndefined();
  });
});
