import {
  access,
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
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../commands/init';
import { resolveInitWorkspace } from '../commands/init/workspace';
import { LiminaFlowReporter } from '../flow';
import { InitLogger } from '../logger';
import {
  createFixturePathResolver,
  toPortablePath,
  toPortablePaths,
} from './helpers/path';

const confirmMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const liminaPackageManifestPath = fileURLToPath(
  new URL('../../package.json', import.meta.url),
);
const releasedTypeScriptPeerRange = '>=5.4.0 <5.10.0 || >=6.0.0 <6.1.0';

vi.mock('@clack/prompts', () => ({
  confirm: confirmMock,
  isCancel: (value: unknown) => value === 'cancel',
}));

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
  spawn: spawnMock,
}));

const EMPTY_PNPM_WORKSPACE = 'packages: []\n';
const PACKAGES_PNPM_WORKSPACE = 'packages:\n  - packages/*\n';

const DEFAULT_LIMINA_CONFIG = `import { defineConfig } from 'limina';

export default defineConfig({});
`;

const compilerOptions = {
  module: 'ESNext',
  moduleResolution: 'bundler',
  target: 'ES2023',
  types: [],
};

const ROOT_MODULE_MANIFEST = stringifyConfig({
  name: 'root',
  private: true,
  type: 'module',
});

const CONFIGURED_ROOT_MANIFEST = stringifyConfig({
  devDependencies: {
    limina: '^1.0.0',
    typescript: '^5.9.0',
  },
  name: 'root',
  private: true,
  scripts: {
    'limina:build': 'limina checker build',
  },
  type: 'module',
});

interface InitFixture {
  exists: (relativePath: string) => Promise<boolean>;
  join: (...segments: string[]) => string;
  path: (...segments: string[]) => string;
  readJson: <T>(relativePath: string) => Promise<T>;
  readText: (relativePath: string) => Promise<string>;
  rootDir: string;
}

type RunInitOptions = Omit<
  Parameters<typeof runInit>[0],
  'clearScreen' | 'cwd'
>;

function stringifyConfig(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function typecheckConfig(include: string[]): string {
  return stringifyConfig({ compilerOptions, include });
}

function createConfiguredWorkspaceFiles(
  extraFiles: Record<string, string> = {},
): Record<string, string> {
  return {
    'package.json': CONFIGURED_ROOT_MANIFEST,
    'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
    ...extraFiles,
  };
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await readFile(filePath, 'utf8')) as T;
}

async function readLiminaPackageVersion(): Promise<string> {
  const manifest = await readJson<{ version: string }>(
    liminaPackageManifestPath,
  );

  return manifest.version;
}

async function readLiminaTypeScriptPeerRange(): Promise<string | undefined> {
  const manifest = await readJson<{
    peerDependencies?: Record<string, string>;
  }>(liminaPackageManifestPath);

  return manifest.peerDependencies?.typescript;
}

async function isFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function withTemporaryDirectory<T>(
  prefix: string,
  run: (rootDirectory: string) => Promise<T>,
): Promise<T> {
  const temporaryPath = await mkdtemp(path.join(tmpdir(), prefix));
  const rootDirectory = await realpath(temporaryPath);
  try {
    return await run(rootDirectory);
  } finally {
    await rm(rootDirectory, { force: true, recursive: true });
  }
}

async function withFixture<T>(
  files: Record<string, string>,
  run: (fixture: InitFixture) => Promise<T>,
  options?: { tty?: boolean },
): Promise<T> {
  return withTemporaryDirectory('limina-init-', async (rootDirectory) => {
    for (const [relativePath, text] of Object.entries(files)) {
      await writeText(path.join(rootDirectory, relativePath), text);
    }
    const restoreTty =
      options?.tty === undefined ? undefined : setTty(options.tty);
    const join = (...segments: string[]) =>
      path.join(rootDirectory, ...segments);

    try {
      return await run({
        exists: (relativePath) => isFileExists(join(relativePath)),
        join,
        path: createFixturePathResolver(rootDirectory),
        readJson: <TResult>(relativePath: string) =>
          readJson<TResult>(join(relativePath)),
        readText: (relativePath) => readFile(join(relativePath), 'utf8'),
        rootDir: rootDirectory,
      });
    } finally {
      restoreTty?.();
    }
  });
}

function runInitYes(cwd: string, options: RunInitOptions = {}) {
  return runInit({ clearScreen: false, cwd, yes: true, ...options });
}

function runInitInteractive(cwd: string, options: RunInitOptions = {}) {
  return runInit({ clearScreen: false, cwd, ...options });
}

