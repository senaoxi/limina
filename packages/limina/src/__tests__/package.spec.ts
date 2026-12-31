import type { ResolvedLiminaConfig } from '#config/runner';
import { normalizeAbsolutePath } from '#utils/path';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECK_ISSUE_SNAPSHOT_VERSION,
  type CheckIssueSnapshot,
  formatCheckIssueSnapshotInventory,
  type LiminaCheckIssue,
} from '../check-reporting/snapshot';
import type { LiminaCheckRunTaskStats } from '../execution/run-recorder';
import { LiminaFlowReporter } from '../flow';
import { ReleaseLogger } from '../logger';
import type { ReleaseFinding } from '../package-check/release-findings';
import { loadReleaseRegistryConfig } from '../package-check/release/registry/config';
import { writeFiles, writeText } from './helpers/fixture-files';
import { withFixtureGovernanceRoot } from './helpers/governance-root';

const ANSI_ESCAPE = String.fromCodePoint(0x1b);
const ANSI_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[[\d:;<=>?]*[\u0020-\u002F]*[\u0040-\u007E]`,
  'g',
);

function stripAnsi(value: string): string {
  return value.replaceAll(ANSI_PATTERN, '');
}

const packageCheckMocks = vi.hoisted(() => ({
  attwCheckOptions: [] as unknown[],
  attwProblems: [] as unknown[],
  attwRuns: 0,
  packedManifestOverrides: new Map<string, Record<string, unknown>>(),
  packedTarballFiles: new Map<
    string,
    {
      data: Buffer;
      name: string;
    }[]
  >(),
  packedTarballManifests: new Map<string, Record<string, unknown>>(),
  packCalls: [] as string[],
  packDestinations: [] as string[],
  packError: undefined as Error | undefined,
  packReturnsMissingTarball: false,
  publintCalls: [] as unknown[],
  publintMessages: [] as unknown[],
  publintRenderedMessages: new Map<string, string>(),
  registryPackages: new Map<string, Record<string, unknown>>(),
  registryResponses: new Map<
    string,
    {
      body?: unknown;
      bodyError?: Error;
      fetchError?: Error;
      jsonError?: Error;
      status: number;
      statusText: string;
    }
  >(),
  registryTarballs: new Map<string, Buffer>(),
  unpackCalls: [] as string[],
}));

vi.mock('@publint/pack', async () => {
  const fs = await import('node:fs/promises');
  const { default: pathModule } = await import('node:path');

  async function collectPackedFiles(
    outDirectory: string,
    directoryPath = outDirectory,
  ): Promise<
    {
      data: Buffer;
      name: string;
    }[]
  > {
    const entries = await fs.readdir(directoryPath, {
      withFileTypes: true,
    });
    const files: {
      data: Buffer;
      name: string;
    }[] = [];

    for (const entry of entries) {
      const absolutePath = pathModule.join(directoryPath, entry.name);

      if (entry.isDirectory()) {
        files.push(...(await collectPackedFiles(outDirectory, absolutePath)));
        continue;
      }

      const relativePath = pathModule
        .relative(outDirectory, absolutePath)
        .replaceAll(pathModule.sep, '/');

      files.push({
        data: await fs.readFile(absolutePath),
        name: `package/${relativePath}`,
      });
    }

    return files;
  }

  return {
    pack: vi.fn(
      async (
        outDirectory: string,
        options: {
          destination: string;
        },
      ) => {
        const normalizedOutDirectory = pathModule.normalize(outDirectory);

        packageCheckMocks.packCalls.push(normalizedOutDirectory);
        packageCheckMocks.packDestinations.push(options.destination);
        if (packageCheckMocks.packError !== undefined) {
          throw packageCheckMocks.packError;
        }
        const tarballPath = pathModule.join(options.destination, 'package.tgz');
        if (packageCheckMocks.packReturnsMissingTarball) return tarballPath;
        const packageJson = JSON.parse(
          await fs.readFile(
            pathModule.join(outDirectory, 'package.json'),
            'utf8',
          ),
        ) as Record<string, unknown>;
        const packedManifest =
          packageCheckMocks.packedManifestOverrides.get(
            normalizedOutDirectory,
          ) ?? packageJson;
        const tarballData = `mock tarball ${packageCheckMocks.packCalls.length}`;
        const packedFiles = await collectPackedFiles(outDirectory);
        const packageJsonIndex = packedFiles.findIndex(
          (file) => file.name === 'package/package.json',
        );
        const packageJsonFile = {
          data: Buffer.from(JSON.stringify(packedManifest)),
          name: 'package/package.json',
        };

        if (packageJsonIndex === -1) {
          packedFiles.push(packageJsonFile);
        } else {
          packedFiles[packageJsonIndex] = packageJsonFile;
        }

        packageCheckMocks.packedTarballManifests.set(
          tarballData,
          packedManifest,
        );
        packageCheckMocks.packedTarballFiles.set(tarballData, packedFiles);
        await fs.writeFile(tarballPath, tarballData);

        return tarballPath;
      },
    ),
    unpack: vi.fn(async (tarball: Uint8Array) => {
      const tarballData = Buffer.from(tarball).toString('utf8');

      packageCheckMocks.unpackCalls.push(tarballData);
      const manifest =
        packageCheckMocks.packedTarballManifests.get(tarballData) ?? {};
      const files = packageCheckMocks.packedTarballFiles.get(tarballData) ?? [
        {
          data: Buffer.from(JSON.stringify(manifest)),
          name: 'package/package.json',
        },
      ];

      return {
        files,
        rootDir: 'package',
      };
    }),
  };
});

vi.mock('publint', () => ({
  publint: vi.fn(async (options: unknown) => {
    packageCheckMocks.publintCalls.push(options);

    return {
      messages: packageCheckMocks.publintMessages,
      pkg: {},
    };
  }),
}));

vi.mock('publint/utils', () => ({
  formatMessage: vi.fn(
    (message: { code: string }) =>
      packageCheckMocks.publintRenderedMessages.get(message.code) ??
      'mock publint message',
  ),
}));

vi.mock('@arethetypeswrong/core', () => ({
  checkPackage: vi.fn(async (_package: unknown, options: unknown) => {
    packageCheckMocks.attwRuns += 1;
    packageCheckMocks.attwCheckOptions.push(options);

    return {
      problems: packageCheckMocks.attwProblems,
      types: true,
    };
  }),
  createPackageFromTarballData: vi.fn(() => ({
    package: 'mock',
  })),
}));

const { collectRawWorkspacePackages } = await import(
  '../core/workspace/actions'
);
const { auditPublishedPackageBoundaries, packOutputTarball } = await import(
  '../package-check/runner'
);
const { assertPackageReleaseConsistency, PackageReleaseConsistencyError } =
  await import('../package-check/release-consistency');
const { isRunPackageCheck: runPackageCheck } = await import(
  '../commands/package'
);
const { runReleaseCheck } = await import('../commands/release');
const { LiminaPreflightManager } = await import('../preflight');

async function createOutputPackage(
  files: Record<string, string>,
  manifest: Record<string, unknown> = {},
  options: {
    includePublicMetadata?: boolean;
  } = {},
): Promise<{
  cleanup: () => Promise<void>;
  outDir: string;
  rootDir: string;
}> {
  const rootDirectory = await createWorkspaceRoot();
  const outDirectory = path.join(rootDirectory, 'output', 'package');
  const outputFiles = {
    ...((options.includePublicMetadata ?? true) && {
      'LICENSE.md': 'MIT\n',
      'README.md': '# Example package\n',
    }),
    ...files,
  };

  await writeText(
    path.join(outDirectory, 'package.json'),
    JSON.stringify({
      dependencies: {
        '@example/dep': '1.0.0',
      },
      exports: {
        '.': './index.js',
      },
      license: 'MIT',
      name: '@example/pkg',
      types: './index.d.ts',
      version: '1.0.0',
      ...manifest,
    }),
  );

  await writeFiles(outDirectory, outputFiles);

  return {
    cleanup: () => rm(rootDirectory, { force: true, recursive: true }),
    outDir: outDirectory,
    rootDir: rootDirectory,
  };
}

async function createWorkspacePackage(
  rootDirectory: string,
  packageName: string,
  manifest: Record<string, unknown>,
  outputManifest: Record<string, unknown> = manifest,
): Promise<string> {
  const packageDirectoryName = packageName.split('/').at(-1) ?? packageName;
  const packageDirectory = path.join(
    rootDirectory,
    'packages',
    packageDirectoryName,
  );
  const outDirectory = path.join(packageDirectory, 'dist');

  await writeText(
    path.join(packageDirectory, 'package.json'),
    JSON.stringify({
      name: packageName,
      version: '1.0.0',
      ...manifest,
    }),
  );
  await writeText(path.join(packageDirectory, 'src/index.ts'), 'export {};\n');
  await writeText(
    path.join(outDirectory, 'package.json'),
    JSON.stringify({
      dependencies: {},
      exports: {
        '.': './index.js',
      },
      license: 'MIT',
      name: packageName,
      types: './index.d.ts',
      version: '1.0.0',
      ...outputManifest,
    }),
  );
  await writeText(
    path.join(outDirectory, 'index.js'),
    'export const value = 1;\n',
  );
  await writeText(path.join(outDirectory, 'README.md'), '# Example package\n');
  await writeText(path.join(outDirectory, 'LICENSE.md'), 'MIT\n');

  return outDirectory;
}

async function createWorkspaceRoot(): Promise<string> {
  const rootDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-package-root-'),
  );
  await writeText(path.join(rootDirectory, 'package.json'), '{}');

  await writeText(
    path.join(rootDirectory, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\n',
  );

  return rootDirectory;
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

function waitForAbort(signal: AbortSignal | null | undefined): Promise<never> {
  if (!signal) {
    return Promise.reject(new Error('expected registry request signal'));
  }

  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

function createPublishedTarballUrl(
  packageName: string,
  version: string,
): string {
  const tarballName = packageName.replace(/^@/u, '').replaceAll('/', '-');

  return `https://registry.npmjs.org/${encodeURIComponent(packageName)}/-/${tarballName}-${version}.tgz`;
}

function createIntegrity(
  data: string | Buffer,
  algorithm: 'sha256' | 'sha512' = 'sha512',
): string {
  return `${algorithm}-${createHash(algorithm).update(data).digest('base64')}`;
}

function createShasum(data: string | Buffer): string {
  return createHash('sha1').update(data).digest('hex');
}

function createPublishedPackageFiles(
  packageName: string,
  version: string,
  options: {
    files?: Record<string, string>;
    manifest?: Record<string, unknown>;
  } = {},
): {
  data: Buffer;
  name: string;
}[] {
  const manifest = {
    dependencies: {},
    exports: {
      '.': './index.js',
    },
    license: 'MIT',
    name: packageName,
    types: './index.d.ts',
    version,
    ...options.manifest,
  };
  const files = {
    'LICENSE.md': 'MIT\n',
    'README.md': '# Example package\n',
    'index.js': 'export const value = 1;\n',
    'package.json': JSON.stringify(manifest),
    ...options.files,
  };

  return Object.entries(files).map(([relativePath, source]) => ({
    data: Buffer.from(source),
    name: `package/${relativePath}`,
  }));
}

function registerPublishedPackage(
  packageName: string,
  version: string,
  options:
    | string
    | {
        distTags?: Record<string, string>;
        files?: Record<string, string>;
        includeIntegrity?: boolean;
        includeTarballUrl?: boolean;
        integrity?: string;
        manifest?: Record<string, unknown>;
        registerTarball?: boolean;
        shasum?: string;
        versions?: Record<string, unknown>;
      } = {},
): void {
  const normalizedOptions = typeof options === 'string' ? {} : options;
  const tarballUrl = createPublishedTarballUrl(packageName, version);
  const tarballData = `published tarball ${packageName}@${version}`;
  const distribution = {
    ...(normalizedOptions.includeTarballUrl !== false && {
      tarball: tarballUrl,
    }),
    ...(normalizedOptions.includeIntegrity !== false && {
      integrity: normalizedOptions.integrity ?? createIntegrity(tarballData),
    }),
    ...(normalizedOptions.shasum !== undefined && {
      shasum: normalizedOptions.shasum,
    }),
  };
  const versions =
    normalizedOptions.versions ??
    ({
      [version]: {
        dist: distribution,
      },
    } satisfies Record<string, unknown>);

  packageCheckMocks.registryPackages.set(packageName, {
    'dist-tags': normalizedOptions.distTags ?? {
      latest: version,
    },
    versions,
  });

  if (normalizedOptions.registerTarball === false) {
    return;
  }

  packageCheckMocks.registryTarballs.set(tarballUrl, Buffer.from(tarballData));
  packageCheckMocks.packedTarballFiles.set(
    tarballData,
    createPublishedPackageFiles(packageName, version, {
      files: normalizedOptions.files,
      manifest: normalizedOptions.manifest,
    }),
  );
  packageCheckMocks.packedTarballManifests.set(tarballData, {
    name: packageName,
    version,
    ...normalizedOptions.manifest,
  });
}

function registerPackageMetadata(
  packageName: string,
  metadata: Record<string, unknown>,
): void {
  packageCheckMocks.registryPackages.set(packageName, metadata);
}