function mockPnpmListResult(): void {
  execFileMock.mockImplementation(
    (
      _command: string,
      arguments_: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      const isPnpmListCommand =
        arguments_.slice(-5).join('\0') ===
        'recursive\0list\0--depth\0-1\0--json';

      if (isPnpmListCommand) {
        callback(null, '[]');
        return {};
      }

      callback(new Error('unexpected command'), '');
      return {};
    },
  );
}

function mockSkillSpawnResult(
  outcome:
    | { code: number | null; signal?: NodeJS.Signals | null }
    | { error: Error } = { code: 0 },
): void {
  spawnMock.mockImplementation(() => {
    const listeners = new Map<string, (...arguments_: unknown[]) => void>();
    const child = {
      kill: vi.fn(),
      once(event: string, listener: (...arguments_: unknown[]) => void) {
        listeners.set(event, listener);
        return child;
      },
    };
    queueMicrotask(() => {
      if ('error' in outcome) {
        listeners.get('error')?.(outcome.error);
        return;
      }

      listeners.get('close')?.(outcome.code, outcome.signal ?? null);
    });
    return child;
  });
}

function findSkillInstallCall():
  | [command: string, args: string[], options: { cwd?: string; stdio?: string }]
  | undefined {
  return spawnMock.mock.calls[0] as
    | [
        command: string,
        args: string[],
        options: { cwd?: string; stdio?: string },
      ]
    | undefined;
}

function setTty(isValue: boolean): () => void {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(
    process.stdin,
    'isTTY',
  );
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(
    process.stdout,
    'isTTY',
  );

  Object.defineProperty(process.stdin, 'isTTY', {
    configurable: true,
    value: isValue,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    configurable: true,
    value: isValue,
  });

  return () => {
    if (stdinDescriptor) {
      Object.defineProperty(process.stdin, 'isTTY', stdinDescriptor);
    } else {
      delete (process.stdin as Partial<typeof process.stdin>).isTTY;
    }
    if (stdoutDescriptor) {
      Object.defineProperty(process.stdout, 'isTTY', stdoutDescriptor);
    } else {
      delete (process.stdout as Partial<typeof process.stdout>).isTTY;
    }
  };
}

function createBufferedFlow(): {
  chunks: string[];
  flow: LiminaFlowReporter;
} {
  const chunks: string[] = [];

  return {
    chunks,
    flow: new LiminaFlowReporter({
      env: { CI: 'true' },
      output: {
        write: (message) => {
          chunks.push(message);
        },
      },
      stdout: { isTTY: false },
    }),
  };
}

function createWorkspaceFixture(): Record<string, string> {
  return {
    'package.json': ROOT_MODULE_MANIFEST,
    'packages/bar/bar.ts': 'export const sayHello = () => "hello";\n',
    'packages/bar/package.json': stringifyConfig({
      exports: {
        '.': './bar.ts',
        './package.json': './package.json',
        './tools': './scripts/index.ts',
      },
      name: 'bar',
      type: 'module',
    }),
    'packages/bar/scripts/index.ts':
      'export const doSomething = () => "tools";\n',
    'packages/bar/scripts/tsconfig.tools.json': typecheckConfig(['index.ts']),
    'packages/bar/tsconfig.json': typecheckConfig(['bar.ts']),
    'packages/empty/package.json': stringifyConfig({
      name: 'empty',
      type: 'module',
    }),
    'packages/foo/foo.ts':
      "import { sayHello } from 'bar';\nimport { helper } from './helper';\nimport { internal } from '#internal';\nimport { self } from './self';\nexport const value = `${sayHello()}-${helper}-${internal}-${self}`;\n",
    'packages/foo/helper.ts': 'export const helper = "helper";\n',
    'packages/foo/internal.ts': 'export const internal = "internal";\n',
    'packages/foo/package.json': stringifyConfig({
      dependencies: { bar: 'workspace:*' },
      imports: { '#internal': './internal.ts' },
      name: 'foo',
      type: 'module',
    }),
    'packages/foo/self.ts': 'export const self = "self";\n',
    'packages/foo/tsconfig.helpers.json': typecheckConfig([
      'helper.ts',
      'internal.ts',
    ]),
    'packages/foo/tsconfig.lib.json': typecheckConfig(['foo.ts', 'self.ts']),
    'packages/foo2/foo2.ts':
      "import { doSomething } from 'bar/tools';\nexport const value = doSomething();\n",
    'packages/foo2/package.json': stringifyConfig({
      dependencies: { bar: 'workspace:*' },
      name: 'foo2',
      type: 'module',
    }),
    'packages/foo2/tsconfig.lib.json': typecheckConfig(['foo2.ts']),
    'pnpm-workspace.yaml': PACKAGES_PNPM_WORKSPACE,
  };
}