async function createWorkspaceDependencyReleaseFixture(options?: {
  aManifest?: Record<string, unknown>;
  aOutputManifest?: Record<string, unknown>;
  bManifest?: Record<string, unknown>;
  bOutputManifest?: Record<string, unknown>;
}): Promise<{
  dependencyOutDir: string;
  outDir: string;
  rootDir: string;
}> {
  const rootDirectory = await createWorkspaceRoot();
  const outDirectory = await createWorkspacePackage(
    rootDirectory,
    '@example/a',
    options?.aManifest ?? { dependencies: { '@example/b': 'workspace:*' } },
    options?.aOutputManifest ?? { dependencies: { '@example/b': '^1.0.0' } },
  );
  const dependencyOutDirectory = await createWorkspacePackage(
    rootDirectory,
    '@example/b',
    options?.bManifest ?? { version: '1.0.0' },
    options?.bOutputManifest ?? options?.bManifest ?? { version: '1.0.0' },
  );

  return {
    dependencyOutDir: dependencyOutDirectory,
    outDir: outDirectory,
    rootDir: rootDirectory,
  };
}

async function withWorkspaceRoot<T>(
  run: (rootDirectory: string) => Promise<T>,
): Promise<T> {
  const rootDirectory = await createWorkspaceRoot();
  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

async function withOutputPackage<T>(
  files: Record<string, string>,
  run: (package_: { outDir: string; rootDir: string }) => Promise<T>,
  manifest: Record<string, unknown> = {},
  options: { includePublicMetadata?: boolean } = {},
): Promise<T> {
  const package_ = await createOutputPackage(files, manifest, options);
  try {
    return await run(package_);
  } finally {
    await package_.cleanup();
  }
}

async function withDependencyReleaseFixture<T>(
  run: (fixture: {
    dependencyOutDir: string;
    outDir: string;
    rootDir: string;
  }) => Promise<T>,
  options?: Parameters<typeof createWorkspaceDependencyReleaseFixture>[0],
): Promise<T> {
  const fixture = await createWorkspaceDependencyReleaseFixture(options);
  try {
    return await run(fixture);
  } finally {
    await rm(fixture.rootDir, { force: true, recursive: true });
  }
}

function runSingleReleaseCheck(
  rootDirectory: string,
  outDirectory: string,
  options: {
    checks?: ('attw' | 'boundary' | 'publint')[];
    cwd?: string;
    deferSnapshot?: boolean;
    issues?: LiminaCheckIssue[];
    packageNames?: string[];
    release?: ResolvedLiminaConfig['release'];
    report?: { defer?: boolean };
  } = {},
) {
  const entry = {
    ...(options.checks !== undefined && { checks: options.checks }),
    name: '@example/a',
    outDir: outDirectory,
  };
  return runReleaseCheck({
    config: createConfig(rootDirectory, [entry], { release: options.release }),
    ...(options.cwd === undefined
      ? { packageNames: options.packageNames ?? ['@example/a'] }
      : { cwd: options.cwd }),
    ...(options.deferSnapshot !== undefined && {
      deferSnapshot: options.deferSnapshot,
    }),
    ...(options.issues !== undefined && { issues: options.issues }),
    ...(options.report !== undefined && { report: options.report }),
  });
}

async function withReleaseErrorSpy<T>(
  run: (errorSpy: ReturnType<typeof vi.spyOn>) => Promise<T>,
): Promise<T> {
  const errorSpy = vi
    .spyOn(ReleaseLogger, 'error')
    .mockImplementation(() => {});
  try {
    return await run(errorSpy);
  } finally {
    errorSpy.mockRestore();
  }
}

function createConfig(
  rootDirectory: string,
  entries: NonNullable<NonNullable<ResolvedLiminaConfig['package']>['entries']>,
  options: {
    release?: ResolvedLiminaConfig['release'];
  } = {},
): ResolvedLiminaConfig {
  return withFixtureGovernanceRoot({
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
    package: {
      entries: entries.map((entry) => ({
        ...entry,
        outDir: path.isAbsolute(entry.outDir)
          ? path.relative(rootDirectory, entry.outDir)
          : entry.outDir,
      })),
    },
    release: options.release,
  });
}

async function collectReleaseConsistencyFindings(
  rootDirectory: string,
  outDirectory: string,
  config = createConfig(rootDirectory, [
    { name: '@example/a', outDir: outDirectory },
  ]),
): Promise<readonly ReleaseFinding[]> {
  const packedTarball = await packOutputTarball(outDirectory);
  const outputManifest = JSON.parse(
    await readFile(path.join(outDirectory, 'package.json'), 'utf8'),
  ) as Parameters<typeof assertPackageReleaseConsistency>[0]['outputManifest'];

  try {
    await assertPackageReleaseConsistency({
      registryConfiguration: loadReleaseRegistryConfig(config.rootDir),
      config,
      label: '@example/a',
      outDir: outDirectory,
      outputManifest,
      packedTarball: packedTarball.tarball,
      packedTarballPath: packedTarball.tarballPath,
      workspacePackages: await collectRawWorkspacePackages(config),
    });
  } catch (error) {
    if (error instanceof PackageReleaseConsistencyError) {
      return error.findings;
    }

    throw error;
  } finally {
    await packedTarball.cleanup();
  }

  return [];
}

function createFlow(): {
  chunks: string[];
  flow: LiminaFlowReporter;
} {
  const chunks: string[] = [];

  return {
    chunks,
    flow: new LiminaFlowReporter({
      env: {
        CI: 'true',
      },
      forceTty: false,
      output: {
        write: (message) => {
          chunks.push(message);
        },
      },
      stdout: {
        isTTY: false,
      },
    }),
  };
}

function createGraphRejectingPreflight(
  config: ResolvedLiminaConfig,
  getGraph: () => Promise<never>,
): InstanceType<typeof LiminaPreflightManager> {
  return new LiminaPreflightManager({
    config,
    generatedGraphProvider: getGraph,
  });
}

beforeEach(() => {
  packageCheckMocks.attwCheckOptions = [];
  packageCheckMocks.attwProblems = [];
  packageCheckMocks.attwRuns = 0;
  packageCheckMocks.packedManifestOverrides.clear();
  packageCheckMocks.packedTarballFiles.clear();
  packageCheckMocks.packedTarballManifests.clear();
  packageCheckMocks.packCalls = [];
  packageCheckMocks.packDestinations = [];
  packageCheckMocks.packError = undefined;
  packageCheckMocks.packReturnsMissingTarball = false;
  packageCheckMocks.publintCalls = [];
  packageCheckMocks.publintMessages = [];
  packageCheckMocks.publintRenderedMessages.clear();
  packageCheckMocks.registryPackages.clear();
  packageCheckMocks.registryResponses.clear();
  packageCheckMocks.registryTarballs.clear();
  packageCheckMocks.unpackCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const urlString = String(url);
      const tarball = packageCheckMocks.registryTarballs.get(urlString);

      if (tarball)
        return new Response(toArrayBuffer(tarball), {
          status: 200,
          statusText: 'OK',
        });
      if (urlString.endsWith('.tgz'))
        return new Response(null, { status: 404, statusText: 'Not Found' });

      const packageName = decodeURIComponent(
        new URL(urlString).pathname.slice(1),
      );
      const configuredResponse =
        packageCheckMocks.registryResponses.get(packageName);

      if (configuredResponse) {
        if (configuredResponse.fetchError) {
          throw configuredResponse.fetchError;
        }

        const body = configuredResponse.bodyError
          ? new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(configuredResponse.bodyError);
              },
            })
          : configuredResponse.jsonError
            ? '{invalid json'
            : JSON.stringify(configuredResponse.body);
        return new Response(body, {
          status: configuredResponse.status,
          statusText: configuredResponse.statusText,
        });
      }

      const metadata = packageCheckMocks.registryPackages.get(packageName);

      return metadata
        ? Response.json(metadata, { statusText: 'OK' })
        : new Response(null, { status: 404, statusText: 'Not Found' });
    }),
  );
});