describe('runInit', () => {
  beforeEach(() => {
    confirmMock.mockReset();
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockPnpmListResult();
    mockSkillSpawnResult();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['npm', 'yarn', 'bun'])(
    'prompts with the resolved %s identity',
    async (manager) => {
      await withFixture(
        {
          'package.json': stringifyConfig({
            packageManager: `${manager}@1`,
            workspaces: [],
          }),
        },
        async (fixture) => {
          confirmMock.mockResolvedValue(true);
          await resolveInitWorkspace({ cwd: fixture.rootDir, prompt: {} });
          expect(confirmMock).toHaveBeenCalledWith(
            expect.objectContaining({
              message: expect.stringContaining('Use workspace'),
            }),
          );
        },
        { tty: true },
      );
    },
  );

  it.each([
    ['npm', 'npm run limina:build', 'npx limina check', 'npx --yes'],
    ['yarn', 'yarn limina:build', 'yarn limina check', 'npx --yes'],
    ['bun', 'bun run limina:build', 'bunx limina check', 'bunx'],
  ])(
    'initializes %s at the resolved root with manager-specific commands',
    async (manager, buildCommand, checkCommand, dlxRunner) => {
      const version = await readLiminaPackageVersion();
      await withFixture(
        {
          'package.json': stringifyConfig({
            name: 'root',
            packageManager: `${manager}@1`,
            private: true,
            workspaces: ['packages/*'],
          }),
          'packages/a/package.json': '{}',
        },
        async (fixture) => {
          confirmMock.mockResolvedValue(true);
          const result = await runInitYes(fixture.rootDir);
          expect(result).toMatchObject({
            buildCommand,
            checkCommand,
            installCommand: `${manager} install`,
            migrationPreviewCommand: `${dlxRunner} limina-migrate@${version} --dry-run --yes`,
            packageManager: manager,
            workspacePackageCount: 1,
          });
          expect(result.rootDir).toBe(toPortablePath(fixture.rootDir));
          expect(await fixture.exists('limina.config.mts')).toBe(true);
          expect(await fixture.exists('packages/a/limina.config.mts')).toBe(
            false,
          );
        },
      );
    },
  );

  it.each<{
    error: RegExp;
    locks: string[];
    manager?: string;
    pnpm: boolean;
  }>([
    {
      error: /Ambiguous/u,
      locks: ['yarn.lock', 'bun.lock'],
      pnpm: false,
    },
    { error: /Unsupported/u, locks: [], manager: 'deno@2', pnpm: false },
    { error: /Conflicting/u, locks: [], manager: 'npm@1', pnpm: true },
  ])(
    'resolves manager failure before any init mutation: $error',
    async ({ error, locks, manager, pnpm }) => {
      const manifest = stringifyConfig({
        workspaces: [],
        ...(manager && { packageManager: manager }),
      });
      await withFixture(
        {
          '.gitignore': '# original\n',
          'package.json': manifest,
          ...Object.fromEntries(locks.map((file) => [file, ''])),
          ...(pnpm && { 'pnpm-workspace.yaml': 'packages: []' }),
        },
        async (fixture) => {
          await expect(runInitYes(fixture.rootDir)).rejects.toThrow(error);
          expect(await fixture.readText('package.json')).toBe(manifest);
          expect(await fixture.readText('.gitignore')).toBe('# original\n');
          expect(await fixture.exists('limina.config.mts')).toBe(false);
        },
      );
    },
  );

  it('declares the released TypeScript peer range', async () => {
    await expect(readLiminaTypeScriptPeerRange()).resolves.toBe(
      releasedTypeScriptPeerRange,
    );
  });

  it('initializes a single package without manager metadata', async () => {
    const version = await readLiminaPackageVersion();
    await withFixture({ 'package.json': '{}\n' }, async (fixture) => {
      await expect(runInitYes(fixture.rootDir)).resolves.toMatchObject({
        buildCommand: 'limina checker build',
        checkCommand: 'limina check',
        installCommand: undefined,
        migrationPreviewCommand: `npx --yes limina-migrate@${version} --dry-run --yes`,
        packageManager: undefined,
      });
    });
  });

  it('reports config coverage, check handoff, and limina-migrate preview guidance', async () => {
    const version = await readLiminaPackageVersion();

    await withFixture(
      {
        'package.json': ROOT_MODULE_MANIFEST,
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const success = vi
          .spyOn(InitLogger, 'success')
          .mockImplementation(() => {});
        const info = vi.spyOn(InitLogger, 'info').mockImplementation(() => {});
        await runInitYes(fixture.rootDir);

        expect(success).toHaveBeenCalledWith(
          'init updated 3 files (limina.config.mts, .gitignore, package.json) for 0 workspace packages.',
          expect.anything(),
        );
        const messages = info.mock.calls.map(([message]) => message);
        expect(messages).toContain(
          'skill install skipped; run pnpm dlx skills add senaoxi/limina --skill limina to install it.',
        );
        expect(messages).toContain(
          'deps: Limina dependencies were added to devDependencies.',
        );
        expect(messages).toContain(
          "config: limina.config.mts enters default scope.source; cover it in an appropriate tsconfig or exclude it via scope.source.exclude (['...', 'limina.config.mts']).",
        );
        expect(messages).toContain(
          'next: pnpm install && pnpm exec limina check (or pnpm limina:build for internal declarations)',
        );
        expect(messages).toContain(
          `migration: after pnpm install, if existing source tsconfigs declare project references, preview first with pnpm dlx limina-migrate@${version} --dry-run --yes.`,
        );
        expect(messages.join('\n')).not.toContain('npx limina migration');
      },
    );

    await withFixture(
      {
        'package.json': CONFIGURED_ROOT_MANIFEST,
      },
      async (fixture) => {
        vi.restoreAllMocks();
        const success = vi
          .spyOn(InitLogger, 'success')
          .mockImplementation(() => {});
        const info = vi.spyOn(InitLogger, 'info').mockImplementation(() => {});
        await runInitYes(fixture.rootDir);

        expect(success).toHaveBeenCalledWith(
          'init updated 2 files (limina.config.mts, .gitignore) for 0 workspace packages.',
          expect.anything(),
        );
        const messages = info.mock.calls.map(([message]) => message);
        expect(messages).toContain(
          'next: run limina check (or the limina:build script for internal declarations).',
        );
        expect(messages).toContain(
          `migration: if existing source tsconfigs declare project references, preview first with npx --yes limina-migrate@${version} --dry-run --yes.`,
        );
        expect(messages.join('\n')).not.toContain('install dependencies');
        expect(messages.join('\n')).not.toContain('deps:');
      },
    );
  });

  it('bootstraps at cwd only when no manifest exists and never creates workspace syntax', async () => {
    await withFixture({}, async (fixture) => {
      await runInitYes(fixture.rootDir);
      const manifest =
        await fixture.readJson<Record<string, unknown>>('package.json');
      expect(manifest).not.toHaveProperty('workspaces');
      expect(manifest).not.toHaveProperty('packageManager');
      expect(await fixture.exists('limina.config.mts')).toBe(true);
      expect(await fixture.exists('pnpm-workspace.yaml')).toBe(false);
    });
  });

  it('fails the nearest invalid manifest without initializing an ancestor', async () => {
    await withFixture(
      {
        'child/package.json': '[]',
        'package.json': '{}',
        'pnpm-workspace.yaml': 'packages: [child]',
      },
      async (fixture) => {
        await expect(runInitYes(fixture.join('child'))).rejects.toThrow(
          'Invalid package.json object',
        );
        expect(await fixture.exists('limina.config.mts')).toBe(false);
        expect(await fixture.exists('child/limina.config.mts')).toBe(false);
      },
    );
  });

  it('allows generated graph tsconfig names during init', async () => {
    await withFixture(
      {
        'package.json': stringifyConfig({ name: 'root' }),
        'pnpm-workspace.yaml': PACKAGES_PNPM_WORKSPACE,
        'tsconfig.build.json': stringifyConfig({ files: [], references: [] }),
      },
      async (fixture) => {
        await expect(runInitYes(fixture.rootDir)).resolves.toMatchObject({
          rootDir: toPortablePath(fixture.rootDir),
        });
        expect(await fixture.exists('tsconfig.build.json')).toBe(true);
        const configText = await fixture.readText('limina.config.mts');
        expect(configText).toBe(DEFAULT_LIMINA_CONFIG);
      },
    );
  });

  it('does not preflight workspace import coverage during init', async () => {
    await withFixture(
      {
        'package.json': stringifyConfig({ name: 'root' }),
        'packages/app/app.ts':
          "import { value } from 'dep';\nexport { value };\n",
        'packages/app/package.json': stringifyConfig({
          dependencies: { dep: 'workspace:*' },
          name: 'app',
        }),
        'packages/app/tsconfig.json': typecheckConfig(['app.ts']),
        'packages/dep/dist/index.d.ts': 'export declare const value: number;\n',
        'packages/dep/package.json': stringifyConfig({
          exports: { '.': './dist/index.d.ts' },
          name: 'dep',
        }),
        'packages/dep/src/index.ts': 'export const value = 1;\n',
        'packages/dep/tsconfig.json': typecheckConfig(['src/index.ts']),
        'pnpm-workspace.yaml': PACKAGES_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const result = await runInitYes(fixture.rootDir);

        const expectedWrittenFiles = expect.arrayContaining([
          fixture.path('limina.config.mts'),
          fixture.path('.gitignore'),
          fixture.path('package.json'),
        ]);
        expect(toPortablePaths(result.writtenFiles)).toEqual(
          expectedWrittenFiles,
        );
      },
    );
  });

  it.each<{ files: Record<string, string>; name: string }>([
    {
      files: {
        'src/index.ts': 'export const value = 1;\n',
        'tsconfig.json': stringifyConfig({
          compilerOptions,
          include: ['src/**/*.ts'],
          references: [{ path: './packages/app' }],
        }),
      },
      name: 'referenced tsconfig inputs',
    },
    {
      files: {
        'tsconfig.lib.json': stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.json' }],
        }),
      },
      name: 'scoped aggregator tsconfig files',
    },
  ])('allows $name during init', async ({ files }) => {
    await withFixture(
      {
        'package.json': stringifyConfig({ name: 'root' }),
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
        ...files,
      },
      async (fixture) => {
        await expect(runInitYes(fixture.rootDir)).resolves.toMatchObject({
          buildCommand: 'pnpm limina:build',
        });
      },
    );
  });

  it('creates a root package.json when the workspace root has none', async () => {
    await withFixture(
      {
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
        'src/index.ts': 'export const value = 1;\n',
        'tsconfig.json': typecheckConfig(['src/**/*.ts']),
      },
      async (fixture) => {
        await runInitYes(fixture.rootDir);

        const rootManifest = await fixture.readJson<{
          devDependencies?: Record<string, string>;
          private?: boolean;
          scripts?: Record<string, string>;
          type?: string;
        }>('package.json');

        expect(rootManifest).toMatchObject({
          private: true,
          scripts: { 'limina:build': 'limina checker build' },
          type: 'module',
        });
        expect(rootManifest.devDependencies?.limina).toMatch(/^\^/u);
        expect(rootManifest.devDependencies?.typescript).toBe(
          await readLiminaTypeScriptPeerRange(),
        );
      },
    );
  });

  it('adds missing minimum dependencies without changing existing ranges', async () => {
    await withFixture(
      {
        'package.json': stringifyConfig({
          dependencies: { limina: 'workspace:*' },
          name: 'root',
          private: true,
          scripts: { 'limina:build': 'limina checker build' },
          type: 'module',
        }),
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const result = await runInitYes(fixture.rootDir);
        const rootManifest = await fixture.readJson<{
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        }>('package.json');

        expect(result.installRequired).toBe(true);
        expect(rootManifest.dependencies?.limina).toBe('workspace:*');
        expect(rootManifest.devDependencies?.limina).toBeUndefined();
        expect(rootManifest.devDependencies?.typescript).toBe(
          await readLiminaTypeScriptPeerRange(),
        );
      },
    );
  });

  it('does not rewrite package.json when scripts and dependencies already match', async () => {
    await withFixture(
      {
        'package.json': stringifyConfig({
          dependencies: { limina: 'workspace:*' },
          name: 'root',
          peerDependencies: { typescript: '^5.8.0' },
          private: true,
          scripts: { 'limina:build': 'limina checker build' },
          type: 'module',
        }),
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const result = await runInitYes(fixture.rootDir);
        const rootManifest = await fixture.readJson<{
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
        }>('package.json');

        expect(result.installRequired).toBe(false);
        expect(toPortablePaths(result.writtenFiles)).not.toContain(
          fixture.path('package.json'),
        );
        expect(rootManifest.dependencies?.limina).toBe('workspace:*');
        expect(rootManifest.peerDependencies?.typescript).toBe('^5.8.0');
        expect(rootManifest.devDependencies).toBeUndefined();
      },
    );
  });

  it('writes config and gitignore without a root build aggregator', async () => {
    await withFixture(
      {
        'package.json': ROOT_MODULE_MANIFEST,
        'packages/app/index.ts': 'export const value = 1;\n',
        'packages/app/package.json': stringifyConfig({
          name: 'app',
          type: 'module',
        }),
        'packages/app/tsconfig.json': typecheckConfig(['index.ts']),
        'pnpm-workspace.yaml': PACKAGES_PNPM_WORKSPACE,
        'scripts/build.ts': 'export const build = () => undefined;\n',
        'src/index.ts': 'export const root = 1;\n',
        'tsconfig.json': typecheckConfig(['src/**/*.ts']),
        'tsconfig.tools.json': typecheckConfig(['scripts/**/*.ts']),
      },
      async (fixture) => {
        await runInitYes(fixture.rootDir);

        expect(await fixture.exists('tsconfig.build.json')).toBe(false);
        expect(await fixture.exists('packages/app/tsconfig.build.json')).toBe(
          false,
        );
        const configText = await fixture.readText('limina.config.mts');
        expect(configText).toBe(DEFAULT_LIMINA_CONFIG);
        expect(configText).not.toContain('include:');
        expect(await fixture.readText('.gitignore')).toContain('.limina/');
      },
    );
  }, 30_000);

  it('writes config, gitignore, and root script without source-level graph configs', async () => {
    await withFixture(createWorkspaceFixture(), async (fixture) => {
      const result = await runInitYes(fixture.rootDir);

      expect(result.installRequired).toBe(true);
      expect(await fixture.exists('packages/foo/tsconfig.lib.dts.json')).toBe(
        false,
      );
      expect(await fixture.exists('packages/foo2/tsconfig.lib.dts.json')).toBe(
        false,
      );
      expect(await fixture.exists('packages/bar/tsconfig.build.json')).toBe(
        false,
      );
      await expect(
        fixture.exists('packages/empty/tsconfig.build.json'),
      ).resolves.toBe(false);

      const configText = await fixture.readText('limina.config.mts');
      expect(configText).toBe(DEFAULT_LIMINA_CONFIG);
      expect(configText).not.toContain('include:');
      expect(configText).not.toContain('entry:');
      expect(await fixture.readText('.gitignore')).toContain('.limina/');

      const rootManifest = await fixture.readJson<{
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      }>('package.json');

      expect(rootManifest.scripts?.['limina:build']).toBe(
        'limina checker build',
      );
      expect(rootManifest.devDependencies?.limina).toMatch(/^\^/u);
      expect(rootManifest.devDependencies?.typescript).toBe(
        await readLiminaTypeScriptPeerRange(),
      );
    });
  }, 30_000);

  it('is idempotent when generated files already match', async () => {
    await withFixture(
      createConfiguredWorkspaceFiles({
        '.gitignore': '.limina/\n',
        'limina.config.mts': DEFAULT_LIMINA_CONFIG,
      }),
      async (fixture) => {
        const success = vi
          .spyOn(InitLogger, 'success')
          .mockImplementation(() => {});
        const result = await runInitYes(fixture.rootDir);

        expect(result.writtenFiles).toEqual([]);
        expect(result.removedPaths).toEqual([]);
        expect(result.skillInstallStatus).toBe('skipped');
        expect(findSkillInstallCall()).toBeUndefined();
        expect(success).toHaveBeenCalledWith(
          'init completed (no files changed) for 0 workspace packages.',
          expect.anything(),
        );
      },
    );
  });

  it('reports init flow steps with skipped reasons', async () => {
    await withFixture(
      createConfiguredWorkspaceFiles({
        '.gitignore': '.limina/\n',
        'limina.config.mts': DEFAULT_LIMINA_CONFIG,
      }),
      async (fixture) => {
        const { chunks, flow } = createBufferedFlow();
        await runInitYes(fixture.rootDir, { flow });

        const output = chunks.join('');
        expect(output).toMatch(
          / {2}\[pass\] governance root confirmed: .+ \((?:<?\d+ms|\d+\.\d+s)\)\n/u,
        );
        for (const expectedLine of [
          '  [start] resolve governance root\n',
          '  [skip] root .limina (skipped: not present)\n',
          '  [skip] limina.config.mts (skipped: already up to date)\n',
          '  [skip] .gitignore (skipped: .limina/ already ignored)\n',
          '  [skip] package.json (skipped: script and dependencies already present)\n',
          '  [skip] limina skill (skipped: --yes; run pnpm dlx skills add senaoxi/limina --skill limina)\n',
        ]) {
          expect(output).toContain(expectedLine);
        }
      },
    );
  });

  it('removes only the root .limina directory without generating graph files', async () => {
    await withFixture(
      {
        '.limina/manifest.json': '{}\n',
        'package.json': ROOT_MODULE_MANIFEST,
        'packages/pkg/.limina/manifest.json': '{}\n',
        'packages/pkg/package.json': stringifyConfig({ name: 'pkg' }),
        'pnpm-workspace.yaml': PACKAGES_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const result = await runInitYes(fixture.rootDir);

        expect(toPortablePaths(result.removedPaths)).toEqual([
          fixture.path('.limina'),
        ]);
        await expect(fixture.exists('.limina/manifest.json')).resolves.toBe(
          false,
        );
        await expect(fixture.exists('.limina/tsconfig')).resolves.toBe(false);
        await expect(
          fixture.exists('packages/pkg/.limina/manifest.json'),
        ).resolves.toBe(true);
        await expect(fixture.readText('limina.config.mts')).resolves.toContain(
          'defineConfig',
        );
        await expect(fixture.readText('.gitignore')).resolves.toContain(
          '.limina/',
        );
        const rootManifest = await fixture.readJson<{
          scripts?: Record<string, string>;
        }>('package.json');
        expect(rootManifest.scripts?.['limina:build']).toBe(
          'limina checker build',
        );
      },
    );
  });

  it('refuses to clean a symlinked .limina namespace', async () => {
    await withFixture(
      {
        'package.json': ROOT_MODULE_MANIFEST,
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
      },
      async (fixture) => {
        await withTemporaryDirectory(
          'limina-init-external-',
          async (externalRoot) => {
            const externalMarker = path.join(externalRoot, 'keep.txt');
            await writeFile(externalMarker, 'keep\n');
            await symlink(externalRoot, fixture.join('.limina'), 'dir');

            await expect(runInitYes(fixture.rootDir)).rejects.toThrow(
              /crosses a symbolic link/u,
            );
            expect(await readFile(externalMarker, 'utf8')).toBe('keep\n');
          },
        );
      },
    );
  });

  it('rejects a nested .limina link before deleting or updating any init target', async () => {
    await withFixture(
      {
        '.limina/keep.txt': 'root artifact bytes\n',
        'package.json': ROOT_MODULE_MANIFEST,
        'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
      },
      async (fixture) => {
        const externalMarker = fixture.join('external/marker.txt');
        await writeText(externalMarker, 'external marker bytes\n');
        await symlink(
          fixture.join('external'),
          fixture.join('.limina/nested-link'),
          'dir',
        );

        await expect(runInitYes(fixture.rootDir)).rejects.toThrow(
          /symbolic link or junction/u,
        );
        await expect(fixture.readText('.limina/keep.txt')).resolves.toBe(
          'root artifact bytes\n',
        );
        await expect(fixture.readText('package.json')).resolves.toBe(
          ROOT_MODULE_MANIFEST,
        );
        await expect(fixture.exists('limina.config.mts')).resolves.toBe(false);
        await expect(fixture.exists('.gitignore')).resolves.toBe(false);
        await expect(readFile(externalMarker, 'utf8')).resolves.toBe(
          'external marker bytes\n',
        );
      },
    );
  });

  it.each(['limina.config.mts', '.gitignore', 'package.json'])(
    'rejects a final %s symlink before deleting .limina or updating sibling files',
    async (unsafeFileName) => {
      await withFixture(
        {
          '.limina/keep.txt': 'root artifact bytes\n',
          ...(unsafeFileName !== 'package.json' && {
            'package.json': ROOT_MODULE_MANIFEST,
          }),
          'pnpm-workspace.yaml': EMPTY_PNPM_WORKSPACE,
        },
        async (fixture) => {
          const externalTarget = fixture.join(
            `external/${unsafeFileName.replaceAll('/', '-')}`,
          );
          const externalContent =
            unsafeFileName === 'package.json'
              ? ROOT_MODULE_MANIFEST
              : 'external marker bytes\n';
          await writeText(externalTarget, externalContent);
          await symlink(externalTarget, fixture.join(unsafeFileName));

          await expect(runInitYes(fixture.rootDir)).rejects.toThrow(
            /symbolic link or junction/u,
          );
          await expect(readFile(externalTarget, 'utf8')).resolves.toBe(
            externalContent,
          );
          await expect(fixture.readText('.limina/keep.txt')).resolves.toBe(
            'root artifact bytes\n',
          );
          if (unsafeFileName !== 'limina.config.mts') {
            await expect(fixture.exists('limina.config.mts')).resolves.toBe(
              false,
            );
          }
        },
      );
    },
  );

  it('continues init through a symlinked workspace root', async () => {
    await withTemporaryDirectory(
      'limina-init-symlinked-root-',
      async (container) => {
        const physicalRoot = path.join(container, 'workspace');
        const logicalRoot = path.join(container, 'workspace-link');
        await writeText(
          path.join(physicalRoot, 'package.json'),
          ROOT_MODULE_MANIFEST,
        );
        await writeText(
          path.join(physicalRoot, 'pnpm-workspace.yaml'),
          EMPTY_PNPM_WORKSPACE,
        );
        await symlink(physicalRoot, logicalRoot, 'dir');

        const result = await runInitYes(logicalRoot);

        expect(result.writtenFiles.length).toBeGreaterThan(0);
        await expect(
          readFile(path.join(physicalRoot, 'limina.config.mts'), 'utf8'),
        ).resolves.toContain('defineConfig');
        await expect(
          readFile(path.join(physicalRoot, '.gitignore'), 'utf8'),
        ).resolves.toContain('.limina/');
      },
    );
  });

  it.each<{
    expectedArgs: string[];
    expectedBin: string;
    files: Record<string, string>;
    label: string;
  }>([
    {
      expectedArgs: [
        'dlx',
        'skills',
        'add',
        'senaoxi/limina',
        '--skill',
        'limina',
      ],
      expectedBin: 'pnpm',
      files: createConfiguredWorkspaceFiles(),
      label: 'pnpm workspace',
    },
    {
      expectedArgs: ['skills', 'add', 'senaoxi/limina', '--skill', 'limina'],
      expectedBin: 'bunx',
      files: {
        'package.json': stringifyConfig({
          devDependencies: { limina: '^1.0.0', typescript: '^5.9.0' },
          name: 'root',
          packageManager: 'bun@1',
          private: true,
          scripts: { 'limina:build': 'limina checker build' },
          type: 'module',
          workspaces: [],
        }),
      },
      label: 'bun workspace',
    },
    {
      expectedArgs: [
        '--yes',
        'skills',
        'add',
        'senaoxi/limina',
        '--skill',
        'limina',
      ],
      expectedBin: 'npx',
      files: { 'package.json': CONFIGURED_ROOT_MANIFEST },
      label: 'single package without manager metadata',
    },
  ])(
    'installs the Limina skill with the matching runner for $label',
    async ({ expectedArgs, expectedBin, files }) => {
      await withFixture(
        files,
        async (fixture) => {
          confirmMock.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
          mockSkillSpawnResult();

          const result = await runInitInteractive(fixture.rootDir);
          const skillCall = findSkillInstallCall();

          expect(result.skillInstallStatus).toBe('installed');
          expect(skillCall?.[0]).toBe(expectedBin);
          expect(skillCall?.[1]).toEqual(expectedArgs);
          expect(skillCall?.[2].stdio).toBe('inherit');
          expect(toPortablePath(skillCall?.[2].cwd ?? '')).toBe(
            toPortablePath(fixture.rootDir),
          );
        },
        { tty: true },
      );
    },
  );

  it('does not install the Limina skill when the prompt is rejected', async () => {
    await withFixture(
      createConfiguredWorkspaceFiles(),
      async (fixture) => {
        confirmMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

        const result = await runInitInteractive(fixture.rootDir);

        expect(result.skillInstallStatus).toBe('skipped');
        expect(findSkillInstallCall()).toBeUndefined();
      },
      { tty: true },
    );
  });

  it.each<{
    label: string;
    outcome: { code: number | null } | { error: Error };
  }>([
    {
      label: 'spawn error',
      outcome: { error: new Error('network unavailable') },
    },
    { label: 'non-zero exit code', outcome: { code: 1 } },
  ])(
    'keeps init successful when Limina skill installation fails ($label)',
    async ({ outcome }) => {
      await withFixture(
        createConfiguredWorkspaceFiles(),
        async (fixture) => {
          const warn = vi
            .spyOn(InitLogger, 'warn')
            .mockImplementation(() => {});
          confirmMock.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
          mockSkillSpawnResult(outcome);

          const result = await runInitInteractive(fixture.rootDir);

          expect(result.skillInstallStatus).toBe('failed');
          expect(result.buildCommand).toBe('pnpm limina:build');
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('limina skill install failed'),
          );
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining(
              'retry: pnpm dlx skills add senaoxi/limina --skill limina',
            ),
          );
        },
        { tty: true },
      );
    },
  );
});