describe('packOutputTarball', () => {
  it('removes the destination and preserves the original pack error', async () => {
    await withOutputPackage(
      {
        'index.d.ts': 'export declare const value: number;\n',
        'index.js': 'export const value = 1;\n',
      },
      async (fixture) => {
        const packError = new Error('pack failed');
        packageCheckMocks.packError = packError;
        await expect(packOutputTarball(fixture.outDir)).rejects.toBe(packError);
        const destination = packageCheckMocks.packDestinations[0];
        expect(destination).toBeDefined();
        await expect(access(destination!)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );
  });

  it('removes the destination and preserves the tarball read error', async () => {
    await withOutputPackage(
      {
        'index.d.ts': 'export declare const value: number;\n',
        'index.js': 'export const value = 1;\n',
      },
      async (fixture) => {
        packageCheckMocks.packReturnsMissingTarball = true;
        await expect(packOutputTarball(fixture.outDir)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        const destination = packageCheckMocks.packDestinations[0];
        expect(destination).toBeDefined();
        await expect(access(destination!)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );
  });
});

describe('typed Release finding producers', () => {
  it.each([
    {
      configField: 'release.contentHash.baselineTag',
      contentHash: { baselineTag: () => '' },
    },
    {
      configField: 'release.contentHash.ignore',
      contentHash: { ignore: () => [''] },
    },
  ] as const)(
    'emits $configField failures directly instead of classifying registry text',
    async ({ configField, contentHash }) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        const config = createConfig(rootDir, [{ name: '@example/a', outDir }], {
          release: { contentHash },
        });
        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
          config,
        );

        expect(findings).toHaveLength(1);
        const finding = findings[0]!;
        expect(finding).toMatchObject({
          code: 'LIMINA_RELEASE_CONTENT_HASH',
          filePath: config.configPath,
          packageManifestPath: normalizeAbsolutePath(
            path.join(rootDir, 'packages/b/package.json'),
          ),
          packageName: '@example/b',
          reason: 'config-invalid',
          task: 'release:check',
        });
        expect(finding.code).not.toBe('LIMINA_RELEASE_REGISTRY');
        expect(finding.facts).toMatchObject({
          configField,
          dependencyName: '@example/b',
          importerName: '@example/a',
          kind: 'config-invalid',
        });
      });
    },
  );

  it('emits changed, local-only, and remote-only content hash facts with hashes', async () => {
    await withDependencyReleaseFixture(
      async ({ dependencyOutDir, outDir, rootDir }) => {
        await writeText(
          path.join(dependencyOutDir, 'index.js'),
          'export const value = 2;\n',
        );
        await writeText(
          path.join(dependencyOutDir, 'local-only.js'),
          'export const local = true;\n',
        );
        registerPublishedPackage('@example/b', '1.0.0', {
          files: { 'remote-only.js': 'export const remote = true;\n' },
        });

        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const finding = findings.find(
          (item) => item.code === 'LIMINA_RELEASE_CONTENT_HASH',
        );

        expect(finding).toBeDefined();
        expect(finding?.reason).toBe('content-diff');
        if (
          finding?.code !== 'LIMINA_RELEASE_CONTENT_HASH' ||
          finding.facts.kind !== 'content-diff'
        ) {
          throw new Error('expected a typed content-diff finding');
        }

        expect(finding.facts.diffs.map((diff) => diff.kind)).toEqual([
          'local-only',
          'remote-only',
          'changed',
        ]);
        const expectedDiffs = [
          expect.objectContaining({
            kind: 'changed',
            localHash: expect.stringMatching(/^[\da-f]{64}$/u),
            relativePath: 'index.js',
            remoteHash: expect.stringMatching(/^[\da-f]{64}$/u),
          }),
          expect.objectContaining({
            kind: 'local-only',
            localHash: expect.stringMatching(/^[\da-f]{64}$/u),
            relativePath: 'local-only.js',
          }),
          expect.objectContaining({
            kind: 'remote-only',
            relativePath: 'remote-only.js',
            remoteHash: expect.stringMatching(/^[\da-f]{64}$/u),
          }),
        ];
        expect(finding.facts.diffs).toEqual(
          expect.arrayContaining(expectedDiffs),
        );
      },
    );
  });

  it.each([
    {
      expectedReason: 'metadata-request',
      response: {
        fetchError: new Error('network unavailable'),
        status: 0,
        statusText: '',
      },
    },
    {
      expectedReason: 'metadata-invalid-json',
      response: {
        jsonError: new SyntaxError('invalid JSON'),
        status: 200,
        statusText: 'OK',
      },
    },
    {
      expectedReason: 'metadata-body-read',
      response: {
        bodyError: new Error('body interrupted'),
        status: 200,
        statusText: 'OK',
      },
    },
    {
      expectedReason: 'metadata-invalid-object',
      response: { body: [], status: 200, statusText: 'OK' },
    },
    {
      expectedReason: 'metadata-http-status',
      response: { status: 503, statusText: 'Service Unavailable' },
    },
  ])(
    'maps registry metadata failures to $expectedReason findings',
    async ({ expectedReason, response }) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        packageCheckMocks.registryResponses.set('@example/b', response);
        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const finding = findings.find(
          (item) => item.code === 'LIMINA_RELEASE_REGISTRY',
        );

        expect(finding).toMatchObject({
          code: 'LIMINA_RELEASE_REGISTRY',
          packageName: '@example/b',
          reason: expectedReason,
          task: 'release:check',
        });
        expect(finding?.facts).toMatchObject({
          dependencyName: '@example/b',
          importerName: '@example/a',
          kind: expectedReason,
          registryUrl: 'https://registry.npmjs.org/%40example%2Fb',
        });
      });
    },
  );

  it('maps an aborted metadata request to a typed timeout finding', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      const controller = new AbortController();
      controller.abort(new Error('metadata timeout'));
      const timeoutSpy = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(controller.signal);
      packageCheckMocks.registryResponses.set('@example/b', {
        fetchError: new Error('metadata timeout'),
        status: 0,
        statusText: '',
      });

      try {
        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const finding = findings.find(
          (item) => item.code === 'LIMINA_RELEASE_REGISTRY',
        );
        expect(finding).toMatchObject({
          code: 'LIMINA_RELEASE_REGISTRY',
          reason: 'metadata-timeout',
        });
        expect(finding?.facts).toMatchObject({
          kind: 'metadata-timeout',
          timeoutMs: 30_000,
        });
      } finally {
        timeoutSpy.mockRestore();
      }
    });
  });

  it.each([
    { expectedReason: 'package-not-found', register: () => {} },
    {
      expectedReason: 'dist-tag-missing',
      register: () => registerPackageMetadata('@example/b', { versions: {} }),
    },
    {
      expectedReason: 'version-missing',
      register: () =>
        registerPackageMetadata('@example/b', {
          'dist-tags': { latest: '1.0.0' },
          versions: {},
        }),
    },
    {
      expectedReason: 'tarball-url-missing',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          includeTarballUrl: false,
        }),
    },
    {
      expectedReason: 'integrity-missing',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          includeIntegrity: false,
        }),
    },
    {
      expectedReason: 'integrity-invalid',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          integrity: 'not-valid-sri',
        }),
    },
    {
      expectedReason: 'integrity-mismatch',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          integrity: createIntegrity('different tarball'),
        }),
    },
  ])(
    'maps registry artifact metadata to $expectedReason findings',
    async ({ expectedReason, register }) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        register();
        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const finding = findings.find(
          (item) => item.code === 'LIMINA_RELEASE_REGISTRY',
        );

        expect(finding).toMatchObject({
          code: 'LIMINA_RELEASE_REGISTRY',
          reason: expectedReason,
          task: 'release:check',
        });
        expect(finding?.facts).toMatchObject({
          dependencyName: '@example/b',
          kind: expectedReason,
        });

        if (expectedReason === 'integrity-invalid') {
          expect(finding?.facts).toMatchObject({
            integrityField: 'integrity',
            registryIntegrity: 'not-valid-sri',
          });
        } else if (expectedReason === 'integrity-mismatch') {
          expect(finding?.facts).toMatchObject({
            actualIntegrity: expect.stringMatching(/^sha512-/u),
            actualShasum: createShasum('published tarball @example/b@1.0.0'),
            expectedIntegrity: createIntegrity('different tarball'),
            integritySource: 'integrity',
            registryIntegrity: createIntegrity('different tarball'),
          });
        }
      });
    },
  );

  it('retains expected and actual shasum facts when registry shasum verification fails', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      const expectedShasum = createShasum('different tarball');
      const actualShasum = createShasum('published tarball @example/b@1.0.0');
      registerPublishedPackage('@example/b', '1.0.0', {
        includeIntegrity: false,
        shasum: expectedShasum,
      });

      const findings = await collectReleaseConsistencyFindings(rootDir, outDir);
      expect(
        findings.find((item) => item.code === 'LIMINA_RELEASE_REGISTRY'),
      ).toMatchObject({
        code: 'LIMINA_RELEASE_REGISTRY',
        facts: {
          actualShasum,
          expectedShasum,
          integritySource: 'shasum',
          kind: 'integrity-mismatch',
          registryShasum: expectedShasum,
        },
        reason: 'integrity-mismatch',
      });
    });
  });

  it.each([
    'tarball-http-status',
    'tarball-request',
    'tarball-body-read',
    'tarball-timeout',
  ] as const)(
    'maps registry tarball failures to %s findings',
    async (expectedReason) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        const defaultFetch = vi.mocked(fetch).getMockImplementation()!;
        let timeoutSpy: ReturnType<typeof vi.spyOn> | undefined;

        registerPublishedPackage('@example/b', '1.0.0', {
          registerTarball: false,
        });
        if (expectedReason === 'tarball-timeout') {
          const controller = new AbortController();
          controller.abort(new Error('tarball timeout'));
          timeoutSpy = vi
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(controller.signal);
        }

        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (!String(input).endsWith('.tgz')) return defaultFetch(input, init);
          if (expectedReason === 'tarball-http-status') {
            return new Response(null, {
              status: 502,
              statusText: 'Bad Gateway',
            });
          }
          if (expectedReason === 'tarball-body-read') {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(new Error('tarball body interrupted'));
                },
              }),
              { statusText: 'OK' },
            );
          }
          throw new Error(
            expectedReason === 'tarball-timeout'
              ? 'tarball timeout'
              : 'tarball request failed',
          );
        });

        try {
          const findings = await collectReleaseConsistencyFindings(
            rootDir,
            outDir,
          );
          const finding = findings.find(
            (item) => item.code === 'LIMINA_RELEASE_REGISTRY',
          );
          expect(finding).toMatchObject({
            code: 'LIMINA_RELEASE_REGISTRY',
            packageName: '@example/b',
            reason: expectedReason,
            task: 'release:check',
          });
          expect(finding?.facts).toMatchObject({
            dependencyName: '@example/b',
            kind: expectedReason,
            requestedVersion: '1.0.0',
            tarballUrl:
              'https://registry.npmjs.org/%40example%2Fb/-/example-b-1.0.0.tgz',
          });
        } finally {
          timeoutSpy?.mockRestore();
        }
      });
    },
  );

  it('emits typed packed-manifest facts for private dependencies and range mismatches', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        const privateFindings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const privateManifestPath = normalizeAbsolutePath(
          path.join(rootDir, 'packages/b/package.json'),
        );
        const expectedPrivateFinding = expect.objectContaining({
          code: 'LIMINA_RELEASE_PACKED_MANIFEST',
          facts: expect.objectContaining({
            dependencyName: '@example/b',
            kind: 'source-private-dependency',
            targetManifestPath: privateManifestPath,
          }),
        });
        expect(privateFindings).toEqual(
          expect.arrayContaining([expectedPrivateFinding]),
        );
      },
      { bManifest: { private: true } },
    );

    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        const rangeFindings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const expectedRangeFinding = expect.objectContaining({
          code: 'LIMINA_RELEASE_PACKED_MANIFEST',
          facts: expect.objectContaining({
            actualRange: '^2.0.0',
            dependencyName: '@example/b',
            expectedVersion: '1.0.0',
            kind: 'packed-dependency-range-mismatch',
          }),
        });
        expect(rangeFindings).toEqual(
          expect.arrayContaining([expectedRangeFinding]),
        );
      },
      { aOutputManifest: { dependencies: { '@example/b': '^2.0.0' } } },
    );
  });

  it('emits packed-dependency-missing facts from the packed manifest producer', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        const findings = await collectReleaseConsistencyFindings(
          rootDir,
          outDir,
        );
        const expectedMissingFinding = expect.objectContaining({
          code: 'LIMINA_RELEASE_PACKED_MANIFEST',
          facts: expect.objectContaining({
            dependencyName: '@example/b',
            kind: 'packed-dependency-missing',
            packedManifestPath: 'package.tgz#package.json',
            sectionName: 'dependencies',
          }),
        });
        expect(findings).toEqual(
          expect.arrayContaining([expectedMissingFinding]),
        );
      },
      { aOutputManifest: { dependencies: {} } },
    );
  });

  it('adapts command-owned output-manifest and private-output findings without parsing text', async () => {
    for (const { expectedCode, outputManifest } of [
      {
        expectedCode: 'LIMINA_RELEASE_PACKED_MANIFEST',
        outputManifest: { devDependencies: { '@example/dev': 'file:../dev' } },
      },
      {
        expectedCode: 'LIMINA_RELEASE_TARBALL_HYGIENE',
        outputManifest: { private: true },
      },
    ] as const) {
      await withWorkspaceRoot(async (rootDirectory) => {
        const outDirectory = await createWorkspacePackage(
          rootDirectory,
          '@example/a',
          {},
          outputManifest,
        );
        const issues: LiminaCheckIssue[] = [];
        await expect(
          runSingleReleaseCheck(rootDirectory, outDirectory, {
            deferSnapshot: true,
            issues,
            report: { defer: true },
          }),
        ).resolves.toBe(false);
        expect(issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: expectedCode,
              filePath: 'packages/a/dist/package.json',
              packageManifestPath: 'packages/a/dist/package.json',
              packageName: '@example/a',
              task: 'release:check',
            }),
          ]),
        );
        expect(issues.every((issue) => issue.code === expectedCode)).toBe(true);
      });
    }
  });

  it('emits packed-manifest and tarball-hygiene facts from their detectors', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      packageCheckMocks.packedManifestOverrides.set(outDirectory, {
        devDependencies: { '@example/dev': 'file:../dev' },
        name: '@example/a',
        version: '1.0.0',
      });
      await rm(path.join(outDirectory, 'README.md'), { force: true });
      await writeText(path.join(outDirectory, 'index.js.map'), '{}\n');
      await writeText(
        path.join(outDirectory, 'mapped.js'),
        'export const mapped = true;\n//# sourceMappingURL=mapped.js.map\n',
      );

      const findings = await collectReleaseConsistencyFindings(
        rootDirectory,
        outDirectory,
        createConfig(
          rootDirectory,
          [{ name: '@example/a', outDir: outDirectory }],
          { release: { npmPackageJsonLint: true } },
        ),
      );

      const expectedFindings = [
        expect.objectContaining({
          code: 'LIMINA_RELEASE_PACKED_MANIFEST',
          facts: expect.objectContaining({
            dependencyName: '@example/dev',
            kind: 'packed-local-specifier',
            sectionName: 'devDependencies',
            specifier: 'file:../dev',
          }),
        }),
        expect.objectContaining({
          code: 'LIMINA_RELEASE_PACKED_MANIFEST',
          external: expect.objectContaining({
            code: expect.any(String),
            tool: 'npm-package-json-lint',
          }),
          facts: expect.objectContaining({
            kind: 'manifest-lint-failed',
            lintRule: expect.any(String),
          }),
        }),
        expect.objectContaining({
          code: 'LIMINA_RELEASE_TARBALL_HYGIENE',
          facts: expect.objectContaining({
            kind: 'required-files-missing',
            missingFiles: ['README.md'],
          }),
        }),
        expect.objectContaining({
          code: 'LIMINA_RELEASE_TARBALL_HYGIENE',
          facts: expect.objectContaining({
            archiveEntryPath: 'index.js.map',
            kind: 'source-map-file',
          }),
        }),
        expect.objectContaining({
          code: 'LIMINA_RELEASE_TARBALL_HYGIENE',
          facts: expect.objectContaining({
            archiveEntryPath: 'mapped.js',
            kind: 'source-mapping-url',
          }),
        }),
      ];
      expect(findings).toEqual(expect.arrayContaining(expectedFindings));
    });
  });
});

describe('auditPublishedPackageBoundaries', () => {
  it('resolves published relative requests from the importing artifact for ESM and CommonJS', async () => {
    await withOutputPackage(
      {
        'chunks/entry.mjs': [
          "import '../internal.js';",
          "export * from '../../outside.js';",
          "await import('./%2e%2e/%2e%2e/private.js?raw');",
        ].join('\n'),
        'chunks/redirect/package.json': '{"main":"../../../escaped.cjs"}',
        '../escaped.cjs': 'module.exports = 1;',
        'chunks/entry.cjs': [
          "require('../internal.js');",
          "require('../../secret.cjs');",
          "require('./redirect');",
          "(function(require) { require('../../shadowed.cjs'); })(() => {});",
        ].join('\n'),
      },
      async (package_) => {
        const issues = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(issues.map(({ specifier }) => specifier)).toEqual(
          expect.arrayContaining([
            '../../outside.js',
            '../../secret.cjs',
            './redirect',
            './%2e%2e/%2e%2e/private.js?raw',
          ]),
        );
        expect(issues).toHaveLength(4);
        expect(
          issues.every(({ message }) =>
            message.includes('escapes the published package root'),
          ),
        ).toBe(true);
      },
    );
  });

  it('audits createRequire aliases, escaped require syntax, comments, and regex/template prefixes soundly', async () => {
    await withOutputPackage(
      {
        'node/chunks/alias-comment.mjs': [
          "import { createRequire as makeReq } from 'node:module';",
          'const local = /* comment */ makeReq(import.meta.url);',
          "local('../../../escaped-alias.cjs');",
          "function shadowed() { const local = () => null; local('../../../shadowed-alias.cjs'); }",
          'void shadowed;',
        ].join('\n'),
        'node/chunks/alias-resolve.mjs': [
          "import { createRequire as makeReq } from 'node:module';",
          'const local = makeReq(import.meta.url,);',
          "local /* c */ . /* c */ resolve('../../../escaped-alias-resolve.cjs');",
        ].join('\n'),
        'node/chunks/escaped-ident.mjs':
          "requir\\u0065('../../../escaped-ident.cjs');\n",
        'node/chunks/escaped-name.mjs': [
          'import { "create\\x52equire" as make } from "node:module";',
          'const load = make(import.meta.url);',
          "load('../../../escaped-name.cjs');",
        ].join('\n'),
        'node/chunks/escaped-spec.mjs':
          "require('\\u002e\\u002e/\\u002e\\u002e/\\u002e\\u002e/escaped-spec.cjs');\n",
        'node/chunks/leading-bom.cjs': "\u{FEFF}require('../../../bom.cjs');",
        'node/chunks/regex-and-template.mjs': [
          "const regexWithQuote = /'/;",
          "const templateWithQuote = `${1}'`;",
          'void [regexWithQuote, templateWithQuote];',
          "require('../../../after-regex-and-template.cjs');",
        ].join('\n'),
        'node/chunks/thin-space.cjs': "require\u{2009}('../../../space.cjs');",
      },
      async (package_) => {
        const issues = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(issues.map(({ specifier }) => specifier)).toEqual([
          '../../../escaped-alias.cjs',
          '../../../escaped-alias-resolve.cjs',
          '../../../escaped-ident.cjs',
          '../../../escaped-name.cjs',
          '../../../escaped-spec.cjs',
          '../../../bom.cjs',
          '../../../after-regex-and-template.cjs',
          '../../../space.cjs',
        ]);
      },
    );
  });

  it('checks escaped strings, calls and shadowed aliases in deep bundles', async () => {
    const deep = `${'1+'.repeat(10_000)}1;`;
    await withOutputPackage(
      {
        'node/text.cjs': `${deep} "marker\\n";`,
        'node/direct.cjs': `${deep} require\u{2009}('../../direct.cjs');`,
        'node/alias.mjs': [
          'import { "create\\x52equire" as make } from "node:module";',
          'const load = make(import.meta.url);',
          deep,
          "load.resolve('../../alias.cjs');",
          "function local(load) { load('../../shadow.cjs'); }",
        ].join('\n'),
      },
      async ({ outDir }) => {
        const issues = await auditPublishedPackageBoundaries({ outDir });
        expect(issues.map(({ specifier }) => specifier)).toEqual([
          '../../alias.cjs',
          '../../direct.cjs',
        ]);
      },
    );
  });

  it('audits literal dynamic imports and reexports without treating template globs as packages', async () => {
    await withOutputPackage(
      {
        'index.js': [
          "import('@example/missing-dynamic');",
          "export * from '@example/missing-star';",
          'import(`@example/${name}`);',
          'console.log(import.meta.url);',
        ].join('\n'),
      },
      async (package_) => {
        const violations = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(violations.map((violation) => violation.specifier)).toEqual([
          '@example/missing-dynamic',
          '@example/missing-star',
        ]);
      },
    );
  });

  it('allows self exports, declared dependencies, relative imports, and node builtins in node output', async () => {
    await withOutputPackage(
      {
        'index.js': "import '@example/dep';\nimport './local.js';\n",
        'local.js': 'export const value = 1;\n',
        'node/index.js': "import 'node:fs';\nexport const value = 1;\n",
        'self.js': "import '@example/pkg/feature';\n",
      },
      async (package_) => {
        await expect(
          auditPublishedPackageBoundaries({ outDir: package_.outDir }),
        ).resolves.toEqual([]);
      },
      { exports: { '.': './index.js', './feature': './self.js' } },
    );
  });

  it('matches self-import authority from complete exports keys instead of targets', async () => {
    await withOutputPackage(
      {
        'feature/good.js': 'export const good = true;\n',
        'index.js': [
          "import '@example/pkg';",
          "import '@example/pkg/exact';",
          "import '@example/pkg/feature/good.js';",
          "import '@example/pkg/feature/bad.json';",
        ].join('\n'),
      },
      async (package_) => {
        const violations = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(violations.map((violation) => violation.specifier)).toEqual([
          '@example/pkg',
          '@example/pkg/feature/bad.json',
        ]);
      },
      {
        exports: {
          './exact': null,
          './feature/*.js': { default: './feature/*.js', node: null },
        },
      },
    );
  });

  it('keeps bare self-import compatibility when exports is absent', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/pkg';\n" },
      async (package_) => {
        await expect(
          auditPublishedPackageBoundaries({ outDir: package_.outDir }),
        ).resolves.toEqual([]);
      },
      { exports: undefined },
    );
  });

  it('reports browser node builtins, undeclared dependencies, and unexported self imports', async () => {
    await withOutputPackage(
      {
        'index.js':
          "import 'node:fs';\nimport '@example/missing';\nimport '@example/pkg/private';\n",
      },
      async (package_) => {
        const violations = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(violations.map((violation) => violation.specifier)).toEqual([
          '@example/missing',
          '@example/pkg/private',
          'node:fs',
        ]);
      },
    );
  });

  it('validates exact, pattern, conditional, builtin, local, and dependency package imports from the published manifest', async () => {
    await withOutputPackage(
      {
        'browser.js': 'export const browser = true;\n',
        'default.js': 'export const fallback = true;\n',
        'features/a.js': 'export const feature = true;\n',
        'features/dollar-$&.js': 'export const feature = true;\n',
        'features/dollar-$`.js': 'export const feature = true;\n',
        "features/dollar-$'.js": 'export const feature = true;\n',
        'index.js': [
          "import '#exact';",
          "import '#features/a';",
          'import "#features/dollar-$&";',
          'import "#features/dollar-$`";',
          `import "#features/dollar-$'";`,
          "import '#unknown';",
          "import '#blocked';",
          "import '#escape';",
          "import '#dependency';",
          "import '#missing-dependency';",
          "import '#conditional';",
          "import '#conditional-bad';",
          "import '@example/dep';",
          "import '@example/direct-missing';",
        ].join('\n'),
        'internal.js': 'export const internal = true;\n',
        'node/index.js': "import '#builtin';\n",
      },
      async (package_) => {
        const violations = await auditPublishedPackageBoundaries({
          outDir: package_.outDir,
        });
        expect(violations.map((violation) => violation.specifier)).toEqual([
          '#blocked',
          '#conditional-bad',
          '#escape',
          '#missing-dependency',
          '#unknown',
          '@example/direct-missing',
        ]);
      },
      {
        imports: {
          '#blocked': null,
          '#builtin': 'node:fs',
          '#conditional': { browser: './browser.js', default: './default.js' },
          '#conditional-bad': {
            default: './default.js',
            node: '@example/undeclared-conditional',
          },
          '#dependency': '@example/dep',
          '#escape': '../outside.js',
          '#exact': './internal.js',
          '#features/*': './features/*.js',
          '#missing-dependency': '@example/missing',
        },
      },
    );
  });
});

describe('runPackageCheck and runReleaseCheck', () => {
  it('records package boundary file paths relative to the config root', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = path.join(rootDirectory, 'packages/pkg/dist');
      const issues: LiminaCheckIssue[] = [];
      await writeText(
        path.join(outDirectory, 'package.json'),
        JSON.stringify({
          exports: { '.': './browser/index.js' },
          name: '@example/pkg',
          version: '1.0.0',
        }),
      );
      await writeText(
        path.join(outDirectory, 'browser/index.js'),
        "import '@example/undeclared';\n",
      );

      await expect(
        runPackageCheck({
          config: createConfig(rootDirectory, [
            {
              checks: ['boundary'],
              name: '@example/pkg',
              outDir: 'packages/pkg/dist',
            },
          ]),
          deferSnapshot: true,
          issues,
          tool: 'boundary',
        }),
      ).resolves.toBe(false);

      expect(issues).toContainEqual(
        expect.objectContaining({
          filePath: 'packages/pkg/dist/browser/index.js',
          locations: expect.arrayContaining([
            { filePath: 'packages/pkg/dist/browser/index.js' },
          ]),
        }),
      );

      const snapshot: CheckIssueSnapshot = {
        command: 'limina check',
        createdAt: '2026-07-17T00:00:00.000Z',
        issues,
        status: 'completed' as const,
        version: CHECK_ISSUE_SNAPSHOT_VERSION,
      };
      const byFile = JSON.parse(
        formatCheckIssueSnapshotInventory({
          filters: { files: ['packages/pkg/dist/browser/index.js'] },
          format: 'json',
          rootDir: rootDirectory,
          snapshot,
        }),
      ) as { issueCount: number };
      const byScope = JSON.parse(
        formatCheckIssueSnapshotInventory({
          filters: { scopes: ['packages/pkg/dist/browser/**'] },
          format: 'json',
          rootDir: rootDirectory,
          snapshot,
        }),
      ) as { issueCount: number };
      const ndjson = formatCheckIssueSnapshotInventory({
        filters: { scopes: ['packages/pkg/dist/browser'] },
        format: 'ndjson',
        rootDir: rootDirectory,
        snapshot,
      });

      expect(byFile.issueCount).toBe(1);
      expect(byScope.issueCount).toBe(1);
      expect(JSON.parse(ndjson)).toMatchObject({
        filePath: 'packages/pkg/dist/browser/index.js',
      });
    });
  });

  it('reports package entry and sub-check states to the flow reporter', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (package_) => {
        await withWorkspaceRoot(async (rootDirectory) => {
          const { chunks, flow } = createFlow();
          let stats: LiminaCheckRunTaskStats | undefined;

          await expect(
            runPackageCheck({
              clearScreen: false,
              config: createConfig(rootDirectory, [
                {
                  checks: ['boundary'],
                  outDir: package_.outDir,
                  name: '@example/valid',
                },
              ]),
              flow,
              onStats: (nextStats) => {
                stats = nextStats;
              },
            }),
          ).resolves.toBe(true);

          expect(
            chunks.some((chunk) => chunk.includes('[start] package check')),
          ).toBe(true);
          expect(
            chunks.some((chunk) =>
              chunk.includes('[start] package entry: @example/valid'),
            ),
          ).toBe(true);
          expect(
            chunks.some((chunk) =>
              chunk.includes('[pass] package boundary: @example/valid'),
            ),
          ).toBe(true);
          expect(stats).toMatchObject({
            items: [{ name: '@example/valid (boundary)', status: 'passed' }],
            passed: 1,
            total: 1,
          });
        });
      },
    );
  });

  it('does not read generated graph during package checks', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (package_) => {
        await withWorkspaceRoot(async (rootDirectory) => {
          const config = createConfig(rootDirectory, [
            {
              checks: ['boundary'],
              name: '@example/valid',
              outDir: package_.outDir,
            },
          ]);
          const getGraph = vi.fn(async () => {
            throw new Error('package check should not read generated graph');
          });
          await expect(
            runPackageCheck({
              clearScreen: false,
              config,
              preflight: createGraphRejectingPreflight(config, getGraph),
            }),
          ).resolves.toBe(true);
          expect(getGraph).not.toHaveBeenCalled();
        });
      },
    );
  });

  it('does not read generated graph during release checks', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      const config = createConfig(rootDirectory, [
        { checks: ['boundary'], name: '@example/a', outDir: outDirectory },
      ]);
      const getGraph = vi.fn(async () => {
        throw new Error('release check should not read generated graph');
      });
      let stats: LiminaCheckRunTaskStats | undefined;

      await expect(
        runReleaseCheck({
          clearScreen: false,
          config,
          onStats: (nextStats) => {
            stats = nextStats;
          },
          packageNames: ['@example/a'],
          preflight: createGraphRejectingPreflight(config, getGraph),
        }),
      ).resolves.toBe(true);

      expect(getGraph).not.toHaveBeenCalled();
      expect(stats).toMatchObject({
        items: [{ name: '@example/a', status: 'passed' }],
        passed: 1,
        total: 1,
      });
    });
  });

  it('reuses the preflight activated package index for release consistency', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      const config = createConfig(rootDir, [
        { checks: ['boundary'], name: '@example/a', outDir },
      ]);
      const preflight = createGraphRejectingPreflight(config, async () => {
        throw new Error('release check should not read generated graph');
      });
      const activatedPackages = await preflight.ensureWorkspacePackages();
      vi.spyOn(preflight, 'ensureWorkspacePackages').mockResolvedValue(
        activatedPackages.map((workspacePackage) =>
          workspacePackage.name === '@example/b'
            ? {
                ...workspacePackage,
                manifest: { ...workspacePackage.manifest, private: true },
              }
            : workspacePackage,
        ),
      );
      await withReleaseErrorSpy(async (errorSpy) => {
        await expect(
          runReleaseCheck({
            clearScreen: false,
            config,
            packageNames: ['@example/a'],
            preflight,
          }),
        ).resolves.toBe(false);
        expect(errorSpy.mock.calls.join('\n')).toContain(
          '@example/a -> @example/b [dependencies] (workspace:*): publishable packages cannot depend on a private workspace package',
        );
      });
    });
  });

  it('fails before metadata checks when the output package.json is missing', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const missingOutDirectory = path.join(rootDirectory, 'output', 'missing');
      const config = createConfig(rootDirectory, [
        {
          outDir: missingOutDirectory,
          name: '@example/pkg',
        },
      ]);
      await expect(runPackageCheck({ config })).resolves.toBe(false);

      expect(packageCheckMocks.packCalls).toEqual([]);
      expect(packageCheckMocks.publintCalls).toHaveLength(0);
      expect(packageCheckMocks.attwRuns).toBe(0);
    });
  });

  it.each([
    {
      label: 'mixed root',
      exports: { '.': './missing.js', import: './missing.mjs' },
      passes: false,
    },
    {
      label: 'subpath with a missing target',
      exports: { './foo': './missing.js' },
      passes: true,
    },
    {
      label: 'conditional root',
      exports: { import: './missing.mjs', require: './missing.cjs' },
      passes: true,
    },
  ])(
    'checks declaration structure without duplicating publint: $label',
    async ({ exports, passes }) => {
      await withOutputPackage(
        {},
        async (package_) => {
          const issues: LiminaCheckIssue[] = [];
          await expect(
            runPackageCheck({
              config: createConfig(package_.rootDir, [
                {
                  checks: ['boundary'],
                  outDir: package_.outDir,
                  name: '@example/pkg',
                },
              ]),
              deferSnapshot: true,
              issues,
              report: { defer: true },
            }),
          ).resolves.toBe(passes);
          expect(packageCheckMocks.publintCalls).toEqual([]);
          expect(packageCheckMocks.attwRuns).toBe(0);
          if (!passes) {
            expect(JSON.stringify(issues)).toContain(
              'mixes export subpaths and conditions',
            );
          }
        },
        { exports },
      );
    },
  );

  it('rejects output package manifests without names', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                checks: ['boundary'],
                outDir: package_.outDir,
                name: '@example/pkg',
              },
            ]),
          }),
        ).resolves.toBe(false);
        expect(packageCheckMocks.packCalls).toEqual([]);
      },
      { name: '' },
    );
  });

  it('does not run release metadata validation during package checks', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              { outDir: package_.outDir, name: '@example/pkg' },
            ]),
          }),
        ).resolves.toBe(true);
        expect(packageCheckMocks.packCalls).toEqual([package_.outDir]);
        expect(packageCheckMocks.publintCalls).toHaveLength(1);
        expect(packageCheckMocks.attwRuns).toBe(1);
      },
      {},
      { includePublicMetadata: false },
    );
  });

  it('does not treat private package outputs as package check release failures', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                checks: ['boundary'],
                outDir: package_.outDir,
                name: '@example/pkg',
              },
            ]),
          }),
        ).resolves.toBe(true);
      },
      { private: true },
      { includePublicMetadata: false },
    );
  });

  it('rejects pnpm-local output manifest dependency specifiers', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                checks: ['boundary'],
                name: '@example/pkg',
                outDir: package_.outDir,
              },
            ]),
          }),
        ).resolves.toBe(false);
      },
      { devDependencies: { '@example/dev': 'catalog:dev' } },
    );
  });

  it('runs a single selected package tool without release metadata validation', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              { outDir: package_.outDir, name: '@example/pkg' },
            ]),
            tool: 'publint',
          }),
        ).resolves.toBe(true);
        expect(packageCheckMocks.packCalls).toEqual([package_.outDir]);
        expect(packageCheckMocks.publintCalls).toHaveLength(1);
        expect(packageCheckMocks.attwRuns).toBe(0);
      },
      {},
      { includePublicMetadata: false },
    );
  });

  it('fails when a publishable package depends on a private workspace package', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
      },
      { bManifest: { private: true } },
    );
  });

  it('allows unrelated nameless workspace packages during release checks', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      await writeText(
        path.join(rootDirectory, 'packages/fixture/package.json'),
        JSON.stringify({ private: true }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/fixture/src/index.ts'),
        'export const fixtureValue = 1;\n',
      );
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          checks: ['boundary'],
        }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toEqual([outDirectory]);
    });
  });

  it('fails when a publishable source manifest uses link in publish dependencies', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        { dependencies: { '@example/b': 'link:../b/dist' } },
        { dependencies: { '@example/b': '^1.0.0' } },
      );
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          checks: ['boundary'],
        }),
      ).resolves.toBe(false);
    });
  });

  it('fails release checks for private package outputs', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        { dependencies: { '@example/b': 'link:../b/dist' } },
        { private: true },
      );
      await rm(path.join(outDirectory, 'README.md'), { force: true });
      await rm(path.join(outDirectory, 'LICENSE.md'), { force: true });
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          checks: ['boundary'],
        }),
      ).resolves.toBe(false);
      expect(packageCheckMocks.packCalls).toEqual([]);
    });
  });

  it.each([
    {
      expected: false,
      mutate: async (outDirectory: string) => {
        await rm(path.join(outDirectory, 'README.md'), { force: true });
        await rm(path.join(outDirectory, 'LICENSE.md'), { force: true });
      },
      name: 'fails release checks when the tarball is missing README.md or LICENSE.md',
    },
    {
      expected: false,
      mutate: async (outDirectory: string) => {
        await writeText(path.join(outDirectory, 'index.js.map'), '{}\n');
      },
      name: 'fails release checks when the tarball contains source map files',
    },
    {
      expected: false,
      mutate: async (outDirectory: string) => {
        await writeText(
          path.join(outDirectory, 'index.js'),
          'export const value = 1;\n//# sourceMappingURL=index.js.map\n',
        );
      },
      name: 'fails release checks when JavaScript has line sourceMappingURL comments',
    },
    {
      expected: false,
      mutate: async (outDirectory: string) => {
        await writeText(
          path.join(outDirectory, 'index.mjs'),
          'export const value = 1;\n/*# sourceMappingURL=index.mjs.map */\n',
        );
      },
      name: 'fails release checks when JavaScript has block sourceMappingURL comments',
    },
    {
      expected: true,
      mutate: async (outDirectory: string) => {
        await writeText(
          path.join(outDirectory, 'index.cjs'),
          [
            "const line = '//# sourceMappingURL=line.js.map';",
            'const block = "/*# sourceMappingURL=block.js.map */";',
            'const template = `\\n//# sourceMappingURL=template.js.map`;',
            'const regexp = /\\/\\/# sourceMappingURL=regexp\\.js\\.map/;',
            'module.exports = { block, line, regexp, template };',
            '',
          ].join('\n'),
        );
      },
      name: 'allows sourceMappingURL text in JavaScript literals',
    },
    {
      expected: false,
      mutate: async (outDirectory: string) => {
        await writeText(
          path.join(outDirectory, 'index.js'),
          'export const = ;\n//# sourceMappingURL=index.js.map\n',
        );
      },
      name: 'fails release checks when malformed JavaScript contains a sourceMappingURL comment',
    },
  ])('$name', async ({ expected, mutate }) => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      await mutate(outDirectory);
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory),
      ).resolves.toBe(expected);
    });
  });

  it('fails explicitly when malformed JavaScript prevents reliable comment analysis', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const issues: LiminaCheckIssue[] = [];
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      await writeText(
        path.join(outDirectory, 'index.cjs'),
        [
          "const line = '//# sourceMappingURL=line.js.map';",
          'const block = "/*# sourceMappingURL=block.js.map */";',
          'const template = `\\n//# sourceMappingURL=template.js.map`;',
          'const regexp = /\\/\\/# sourceMappingURL=regexp\\.js\\.map/;',
          'const = ;',
          'module.exports = { block, line, regexp, template };',
          '',
        ].join('\n'),
      );
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, { issues }),
      ).resolves.toBe(false);
      expect(
        issues.some((issue) =>
          issue.reason.includes('JavaScript parsing failed'),
        ),
      ).toBe(true);
    });
  });

  it.each([
    {
      expected: true,
      name: 'does not run npm-package-json-lint when the release integration is omitted',
      override: {
        dependencies: {},
        exports: { '.': './index.js' },
        name: '@example/a',
        version: '1.0.0',
      },
      release: undefined,
    },
    {
      expected: false,
      name: 'fails release checks when the enabled npm-package-json-lint defaults find a problem',
      override: {
        dependencies: {},
        exports: { '.': './index.js' },
        name: '@example/a',
        version: '1.0.0',
      },
      release: { npmPackageJsonLint: true } as ResolvedLiminaConfig['release'],
    },
    {
      expected: true,
      name: 'merges npm-package-json-lint rule overrides over Limina defaults',
      override: {
        dependencies: {},
        exports: { '.': './index.js' },
        license: 'MIT',
        name: '@example/a',
        version: '1.0.0',
      },
      release: {
        npmPackageJsonLint: { rules: { 'require-types': 'off' } },
      } as ResolvedLiminaConfig['release'],
    },
  ])('$name', async ({ expected, override, release }) => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      packageCheckMocks.packedManifestOverrides.set(outDirectory, override);
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, { release }),
      ).resolves.toBe(expected);
    });
  });

  it('lints the packed manifest instead of the output manifest', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      await writeText(
        path.join(outDirectory, 'package.json'),
        JSON.stringify({
          dependencies: {},
          exports: { '.': './index.js' },
          name: '@example/a',
          version: '1.0.0',
        }),
      );
      packageCheckMocks.packedManifestOverrides.set(outDirectory, {
        dependencies: {},
        exports: { '.': './index.js' },
        license: 'MIT',
        name: '@example/a',
        types: './index.d.ts',
        version: '1.0.0',
      });
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          release: { npmPackageJsonLint: true },
        }),
      ).resolves.toBe(true);
    });
  });

  it('accepts source manifests that expose source entries while release manifests expose artifacts', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {
          exports: { '.': './src/index.ts', './feature': './src/feature.ts' },
          types: './src/index.ts',
        },
        {
          exports: { '.': './index.js', './feature': './feature.js' },
          types: './index.d.ts',
        },
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/src/feature.ts'),
        'export const feature = 1;\n',
      );
      await writeText(
        path.join(outDirectory, 'index.d.ts'),
        'export declare const value: number;\n',
      );
      await writeText(
        path.join(outDirectory, 'feature.js'),
        'export const feature = 1;\n',
      );
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory),
      ).resolves.toBe(true);
    });
  });

  it('ignores workspace and link specifiers in source devDependencies', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(true);
      },
      {
        aManifest: {
          devDependencies: {
            '@example/b': 'workspace:*',
            '@example/c': 'link:../c/dist',
          },
        },
        aOutputManifest: {},
        bManifest: { private: true },
      },
    );
  });

  it('fails when the packed manifest leaks workspace or link specifiers', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
      },
      {
        aOutputManifest: {
          dependencies: {
            '@example/b': 'workspace:*',
            '@example/c': 'link:../c/dist',
          },
        },
      },
    );
  });

  it('fails release checks when the packed manifest leaks local specifiers in devDependencies', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      packageCheckMocks.packedManifestOverrides.set(outDirectory, {
        devDependencies: { '@example/dev': 'file:../dev' },
        exports: { '.': './index.js' },
        license: 'MIT',
        name: '@example/a',
        types: './index.d.ts',
        version: '1.0.0',
      });
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          checks: ['boundary'],
        }),
      ).resolves.toBe(false);
    });
  });

  it('fails when a workspace dependency version is not published', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await expect(
        runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
      ).resolves.toBe(false);
    });
  });

  it('passes when workspace dependency source changes do not change packed package output', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await writeText(
        path.join(rootDir, 'packages/b/src/index.ts'),
        'export const sourceOnly = 2;\n',
      );
      registerPublishedPackage('@example/b', '1.0.0');
      await expect(
        runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
      ).resolves.toBe(true);
    });
  });

  it('uses the configured release contentHash dist-tag baseline', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.1.0', {
          distTags: { beta: '1.1.0' },
        });
        await expect(
          runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
            release: { contentHash: { baselineTag: 'beta' } },
          }),
        ).resolves.toBe(true);
      },
      { bManifest: { version: '1.1.0' } },
    );
  });

  it('passes ignored dependency bundle differences and calls ignore with release context', async () => {
    const ignore = vi.fn(
      (arguments_: { dependencyName: string; importerName: string }) =>
        arguments_.importerName === '@example/a' &&
        arguments_.dependencyName === '@example/b'
          ? ['client/**']
          : [],
    );
    await withDependencyReleaseFixture(
      async ({ dependencyOutDir, outDir, rootDir }) => {
        await writeText(
          path.join(dependencyOutDir, 'client/runtime.js'),
          'export const runtime = "local";\n',
        );
        registerPublishedPackage('@example/b', '1.0.0', {
          files: { 'client/runtime.js': 'export const runtime = "remote";\n' },
        });
        await expect(
          runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
            release: { contentHash: { ignore } },
          }),
        ).resolves.toBe(true);
        expect(ignore).toHaveBeenCalledWith({
          dependencyName: '@example/b',
          importerName: '@example/a',
        });
      },
    );
  });

  it('prints the baseline version and ignored contentHash diff counts', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withDependencyReleaseFixture(
        async ({ dependencyOutDir, outDir, rootDir }) => {
          await writeText(
            path.join(dependencyOutDir, 'ignored/local-only.js'),
            'export const side = "local";\n',
          );
          await writeText(
            path.join(dependencyOutDir, 'ignored/changed.js'),
            'export const side = "local";\n',
          );
          registerPublishedPackage('@example/b', '1.0.0', {
            files: {
              'ignored/changed.js': 'export const side = "remote";\n',
              'ignored/remote-only.js': 'export const side = "remote";\n',
            },
          });

          await expect(
            runSingleReleaseCheck(rootDir, outDir, {
              checks: ['boundary'],
              release: { contentHash: { ignore: ['ignored/**'] } },
            }),
          ).resolves.toBe(true);

          const output = stripAnsi(
            logSpy.mock.calls
              .map((call) => call.map(String).join(' '))
              .join('\n'),
          );
          expect(output).toContain(
            '[release-check] PASS @example/a -> @example/b',
          );
          expect(output).toContain('Baseline: npm latest -> @example/b@1.0.0');
          expect(output).toContain('Local: @example/b@1.0.0');
          expect(output).toContain('Ignored contentHash diffs:');
          expect(output).toContain('user "ignored/**":');
          expect(output).toContain('local-only: 1');
          expect(output).toContain('remote-only: 1');
          expect(output).toContain('changed: 1');
        },
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  const dependencyReadme: Record<string, string> = {
    'README.md': '# New docs\n',
  };
  const dependencyDocumentation: Record<string, string> = {
    ...dependencyReadme,
    'docs/guide.md': '# Guide\n',
    'examples/basic.js': 'export const example = true;\n',
  };
  it.each([
    {
      expected: false,
      files: dependencyDocumentation,
      name: 'does not ignore dependency README, docs, and examples by default',
      release: undefined,
    },
    {
      expected: true,
      files: dependencyDocumentation,
      name: 'uses builtin contentHash ignores when builtinIgnore is enabled without a user ignore',
      release: {
        contentHash: { builtinIgnore: true },
      } as ResolvedLiminaConfig['release'],
    },
    {
      expected: true,
      files: dependencyReadme,
      name: 'uses builtin contentHash ignores when ignore returns undefined',
      release: {
        contentHash: {
          builtinIgnore: true,
          ignore: (): string[] | undefined => undefined,
        },
      } as ResolvedLiminaConfig['release'],
    },
    {
      expected: false,
      files: dependencyReadme,
      name: 'does not use builtin contentHash ignores when ignore returns an empty array',
      release: {
        contentHash: { builtinIgnore: true, ignore: () => [] },
      } as ResolvedLiminaConfig['release'],
    },
  ])('$name', async ({ expected, files, release }) => {
    await withDependencyReleaseFixture(
      async ({ dependencyOutDir, outDir, rootDir }) => {
        await writeFiles(dependencyOutDir, files);
        registerPublishedPackage('@example/b', '1.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
            release,
          }),
        ).resolves.toBe(expected);
      },
    );
  });

  it('fails when dependency package.json differs from npm latest', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
      },
      {
        bManifest: { version: '1.0.0' },
        bOutputManifest: {
          description: 'changed delivered manifest',
          version: '1.0.0',
        },
      },
    );
  });

  it('prints release-relevant contentHash diff file names when dependency output differs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withDependencyReleaseFixture(
        async ({ dependencyOutDir, outDir, rootDir }) => {
          await writeText(
            path.join(dependencyOutDir, 'dist/shared/dep-abc.js'),
            'export const dep = "local";\n',
          );
          await writeText(
            path.join(dependencyOutDir, 'index.js'),
            'export const value = "local";\n',
          );
          await writeText(
            path.join(dependencyOutDir, 'index.d.ts'),
            'export declare const value: "local";\n',
          );
          registerPublishedPackage('@example/b', '1.0.0', {
            files: {
              'dist/shared/dep-cba.js': 'export const dep = "remote";\n',
              'index.d.ts': 'export declare const value: "remote";\n',
              'index.js': 'export const value = "remote";\n',
            },
          });

          await expect(
            runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
          ).resolves.toBe(false);

          const output = stripAnsi(
            [...logSpy.mock.calls, ...errorSpy.mock.calls]
              .map((call) => call.map(String).join(' '))
              .join('\n'),
          );
          expect(output).toContain(
            '[release-check] FAIL @example/a -> @example/b',
          );
          expect(output).toContain('Baseline: npm latest -> @example/b@1.0.0');
          expect(output).toContain('Release-relevant diffs:');
          expect(output).toContain('local-only:');
          expect(output).toContain('dist/shared/dep-abc.js');
          expect(output).toContain('remote-only:');
          expect(output).toContain('dist/shared/dep-cba.js');
          expect(output).toContain('changed:');
          expect(output).toContain('index.d.ts');
          expect(output).toContain('index.js');
        },
      );
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('passes when dependency package.json differences match a user contentHash ignore glob', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
            release: { contentHash: { ignore: ['package.json'] } },
          }),
        ).resolves.toBe(true);
      },
      {
        bManifest: { version: '1.0.0' },
        bOutputManifest: {
          description: 'ignored delivered manifest change',
          version: '1.0.0',
        },
      },
    );
  });

  it('adds a workspace dependency to publish order when registry metadata returns 404', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
        const errorText = errorSpy.mock.calls.join('\n');
        expect(errorText).toContain(
          '@example/b is not published to the npm registry',
        );
        expect(errorText).toContain(
          'Suggested publish order: @example/b -> @example/a',
        );
      });
    });
  });

  it('aborts registry metadata requests after 30 seconds', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        const defaultFetch = vi.mocked(fetch).getMockImplementation()!;
        const { promise: requestStarted, resolve: markRequestStarted } =
          Promise.withResolvers<void>();

        vi.useFakeTimers();
        const timeoutSpy = vi
          .spyOn(AbortSignal, 'timeout')
          .mockImplementation((delay) => {
            const controller = new AbortController();
            setTimeout(
              () => controller.abort(new Error('registry request timed out')),
              delay,
            );
            return controller.signal;
          });
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (String(input) === 'https://registry.npmjs.org/%40example%2Fb') {
            markRequestStarted();
            return waitForAbort(init?.signal);
          }
          return defaultFetch(input, init);
        });

        try {
          const resultPromise = runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
          });
          let isSettled = false;
          const settlementPromise = (async () => {
            await resultPromise;
            isSettled = true;
          })();
          await requestStarted;

          expect(timeoutSpy).toHaveBeenCalledWith(30_000);
          await vi.advanceTimersByTimeAsync(29_999);
          expect(isSettled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await expect(resultPromise).resolves.toBe(false);
          await settlementPromise;
          expect(errorSpy.mock.calls.join('\n')).toContain(
            'npm registry metadata request for @example/b from https://registry.npmjs.org/%40example%2Fb timed out after 30 seconds',
          );
        } finally {
          timeoutSpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });
  });

  it.each([
    [401, 'Unauthorized'],
    [403, 'Forbidden'],
    [429, 'Too Many Requests'],
    [500, 'Internal Server Error'],
    [503, 'Service Unavailable'],
  ])(
    'reports registry HTTP %s without inferring publish order',
    async (status, statusText) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        await withReleaseErrorSpy(async (errorSpy) => {
          packageCheckMocks.registryResponses.set('@example/b', {
            status,
            statusText,
          });
          await expect(
            runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
          ).resolves.toBe(false);
          const errorText = errorSpy.mock.calls.join('\n');
          expect(errorText).toContain(`${status} ${statusText}`);
          expect(errorText).not.toContain('Suggested publish order:');
        });
      });
    },
  );

  it.each([
    [
      'network failure',
      {
        fetchError: new Error('network unavailable'),
        status: 0,
        statusText: '',
      },
      'network unavailable',
    ],
    [
      'invalid JSON',
      {
        jsonError: new SyntaxError('invalid registry JSON'),
        status: 200,
        statusText: 'OK',
      },
      'is not valid JSON',
    ],
    [
      'body read failure',
      {
        bodyError: new Error('registry body interrupted'),
        status: 200,
        statusText: 'OK',
      },
      'unable to read npm registry metadata response body',
    ],
    [
      'non-object metadata',
      { body: [], status: 200, statusText: 'OK' },
      'registry metadata response must be a JSON object',
    ],
  ])(
    'reports %s without inferring publish order',
    async (_label, response, expectedMessage) => {
      await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
        await withReleaseErrorSpy(async (errorSpy) => {
          packageCheckMocks.registryResponses.set('@example/b', response);
          await expect(
            runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
          ).resolves.toBe(false);
          const errorText = errorSpy.mock.calls.join('\n');
          expect(errorText).toContain(expectedMessage);
          expect(errorText).not.toContain('Suggested publish order:');
        });
      });
    },
  );

  it('fails when workspace dependency registry metadata has no latest dist-tag', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        registerPackageMetadata('@example/b', { versions: {} });
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
        expect(errorSpy.mock.calls.join('\n')).not.toContain(
          'Suggested publish order:',
        );
      });
    });
  });

  it.each([
    {
      name: 'fails when the configured release contentHash dist-tag is missing',
      register: () => registerPublishedPackage('@example/b', '1.0.0'),
      release: {
        contentHash: { baselineTag: 'beta' },
      } as ResolvedLiminaConfig['release'],
    },
    {
      name: 'fails when workspace dependency latest metadata has no tarball URL',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          includeTarballUrl: false,
        }),
      release: undefined,
    },
    {
      name: 'fails when workspace dependency latest tarball cannot be downloaded',
      register: () =>
        registerPublishedPackage('@example/b', '1.0.0', {
          registerTarball: false,
        }),
      release: undefined,
    },
  ])('$name', async ({ register, release }) => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      register();
      await expect(
        runSingleReleaseCheck(rootDir, outDir, {
          checks: ['boundary'],
          release,
        }),
      ).resolves.toBe(false);
    });
  });

  it('aborts a slow registry tarball body after 120 seconds', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        const defaultFetch = vi.mocked(fetch).getMockImplementation()!;
        const { promise: bodyStarted, resolve: markBodyStarted } =
          Promise.withResolvers<void>();

        registerPublishedPackage('@example/b', '1.0.0');
        vi.useFakeTimers();
        const timeoutSpy = vi
          .spyOn(AbortSignal, 'timeout')
          .mockImplementation((delay) => {
            const controller = new AbortController();
            setTimeout(
              () => controller.abort(new Error('registry request timed out')),
              delay,
            );
            return controller.signal;
          });
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (String(input).endsWith('.tgz')) {
            return new Response(
              new ReadableStream<Uint8Array>({
                async pull() {
                  markBodyStarted();
                  await waitForAbort(init?.signal);
                },
              }),
              { statusText: 'OK' },
            );
          }
          return defaultFetch(input, init);
        });

        try {
          const resultPromise = runSingleReleaseCheck(rootDir, outDir, {
            checks: ['boundary'],
          });
          let isSettled = false;
          const settlementPromise = (async () => {
            await resultPromise;
            isSettled = true;
          })();
          await bodyStarted;

          expect(timeoutSpy).toHaveBeenCalledWith(120_000);
          await vi.advanceTimersByTimeAsync(119_999);
          expect(isSettled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await expect(resultPromise).resolves.toBe(false);
          await settlementPromise;
          expect(errorSpy.mock.calls.join('\n')).toContain(
            'npm tarball request for https://registry.npmjs.org/%40example%2Fb/-/example-b-1.0.0.tgz timed out after 120 seconds',
          );
        } finally {
          timeoutSpy.mockRestore();
          vi.useRealTimers();
        }
      });
    });
  });

  it('reports registry tarball body read failures separately', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        const defaultFetch = vi.mocked(fetch).getMockImplementation()!;
        registerPublishedPackage('@example/b', '1.0.0');
        vi.mocked(fetch).mockImplementation(async (input, init) => {
          if (String(input).endsWith('.tgz')) {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(new Error('tarball body interrupted'));
                },
              }),
              { statusText: 'OK' },
            );
          }
          return defaultFetch(input, init);
        });

        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
        expect(errorSpy.mock.calls.join('\n')).toContain(
          'unable to read npm tarball response body for https://registry.npmjs.org/%40example%2Fb/-/example-b-1.0.0.tgz: tarball body interrupted',
        );
      });
    });
  });

  it.each([
    {
      expectedMessage:
        '@example/b@1.0.0 registry metadata has no dist.integrity or dist.shasum',
      name: 'missing integrity metadata',
      registration: { includeIntegrity: false },
    },
    {
      expectedMessage:
        '@example/b@1.0.0 registry metadata has invalid dist.integrity',
      name: 'invalid integrity metadata even when shasum is valid',
      registration: {
        integrity: 'not-valid-sri',
        shasum: createShasum('published tarball @example/b@1.0.0'),
      },
    },
    {
      expectedMessage:
        '@example/b@1.0.0 registry metadata has invalid dist.shasum',
      name: 'invalid shasum metadata',
      registration: {
        includeIntegrity: false,
        shasum: 'not-a-sha1-digest',
      },
    },
  ])('fails before unpacking when $name is received', async (testCase) => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        registerPublishedPackage('@example/b', '1.0.0', testCase.registration);
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
        expect(errorSpy.mock.calls.join('\n')).toContain(
          testCase.expectedMessage,
        );
        expect(packageCheckMocks.unpackCalls).not.toContain(
          'published tarball @example/b@1.0.0',
        );
      });
    });
  });

  it('fails before unpacking when registry tarball integrity does not match', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await withReleaseErrorSpy(async (errorSpy) => {
        registerPublishedPackage('@example/b', '1.0.0', {
          integrity: createIntegrity('different tarball'),
        });
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
        expect(errorSpy.mock.calls.join('\n')).toContain(
          'npm tarball integrity mismatch for @example/b@1.0.0 from https://registry.npmjs.org/%40example%2Fb/-/example-b-1.0.0.tgz',
        );
        expect(packageCheckMocks.unpackCalls).not.toContain(
          'published tarball @example/b@1.0.0',
        );
      });
    });
  });

  it.each([
    {
      name: 'valid integrity',
      registration: {
        integrity: createIntegrity(
          'published tarball @example/b@1.0.0',
          'sha512',
        ),
      },
    },
    {
      name: 'multi-algorithm integrity',
      registration: {
        integrity: [
          createIntegrity('published tarball @example/b@1.0.0', 'sha256'),
          createIntegrity('published tarball @example/b@1.0.0', 'sha512'),
        ].join(' '),
      },
    },
    {
      name: 'shasum fallback',
      registration: {
        includeIntegrity: false,
        shasum: createShasum('published tarball @example/b@1.0.0'),
      },
    },
  ])('accepts registry tarballs with $name', async (testCase) => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      registerPublishedPackage('@example/b', '1.0.0', testCase.registration);
      await expect(
        runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.unpackCalls).toContain(
        'published tarball @example/b@1.0.0',
      );
    });
  });

  it('does not run release dependency verification during package checks', async () => {
    await withDependencyReleaseFixture(async ({ outDir, rootDir }) => {
      await expect(
        runPackageCheck({
          config: createConfig(rootDir, [
            { checks: ['boundary'], name: '@example/a', outDir },
          ]),
        }),
      ).resolves.toBe(true);
    });
  });

  it('fails when a workspace dependency local package output differs from npm latest', async () => {
    await withDependencyReleaseFixture(
      async ({ dependencyOutDir, outDir, rootDir }) => {
        await writeText(
          path.join(dependencyOutDir, 'index.js'),
          'export const value = 2;\n',
        );
        registerPublishedPackage('@example/b', '1.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
      },
    );
  });

  it('fails when the packed dependency range does not cover the workspace package version', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '2.0.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(false);
      },
      { bManifest: { version: '2.0.0' } },
    );
  });

  it('passes when workspace dependencies are published and packed ranges cover them', async () => {
    await withDependencyReleaseFixture(
      async ({ outDir, rootDir }) => {
        registerPublishedPackage('@example/b', '1.2.0');
        await expect(
          runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
        ).resolves.toBe(true);
      },
      {
        aOutputManifest: { dependencies: { '@example/b': '^1.2.0' } },
        bManifest: { version: '1.2.0' },
      },
    );
  });

  it('reports recursive workspace dependency publish order', async () => {
    await withDependencyReleaseFixture(
      async ({ dependencyOutDir, outDir, rootDir }) => {
        await withReleaseErrorSpy(async (errorSpy) => {
          const dependencyOutDirectoryC = await createWorkspacePackage(
            rootDir,
            '@example/c',
            { version: '1.0.0' },
          );
          await writeText(
            path.join(dependencyOutDir, 'index.js'),
            'export const value = 2;\n',
          );
          await writeText(
            path.join(dependencyOutDirectoryC, 'index.js'),
            'export const value = 2;\n',
          );
          registerPublishedPackage('@example/b', '1.0.0');
          registerPublishedPackage('@example/c', '1.0.0');

          await expect(
            runSingleReleaseCheck(rootDir, outDir, { checks: ['boundary'] }),
          ).resolves.toBe(false);
          expect(errorSpy.mock.calls.join('\n')).toContain(
            'Suggested publish order: @example/c -> @example/b -> @example/a',
          );
        });
      },
      {
        bManifest: {
          dependencies: { '@example/c': 'workspace:*' },
          version: '1.0.0',
        },
      },
    );
  });

  it('uses the activated package index for release checks from cwd', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, {
          cwd: path.join(rootDirectory, 'packages/a/src/nested'),
        }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toEqual([outDirectory]);
    });
  });

  it('excludes overlap package cwd authority but keeps explicit release entries', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      const packageRoot = path.join(rootDirectory, 'packages/a');
      const config = createConfig(rootDirectory, [
        { name: '@example/a', outDir: outDirectory },
      ]);
      (config.regions ??= {}).scope = {
        exclude: [
          {
            include: ['packages/a'],
            kind: 'workspace-package',
            reason: 'The nested workspace is checked separately.',
          },
        ],
      };
      await writeText(
        path.join(packageRoot, 'pnpm-workspace.yaml'),
        'packages: []\n',
      );

      await expect(
        runReleaseCheck({ config, cwd: path.join(packageRoot, 'src') }),
      ).rejects.toThrow(/No activated workspace package/u);
      await expect(
        runReleaseCheck({ config, packageNames: ['@example/a'] }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toEqual([outDirectory]);
    });
  });

  it.each([
    {
      dir: 'packages/nameless',
      expected: /No activated workspace package|has no package name/iu,
      manifest: {},
      name: 'fails release checks when cwd is not in a named activated package',
    },
    {
      dir: 'packages/missing',
      expected: /does not match a configured package entry/u,
      manifest: { name: '@example/missing' },
      name: 'fails release checks when the activated cwd package has no entry',
    },
  ])('$name', async ({ dir, expected, manifest }) => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      const cwd = path.join(rootDirectory, dir);
      await writeText(path.join(cwd, 'package.json'), JSON.stringify(manifest));
      await expect(
        runSingleReleaseCheck(rootDirectory, outDirectory, { cwd }),
      ).rejects.toThrow(expected);
    });
  });

  it('runs explicit release check packages in order and deduplicates them', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectoryA = await createWorkspacePackage(
        rootDirectory,
        '@example/a',
        {},
      );
      const outDirectoryB = await createWorkspacePackage(
        rootDirectory,
        '@example/b',
        {},
      );
      await expect(
        runReleaseCheck({
          config: createConfig(rootDirectory, [
            { name: '@example/a', outDir: outDirectoryA },
            { name: '@example/b', outDir: outDirectoryB },
          ]),
          packageNames: ['@example/a', '@example/b', '@example/a'],
        }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toHaveLength(2);
      expect(
        [...packageCheckMocks.packCalls].sort(
          (left, right) => Number(left > right) - Number(left < right),
        ),
      ).toEqual(
        [outDirectoryA, outDirectoryB].sort(
          (left, right) => Number(left > right) - Number(left < right),
        ),
      );
    });
  });

  it('selects every independently configured artifact entry with an explicit package name', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (firstArtifact) => {
        await withOutputPackage(
          { 'index.js': "import '@example/dep';\n" },
          async (secondArtifact) => {
            await withWorkspaceRoot(async (rootDirectory) => {
              await expect(
                runPackageCheck({
                  config: createConfig(rootDirectory, [
                    {
                      checks: ['publint'],
                      name: '@example/artifact',
                      outDir: firstArtifact.outDir,
                    },
                    {
                      checks: ['publint'],
                      name: '@example/artifact',
                      outDir: secondArtifact.outDir,
                    },
                  ]),
                  packageNames: ['@example/artifact'],
                }),
              ).resolves.toBe(true);
              expect(packageCheckMocks.packCalls).toEqual(
                expect.arrayContaining([
                  firstArtifact.outDir,
                  secondArtifact.outDir,
                ]),
              );
              expect(packageCheckMocks.packCalls).toHaveLength(2);
            });
          },
        );
      },
    );
  });

  it('selects multiple artifact entries for one activated cwd package', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (firstArtifact) => {
        await withOutputPackage(
          { 'index.js': "import '@example/dep';\n" },
          async (secondArtifact) => {
            await withWorkspaceRoot(async (rootDirectory) => {
              await createWorkspacePackage(
                rootDirectory,
                '@example/source',
                {},
              );
              await expect(
                runPackageCheck({
                  config: createConfig(rootDirectory, [
                    {
                      checks: ['publint'],
                      name: '@example/source',
                      outDir: firstArtifact.outDir,
                    },
                    {
                      checks: ['publint'],
                      name: '@example/source',
                      outDir: secondArtifact.outDir,
                    },
                  ]),
                  cwd: path.join(rootDirectory, 'packages/source/src'),
                }),
              ).resolves.toBe(true);
              expect(packageCheckMocks.packCalls).toEqual(
                expect.arrayContaining([
                  firstArtifact.outDir,
                  secondArtifact.outDir,
                ]),
              );
              expect(packageCheckMocks.packCalls).toHaveLength(2);
            });
          },
        );
      },
    );
  });

  it('selects an external activated package and its external output from cwd', async () => {
    const parentDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-package-external-'),
    );
    const rootDirectory = path.join(parentDirectory, 'repo');
    const packageDirectory = path.join(parentDirectory, 'external', 'pkg');
    const outDirectory = path.join(packageDirectory, 'dist');

    try {
      await writeText(path.join(rootDirectory, 'package.json'), '{}');
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - ../external/*\n',
      );
      await writeText(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({ name: '@example/external', version: '1.0.0' }),
      );
      await writeText(
        path.join(packageDirectory, 'src/index.ts'),
        'export const source = true;\n',
      );
      await writeText(
        path.join(outDirectory, 'package.json'),
        JSON.stringify({
          dependencies: {},
          exports: { '.': './index.js' },
          license: 'MIT',
          name: '@example/external',
          types: './index.d.ts',
          version: '1.0.0',
        }),
      );
      await writeText(path.join(outDirectory, 'index.js'), 'export {};\n');

      await expect(
        runPackageCheck({
          config: createConfig(rootDirectory, [
            {
              checks: ['publint'],
              name: '@example/external',
              outDir: '../external/pkg/dist',
            },
          ]),
          cwd: path.join(packageDirectory, 'src'),
        }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toEqual([outDirectory]);
    } finally {
      await rm(parentDirectory, { force: true, recursive: true });
    }
  });

  it('allows explicit artifact selection when the private root package has a different name', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      const outDirectory = path.join(rootDirectory, 'dist');
      await writeText(
        path.join(rootDirectory, 'package.json'),
        JSON.stringify({ name: '@example/root', private: true }),
      );
      await writeText(
        path.join(outDirectory, 'package.json'),
        JSON.stringify({
          dependencies: {},
          exports: { '.': './index.js' },
          license: 'MIT',
          name: '@example/artifact',
          types: './index.d.ts',
          version: '1.0.0',
        }),
      );
      await writeText(path.join(outDirectory, 'index.js'), 'export {};\n');

      await expect(
        runPackageCheck({
          config: createConfig(rootDirectory, [
            { checks: ['publint'], name: '@example/artifact', outDir: 'dist' },
          ]),
          packageNames: ['@example/artifact'],
        }),
      ).resolves.toBe(true);
      expect(packageCheckMocks.packCalls).toEqual([outDirectory]);
    });
  });

  it('fails when an explicit package entry is not configured', async () => {
    await withWorkspaceRoot(async (rootDirectory) => {
      await expect(
        runPackageCheck({
          config: createConfig(rootDirectory, [
            {
              checks: ['boundary'],
              name: '@example/valid',
              outDir: 'packages/valid/dist',
            },
          ]),
          packageNames: ['@example/missing'],
        }),
      ).rejects.toThrow(/No package entry named "@example\/missing"/u);
    });
  });

  it.each([
    {
      expected: true,
      name: 'filters configured entries by package name',
      runOptions: () => ({ packageNames: ['@example/valid'] }),
    },
    {
      expected: true,
      manifestPath: 'packages/valid/package.json',
      manifest: { name: '@example/valid' },
      name: 'uses the activated cwd package when it matches a configured entry',
      runOptions: (rootDirectory: string) => ({
        cwd: path.join(rootDirectory, 'packages/valid'),
      }),
    },
    {
      expected: true,
      manifestPath: 'packages/valid/package.json',
      manifest: { name: '@example/valid' },
      name: 'uses the activated package index for nested cwd paths',
      runOptions: (rootDirectory: string) => ({
        cwd: path.join(rootDirectory, 'packages/valid/src/nested'),
      }),
    },
    {
      expected: false,
      manifestPath: 'packages/other/package.json',
      manifest: { name: '@example/other' },
      name: 'runs all entries when cwd package.json name is not configured',
      runOptions: (rootDirectory: string) => ({
        cwd: path.join(rootDirectory, 'packages/other'),
      }),
    },
    {
      expected: false,
      name: 'runs all entries when cwd package.json is absent',
      runOptions: (rootDirectory: string) => ({
        cwd: path.join(rootDirectory, 'packages/missing-manifest'),
      }),
    },
  ])('$name', async ({ expected, manifest, manifestPath, runOptions }) => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (validPackage) => {
        await withOutputPackage(
          { 'index.js': "import 'node:fs';\n" },
          async (invalidPackage) => {
            await withWorkspaceRoot(async (rootDirectory) => {
              if (manifestPath !== undefined && manifest !== undefined) {
                await writeText(
                  path.join(rootDirectory, manifestPath),
                  JSON.stringify(manifest),
                );
              }
              await expect(
                runPackageCheck({
                  config: createConfig(rootDirectory, [
                    {
                      checks: ['boundary'],
                      name: '@example/valid',
                      outDir: validPackage.outDir,
                    },
                    {
                      checks: ['boundary'],
                      name: '@example/invalid',
                      outDir: invalidPackage.outDir,
                    },
                  ]),
                  ...runOptions(rootDirectory),
                }),
              ).resolves.toBe(expected);
            });
          },
        );
      },
    );
  });

  it('does not search beyond the workspace root for cwd package.json', async () => {
    await withOutputPackage(
      { 'index.js': "import '@example/dep';\n" },
      async (validPackage) => {
        await withOutputPackage(
          { 'index.js': "import 'node:fs';\n" },
          async (invalidPackage) => {
            const parentDirectory = await mkdtemp(
              path.join(tmpdir(), 'limina-package-parent-'),
            );
            const rootDirectory = path.join(parentDirectory, 'repo');
            try {
              await writeText(
                path.join(rootDirectory, 'pnpm-workspace.yaml'),
                'packages:\n  - packages/*\n',
              );
              await writeText(
                path.join(parentDirectory, 'package.json'),
                JSON.stringify({ name: '@example/valid' }),
              );
              await expect(
                runPackageCheck({
                  config: createConfig(rootDirectory, [
                    {
                      checks: ['boundary'],
                      name: '@example/valid',
                      outDir: validPackage.outDir,
                    },
                    {
                      checks: ['boundary'],
                      name: '@example/invalid',
                      outDir: invalidPackage.outDir,
                    },
                  ]),
                  cwd: path.join(rootDirectory, 'packages/missing-manifest'),
                }),
              ).resolves.toBe(false);
            } finally {
              await rm(parentDirectory, { force: true, recursive: true });
            }
          },
        );
      },
    );
  });

  it.each([
    {
      entryOverrides: {},
      expectedAttw: 1,
      expectedPack: true,
      expectedPublint: 1,
      indexSource: "import '@example/dep';\n",
      name: 'runs all package checks by default',
      tool: undefined,
    },
    {
      entryOverrides: {},
      expectedAttw: 0,
      expectedPack: true,
      expectedPublint: 1,
      indexSource: "import 'node:fs';\n",
      name: 'runs only the selected tool',
      tool: 'publint' as const,
    },
    {
      entryOverrides: { attw: false, publint: false },
      expectedAttw: 0,
      expectedPack: false,
      expectedPublint: 0,
      indexSource: "import '@example/dep';\n",
      name: 'allows publint and attw to be disabled with boolean config',
      tool: undefined,
    },
    {
      entryOverrides: {
        attw: true,
        checks: ['boundary'] as ('attw' | 'boundary' | 'publint')[],
        publint: true,
      },
      expectedAttw: 1,
      expectedPack: true,
      expectedPublint: 1,
      indexSource: "import '@example/dep';\n",
      name: 'allows publint and attw boolean true to re-enable checks omitted by checks',
      tool: undefined,
    },
  ])(
    '$name',
    async ({
      entryOverrides,
      expectedAttw,
      expectedPack,
      expectedPublint,
      indexSource,
      tool,
    }) => {
      await withOutputPackage({ 'index.js': indexSource }, async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                ...entryOverrides,
                name: '@example/pkg',
                outDir: package_.outDir,
              },
            ]),
            ...(tool !== undefined && { tool }),
          }),
        ).resolves.toBe(true);
        expect(packageCheckMocks.packCalls).toEqual(
          expectedPack ? [package_.outDir] : [],
        );
        expect(packageCheckMocks.publintCalls).toHaveLength(expectedPublint);
        expect(packageCheckMocks.attwRuns).toBe(expectedAttw);
      });
    },
  );

  it('preserves deterministic publint -> attw -> boundary issue ordering when checks complete out of order', async () => {
    await withOutputPackage(
      { 'index.js': "import 'node:fs';\n" },
      async (package_) => {
        const issues: LiminaCheckIssue[] = [];
        packageCheckMocks.publintMessages = [
          { code: 'PUBLINT_SLOW_RULE', type: 'error' },
        ];
        packageCheckMocks.attwProblems = [
          {
            implementationFileName: 'index.js',
            kind: 'FalseCJS',
            typesFileName: 'index.d.ts',
          },
        ];
        const { publint } = await import('publint');
        const { checkPackage } = await import('@arethetypeswrong/core');
        const originalPublint = vi.mocked(publint).getMockImplementation()!;
        const originalAttw = vi.mocked(checkPackage).getMockImplementation()!;
        vi.mocked(publint).mockImplementationOnce(async (options) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return originalPublint(options);
        });
        vi.mocked(checkPackage).mockImplementationOnce(
          async (package__, options) => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return originalAttw(package__, options);
          },
        );

        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              { name: '@example/pkg', outDir: package_.outDir },
            ]),
            deferSnapshot: true,
            issues,
            report: { defer: true },
          }),
        ).resolves.toBe(false);

        expect(issues.map((issue) => issue.code)).toEqual([
          'LIMINA_PACKAGE_PUBLINT',
          'LIMINA_PACKAGE_ATTW',
          'LIMINA_PACKAGE_BOUNDARY',
        ]);
      },
    );
  });

  it('passes publint object config to publint', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                name: '@example/pkg',
                outDir: package_.outDir,
                publint: { level: 'error', strict: false },
              },
            ]),
            tool: 'publint',
          }),
        ).resolves.toBe(true);
        expect(packageCheckMocks.publintCalls[0]).toMatchObject({
          level: 'error',
          strict: false,
        });
      },
    );
  });

  it('keeps arbitrary publint rule codes and messages external to the Limina code', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        const issues: LiminaCheckIssue[] = [];
        packageCheckMocks.publintRenderedMessages.set(
          'EXPORTS_MODULE_SHOULD_PRECEDE_TYPES',
          'first rendered wording',
        );
        packageCheckMocks.publintRenderedMessages.set(
          'FUTURE_PUBLINT_RULE',
          'changed future wording',
        );
        packageCheckMocks.publintMessages = [
          { code: 'EXPORTS_MODULE_SHOULD_PRECEDE_TYPES', type: 'error' },
          { code: 'FUTURE_PUBLINT_RULE', type: 'error' },
        ];

        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              { name: '@example/pkg', outDir: package_.outDir },
            ]),
            deferSnapshot: true,
            issues,
            report: { defer: true },
            tool: 'publint',
          }),
        ).resolves.toBe(false);

        expect(issues).toHaveLength(2);
        expect(
          issues.map((issue) => ({
            code: issue.code,
            external: issue.external,
            packageManifestPath: issue.packageManifestPath,
            packageName: issue.packageName,
            task: issue.task,
          })),
        ).toEqual([
          {
            code: 'LIMINA_PACKAGE_PUBLINT',
            external: {
              code: 'EXPORTS_MODULE_SHOULD_PRECEDE_TYPES',
              message: 'first rendered wording',
              tool: 'publint',
            },
            packageManifestPath: 'output/package/package.json',
            packageName: '@example/pkg',
            task: 'package:check',
          },
          {
            code: 'LIMINA_PACKAGE_PUBLINT',
            external: {
              code: 'FUTURE_PUBLINT_RULE',
              message: 'changed future wording',
              tool: 'publint',
            },
            packageManifestPath: 'output/package/package.json',
            packageName: '@example/pkg',
            task: 'package:check',
          },
        ]);
      },
    );
  });

  it('keeps current and future ATTW rule codes in external.code', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        const issues: LiminaCheckIssue[] = [];
        packageCheckMocks.attwProblems = [
          {
            implementationFileName: 'index.js',
            kind: 'FalseCJS',
            typesFileName: 'index.d.ts',
          },
          { kind: 'FutureAttwRule' },
        ];

        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              { name: '@example/pkg', outDir: package_.outDir },
            ]),
            deferSnapshot: true,
            issues,
            report: { defer: true },
            tool: 'attw',
          }),
        ).resolves.toBe(false);

        expect(issues).toHaveLength(2);
        expect(
          issues.map((issue) => ({
            code: issue.code,
            externalCode: issue.external?.code,
            packageManifestPath: issue.packageManifestPath,
            packageName: issue.packageName,
            task: issue.task,
          })),
        ).toEqual([
          {
            code: 'LIMINA_PACKAGE_ATTW',
            externalCode: 'false-cjs',
            packageManifestPath: 'output/package/package.json',
            packageName: '@example/pkg',
            task: 'package:check',
          },
          {
            code: 'LIMINA_PACKAGE_ATTW',
            externalCode: 'FutureAttwRule',
            packageManifestPath: 'output/package/package.json',
            packageName: '@example/pkg',
            task: 'package:check',
          },
        ]);
      },
    );
  });

  it('passes attw object config to checkPackage and ignores configured rules', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        packageCheckMocks.attwProblems = [
          {
            implementationFileName: 'index.js',
            kind: 'FalseCJS',
            typesFileName: 'index.d.ts',
          },
        ];
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                attw: {
                  entrypoints: ['.'],
                  entrypointsLegacy: true,
                  excludeEntrypoints: ['./internal'],
                  ignoreRules: ['false-cjs'],
                  includeEntrypoints: ['./feature'],
                  profile: 'strict',
                },
                name: '@example/pkg',
                outDir: package_.outDir,
              },
            ]),
            tool: 'attw',
          }),
        ).resolves.toBe(true);
        expect(packageCheckMocks.attwCheckOptions[0]).toEqual({
          entrypoints: ['.'],
          entrypointsLegacy: true,
          excludeEntrypoints: ['./internal'],
          includeEntrypoints: ['./feature'],
        });
      },
    );
  });

  it('treats attw problems as warnings when attw.level is warn', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        packageCheckMocks.attwProblems = [
          { entrypoint: '.', kind: 'NoResolution', resolutionKind: 'node10' },
        ];
        await expect(
          runPackageCheck({
            config: createConfig(package_.rootDir, [
              {
                attw: { level: 'warn', profile: 'strict' },
                name: '@example/pkg',
                outDir: package_.outDir,
              },
            ]),
            tool: 'attw',
          }),
        ).resolves.toBe(true);
      },
    );
  });

  it('prints the filtered checks in the package check plan', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withOutputPackage(
        { 'index.js': "import 'node:fs';\n" },
        async (package_) => {
          await expect(
            runPackageCheck({
              config: createConfig(package_.rootDir, [
                { name: '@example/pkg', outDir: package_.outDir },
              ]),
              tool: 'publint',
            }),
          ).resolves.toBe(true);
          const output = logSpy.mock.calls
            .map((call) => call.map(String).join(' '))
            .join('\n');
          expect(output).toContain('Package check plan:');
          expect(output).toContain('outDir: output/package');
          expect(output).toContain('checks: publint');
        },
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('applies the default and overridden ATTW profile', async () => {
    await withOutputPackage(
      { 'index.js': 'export const value = 1;\n' },
      async (package_) => {
        packageCheckMocks.attwProblems = [
          {
            entrypoint: '.',
            kind: 'NoResolution',
            resolutionKind: 'node16-cjs',
          },
        ];
        const config = createConfig(package_.rootDir, [
          { outDir: package_.outDir, name: '@example/pkg' },
        ]);
        await expect(runPackageCheck({ config, tool: 'attw' })).resolves.toBe(
          true,
        );
        await expect(
          runPackageCheck({ attwProfile: 'strict', config, tool: 'attw' }),
        ).resolves.toBe(false);
      },
    );
  });

  it.each([
    { ignored: [] as string[], profile: 'strict' as const },
    { ignored: ['node10'] as string[], profile: 'node16' as const },
    {
      ignored: ['node10', 'node16-cjs'] as string[],
      profile: 'esm-only' as const,
    },
  ])(
    'filters the complete ATTW resolution matrix for $profile',
    async ({ ignored, profile }) => {
      await withOutputPackage(
        { 'index.js': 'export const value = 1;\n' },
        async (package_) => {
          for (const resolutionKind of [
            'node10',
            'node16-cjs',
            'node16-esm',
            'bundler',
            'future-resolution',
          ]) {
            packageCheckMocks.attwProblems = [
              { entrypoint: '.', kind: 'NoResolution', resolutionKind },
            ];
            await expect(
              runPackageCheck({
                config: createConfig(package_.rootDir, [
                  {
                    attw: { profile },
                    name: '@example/pkg',
                    outDir: package_.outDir,
                  },
                ]),
                tool: 'attw',
              }),
            ).resolves.toBe(ignored.includes(resolutionKind));
          }
        },
      );
    },
  );

  it.each([
    {
      loaderName: 'loadPublintPeer',
      packageName: 'publint',
      tool: 'publint' as const,
    },
    {
      loaderName: 'loadAttwPeer',
      packageName: '@arethetypeswrong/core',
      tool: 'attw' as const,
    },
  ])(
    'skips a missing $tool peer only when $tool is enabled',
    async ({ loaderName, packageName, tool }) => {
      await withOutputPackage(
        { 'index.js': "import '@example/dep';\n" },
        async (package_) => {
          let stats: LiminaCheckRunTaskStats | undefined;
          try {
            vi.resetModules();
            vi.doMock('../package-check/peer-tools', async () => {
              const actual = await vi.importActual<
                typeof import('../package-check/peer-tools')
              >('../package-check/peer-tools');
              const { LiminaOptionalToolMissingError } = await import(
                '../execution/tools'
              );
              return {
                ...actual,
                [loaderName]: async () => {
                  throw new LiminaOptionalToolMissingError({
                    command: 'package check',
                    packageName,
                    toolName: tool,
                    error: new Error('fixture package is absent'),
                  });
                },
              };
            });

            const { isRunPackageCheck: runPackageCheckWithMissingPeer } =
              await import('../commands/package');

            await expect(
              runPackageCheckWithMissingPeer({
                config: createConfig(package_.rootDir, [
                  {
                    checks: ['boundary'],
                    name: '@example/pkg',
                    outDir: package_.outDir,
                  },
                ]),
              }),
            ).resolves.toBe(true);

            await expect(
              runPackageCheckWithMissingPeer({
                config: createConfig(package_.rootDir, [
                  { name: '@example/pkg', outDir: package_.outDir },
                ]),
                onStats: (nextStats) => {
                  stats = nextStats;
                },
                tool,
              }),
            ).resolves.toBe(true);

            expect(stats?.items?.[0]).toMatchObject({
              checksPassed: 0,
              checksTotal: 0,
              issues: 0,
              status: 'skipped',
            });
          } finally {
            vi.doUnmock('../package-check/peer-tools');
            vi.resetModules();
          }
        },
      );
    },
  );
});
