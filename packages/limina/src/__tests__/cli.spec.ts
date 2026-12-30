import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import parsePosix from 'shell-quote/parse.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHECK_ISSUE_SNAPSHOT_VERSION } from '../check-reporting/snapshot';
import { createLiminaCli } from '../cli';
import { assertIssueInventoryLimitArgv } from '../cli/argv';
import { runCheckWithCliFlowCleanup } from '../cli/flow';
import { showIssueInventory } from '../cli/issue-query';
import type { CheckFlags } from '../cli/types';
import { loadConfig } from '../config/loader';
import { LiminaPreflightManager } from '../preflight';
import {
  type BundledTestRunner,
  createBundledLiminaCli,
} from './helpers/bundled-runner';
import { solutionConfig } from './helpers/fixture-config';
import {
  stringifyConfig,
  withTemporaryDirectory,
  writeFiles,
  writeText,
} from './helpers/fixture-files';
import { toPortablePath, toPortableRelativePath } from './helpers/path';
import { linkSemanticWorkspacePackages } from './helpers/semantic-repair';
import { ANSI_ESCAPE, stripAnsi } from './helpers/terminal';

const execFileAsync = promisify(execFile);
const cliState: {
  bundled?: BundledTestRunner & { readonly cliPath: string };
} = {};

beforeAll(async () => {
  cliState.bundled = await createBundledLiminaCli('cli-spec');
});

afterAll(() => {
  cliState.bundled?.cleanup();
  cliState.bundled = undefined;
});

function defaultCliPath(): string {
  return cliState.bundled!.cliPath;
}

function unwrapReport(value: string): string {
  return value.replaceAll(/\s*│\s*/gu, ' ').replaceAll(/\s+/gu, ' ');
}

function readStandaloneQuery(stdout: string, rootDirectory: string) {
  const invocationId = /Standalone issue invocation: ([0-9a-f-]+)/u.exec(
    stdout,
  )?.[1];
  const queryLines = stdout
    .split('\n')
    .filter(
      (line) => line.startsWith('PowerShell: ') || line.startsWith('Query: '),
    );

  expect(stdout).not.toContain('cmd.exe (/V:OFF):');
  expect(invocationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(queryLines).toHaveLength(1);
  const queryLine = queryLines[0];
  if (process.platform === 'win32') {
    // PowerShell literals escape a quote by doubling it. The final
    // literal carries the CLI entry and argv as Base64 JSON.
    const transport =
      /^PowerShell: Set-Location -LiteralPath '((?:[^']|'')*)' -ErrorAction Stop; & '((?:[^']|'')*)' '-e' '(?:[^']|'')*' '([A-Za-z0-9+/=]+)'\s*$/u.exec(
        queryLine,
      );
    expect(transport).not.toBeNull();
    expect(transport![1].replaceAll("''", "'")).toBe(
      toPortablePath(rootDirectory),
    );
    expect(transport![2].replaceAll("''", "'")).toBe(
      toPortablePath(process.execPath),
    );
    const queryArguments = JSON.parse(
      Buffer.from(transport![3], 'base64').toString('utf8'),
    ) as string[];
    return { queryArguments, invocationId: invocationId! };
  }
  expect(queryLine).toMatch(/^Query: /u);
  const [executable, ...queryArguments] = parsePosix(
    queryLine.slice('Query: '.length),
  );
  expect(executable).toBe(toPortablePath(process.execPath));
  return { queryArguments, invocationId: invocationId! };
}

async function captureIssueInventory(options: {
  cwd?: string;
  flags: CheckFlags;
}): Promise<string> {
  const chunks: string[] = [];
  const previousCwd = process.cwd();
  const stdoutWrite = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

  try {
    if (options.cwd !== undefined) {
      process.chdir(options.cwd);
    }
    await showIssueInventory(options.flags);
    return chunks.join('');
  } finally {
    process.chdir(previousCwd);
    stdoutWrite.mockRestore();
  }
}

function moduleConfig(value: unknown): string {
  return `export default ${JSON.stringify(value, null, 2)};\n`;
}

async function withIssueCliFixture<T>(
  run: (fixture: { cliPath: string; rootDir: string }) => Promise<T>,
): Promise<T> {
  return withTemporaryDirectory(
    'limina-cli-issues-empty-',
    async (rootDirectory) => {
      await writeFiles(rootDirectory, {
        'package.json': '{}\n',
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'limina.config.mjs': 'export default {\n',
      });
      return run({ cliPath: defaultCliPath(), rootDir: rootDirectory });
    },
  );
}

function runCli(options: {
  args: readonly string[];
  cliPath?: string;
  configPath?: string | false;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}) {
  const cliPath = options.cliPath ?? defaultCliPath();
  const configArguments =
    options.configPath === false
      ? []
      : [
          '--config',
          options.configPath ?? path.join(options.cwd, 'limina.config.mjs'),
        ];

  return execFileAsync(
    process.execPath,
    [cliPath, ...configArguments, ...options.args],
    {
      cwd: options.cwd,
      env: { ...process.env, CI: 'true', ...options.env },
    },
  );
}

async function writeBinShim(
  rootDirectory: string,
  command: string,
  script: string,
): Promise<void> {
  const scriptPath = path.join(
    rootDirectory,
    'node_modules/.bin',
    `${command}.cjs`,
  );

  await writeText(scriptPath, script);
  await writeText(
    path.join(rootDirectory, 'node_modules/.bin', command),
    [
      '#!/usr/bin/env sh',
      `exec node "$(dirname "$0")/${command}.cjs" "$@"`,
      '',
    ].join('\n'),
  );
  await chmod(path.join(rootDirectory, 'node_modules/.bin', command), 0o755);
  await writeText(
    path.join(rootDirectory, 'node_modules/.bin', `${command}.cmd`),
    ['@ECHO OFF', `node "%~dp0${command}.cjs" %*`, ''].join('\r\n'),
  );
}

async function createIsolatedLiminaCli(
  rootDirectory: string,
  isUseTscShim = false,
): Promise<string> {
  const packageRoot = path.join(rootDirectory, 'limina');
  const sourcePackageRoot = fileURLToPath(new URL('../..', import.meta.url));
  const sourceNodeModules = path.join(sourcePackageRoot, 'node_modules');

  await cp(cliState.bundled!.dir, packageRoot, { recursive: true });
  await cp(
    path.join(sourcePackageRoot, 'package.json'),
    path.join(packageRoot, 'package.json'),
  );

  const packageModules = path.join(packageRoot, 'node_modules');
  await mkdir(packageModules, { recursive: true });
  const directoryEntries1 = await readdir(sourceNodeModules, {
    withFileTypes: true,
  });
  for (const entry of directoryEntries1) {
    if (entry.name === 'knip') continue;
    if (isUseTscShim && entry.name === 'typescript') continue;

    const sourceEntry = path.join(sourceNodeModules, entry.name);
    const packageEntry = path.join(packageModules, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      await mkdir(packageEntry, { recursive: true });
      const directoryEntries2 = await readdir(sourceEntry);
      for (const packageName of directoryEntries2) {
        await symlink(
          path.join(sourceEntry, packageName),
          path.join(packageEntry, packageName),
          'junction',
        );
      }
      continue;
    }

    await symlink(sourceEntry, packageEntry, 'junction');
  }

  if (isUseTscShim) {
    const sourceTypeScript = path.dirname(
      createRequire(import.meta.url).resolve('typescript/package.json'),
    );
    const ownedTypeScript = path.join(packageModules, 'typescript');
    await mkdir(ownedTypeScript, { recursive: true });
    await cp(
      path.join(sourceTypeScript, 'package.json'),
      path.join(ownedTypeScript, 'package.json'),
    );
    await symlink(
      path.join(sourceTypeScript, 'lib'),
      path.join(ownedTypeScript, 'lib'),
      'junction',
    );
    // Keep the real compiler API and version; observe the binary at the same
    // Limina-owned package origin that preflight validates.
    await writeText(
      path.join(ownedTypeScript, 'bin/tsc'),
      `require(${JSON.stringify(path.join(rootDirectory, 'node_modules/.bin/tsc.cjs'))});\n`,
    );
  }

  return path.join(packageRoot, 'bin/limina.js');
}

const buildCompilerOptions = {
  composite: true,
  declaration: true,
  emitDeclarationOnly: true,
  incremental: true,
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: false,
  outDir: './.tsbuild',
  rootDir: '.',
  strict: true,
  target: 'ES2023',
  tsBuildInfoFile: './.tsbuild/lib.tsbuildinfo',
  types: [],
};

function libraryTsconfig(extra?: {
  compilerOptions?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  include?: string[];
}): string {
  return stringifyConfig({
    compilerOptions: {
      ...buildCompilerOptions,
      noEmit: true,
      ...extra?.compilerOptions,
    },
    include: extra?.include ?? ['src/**/*.ts'],
    ...extra?.extra,
  });
}

function createTwoPackageWorkspaceFiles(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'package.json': stringifyConfig({ name: 'root', private: true }),
    'limina.config.mjs': moduleConfig({
      regions: {
        checkers: { tsc: { include: ['packages/**/tsconfig.json'] } },
      },
    }),
    'packages/a/package.json': stringifyConfig({
      dependencies: { '@example/b': 'workspace:*' },
      name: '@example/a',
    }),
    'packages/a/src/index.ts':
      "import { value } from '@example/b';\nexport const appValue = value;\n",
    'packages/a/tsconfig.lib.json': libraryTsconfig(),
    'packages/a/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    'packages/b/package.json': stringifyConfig({
      exports: { '.': './src/index.ts' },
      name: '@example/b',
    }),
    'packages/b/src/index.ts': 'export const value = 1;\n',
    'packages/b/tsconfig.lib.json': libraryTsconfig(),
    'packages/b/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    ...overrides,
  };
}

const PUBLIC_CHECK_ISSUE_TASKS = [
  'checker:build',
  'checker:typecheck',
  'command',
  'core:analyze',
  'graph:check',
  'graph:materialize',
  'graph:prepare',
  'package:check',
  'proof:check',
  'release:check',
  'source:check',
  'workspace:validate',
] as const;

interface CliBuildFixture {
  cliPath: string;
  rootDir: string;
}

async function withCliBuildFixture(
  callback: (fixture: CliBuildFixture) => Promise<void>,
  compilerOptions: { noLib?: boolean } = {},
): Promise<void> {
  await withTemporaryDirectory('limina-cli-build-', async (rootDirectory) => {
    const cliPath = await createIsolatedLiminaCli(rootDirectory, true);
    const argumentsCaptureShim = (fileName: string) =>
      [
        "const { writeFileSync } = require('node:fs');",
        "const { join } = require('node:path');",
        `writeFileSync(join(process.cwd(), '${fileName}'), \`\${process.argv.slice(2).join('\\n')}\\n\`);`,
        '',
      ].join('\n');

    await writeFiles(rootDirectory, {
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'package.json': stringifyConfig({ name: 'root', private: true }),
      'limina.config.mjs': moduleConfig({
        regions: {
          checkers: { tsc: { include: ['packages/pkg/tsconfig.json'] } },
        },
      }),
      'node_modules/typescript/package.json': stringifyConfig({
        name: 'tsc',
        version: '0.0.0-test',
      }),
      'node_modules/vue-tsc/bin/vue-tsc.js': [
        "const { writeFileSync } = require('node:fs');",
        "const { join } = require('node:path');",
        "writeFileSync(join(process.cwd(), 'vue-tsc-args.txt'), process.argv.slice(2).join('\\n'));",
      ].join('\n'),
      'node_modules/vue-tsc/package.json': stringifyConfig({
        name: 'vue-tsc',
        version: '3.2.4',
      }),
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.lib.json': libraryTsconfig({
        compilerOptions,
        extra: { liminaOptions: { outputs: {} } },
      }),
      'packages/pkg/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
    });
    await writeBinShim(
      rootDirectory,
      'tsc',
      argumentsCaptureShim('tsc-args.txt'),
    );
    await writeBinShim(
      rootDirectory,
      'vue-tsc',
      argumentsCaptureShim('vue-tsc-args.txt'),
    );

    await callback({ cliPath, rootDir: rootDirectory });
  });
}

async function runCliExpectFailure(options: {
  args: readonly string[];
  cliPath?: string;
  configPath?: string | false;
  rootDir: string;
}): Promise<string> {
  try {
    await runCli({
      args: options.args,
      cliPath: options.cliPath,
      configPath: options.configPath,
      cwd: options.rootDir,
    });
  } catch (error) {
    const result = error as {
      code?: unknown;
      stderr?: unknown;
      stdout?: unknown;
    };
    expect(result.code).not.toBe(0);
    return stripAnsi(
      `${String(result.stdout ?? '')}\n${String(result.stderr ?? '')}`,
    );
  }
  throw new Error('Expected Limina CLI command to fail.');
}

function getHelpOutput(argv: string[]): string {
  const output: string[] = [];
  // CAC 7 emits help through console.info.
  const consoleInfo = vi
    .spyOn(console, 'info')
    .mockImplementation((...arguments_) => {
      output.push(arguments_.map(String).join(' '));
    });

  try {
    createLiminaCli().parse(argv, { run: false });
  } finally {
    consoleInfo.mockRestore();
  }

  return output.join('\n');
}

describe('limina CLI', () => {
  it('closes the check flow without replacing a primary infrastructure error', async () => {
    const primaryError = new Error('snapshot writer failed');
    const closeError = new Error('flow close failed');
    const outro = vi.fn();
    const close = vi.fn().mockRejectedValue(closeError);

    await expect(
      runCheckWithCliFlowCleanup({ close, outro }, 'limina check', async () => {
        throw primaryError;
      }),
    ).rejects.toBe(primaryError);

    expect(outro).toHaveBeenCalledWith('limina check failed');
    expect(close).toHaveBeenCalledOnce();
    expect(
      (primaryError as Error & { flowCloseError?: unknown }).flowCloseError,
    ).toBe(closeError);
  });

  it('propagates a check flow close error when execution succeeded', async () => {
    const closeError = new Error('flow close failed');
    const outro = vi.fn();
    const close = vi.fn().mockRejectedValue(closeError);

    await expect(
      runCheckWithCliFlowCleanup(
        { close, outro },
        'limina check',
        async () => true,
      ),
    ).rejects.toBe(closeError);

    expect(outro).toHaveBeenCalledWith('limina check passed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the check flow and reports a snapshot writer error once', async () => {
    await withTemporaryDirectory(
      'limina-cli-writer-failure-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'limina.config.mjs': moduleConfig({
            pipelines: {
              demo: [
                {
                  args: ['-e', 'process.exit(0)'],
                  command: process.execPath,
                  type: 'command',
                },
              ],
            },
          }),
        });
        await mkdir(path.join(rootDirectory, '.limina/check/last-run.json'), {
          recursive: true,
        });

        const output = await runCliExpectFailure({
          args: ['check', 'demo'],
          rootDir: rootDirectory,
        });
        expect(output).toMatch(/^\[start\] limina check demo$/mu);
        expect(output).not.toContain('pipeline: demo');
        expect(output).toMatch(/^\[done\] limina check demo failed$/mu);
        expect(output.match(/limina failed:/gu)).toHaveLength(1);
      },
    );
  });

  it('rejects an empty named pipeline before flow and snapshot creation', async () => {
    await withTemporaryDirectory(
      'limina-cli-empty-pipeline-',
      async (rootDirectory) => {
        const snapshotPath = path.join(
          rootDirectory,
          '.limina/check/last-run.json',
        );
        const previousSnapshot = '{"sentinel":"unchanged"}\n';

        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages: []\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'limina.config.mjs': 'export default {pipelines: { demo: [] }};\n',
          '.limina/check/last-run.json': previousSnapshot,
        });

        const output = await runCliExpectFailure({
          args: ['check', 'demo'],
          rootDir: rootDirectory,
        });
        expect(output).toContain(
          'Pipeline "demo" must contain at least one step.',
        );
        expect(output).not.toMatch(/^\[(?:start|done)\] limina check/mu);
        expect(await readFile(snapshotPath, 'utf8')).toBe(previousSnapshot);
      },
    );
  });

  it('shows managed build and graph export options without removed commands or flags', () => {
    const rootHelp = getHelpOutput(['node', 'limina', '--help']);
    const graphHelp = getHelpOutput(['node', 'limina', 'graph', '--help']);
    const buildHelp = getHelpOutput(['node', 'limina', 'build', '--help']);

    expect(rootHelp).toContain('checker <action> [config]');
    expect(rootHelp).toContain('build [target]');
    expect(buildHelp).toContain('build [target]');
    expect(buildHelp).toContain('--verbose');
    expect(buildHelp).not.toMatch(/--(?:raw|watch|preset)|-w\b/u);
    expect(rootHelp).toContain('graph <action>');
    expect(rootHelp).not.toContain('nx <action>');
    expect(graphHelp).toContain('--view <view>');
    expect(graphHelp).toContain('--output <path>');
  });

  it('runs checker build for a selected source config from the public command', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        const result = await runCli({
          args: ['checker', 'build', 'packages/pkg/tsconfig.lib.json'],
          cliPath,
          cwd: rootDir,
        });
        const tscArguments = await readFile(
          path.join(rootDir, 'tsc-args.txt'),
          'utf8',
        );

        expect(result.stdout).toContain('limina checker build');
        expect(result.stdout).toContain('limina checker passed');
        expect(tscArguments).toContain(
          '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
        );
      },
      { noLib: true },
    );
  });

  it('loads a TypeScript config through the public --config-loader flag', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const tsConfigPath = path.join(rootDir, 'limina.config.ts');
      await writeText(
        tsConfigPath,
        moduleConfig({
          regions: {
            checkers: { tsc: { include: ['packages/pkg/tsconfig.json'] } },
          },
        }),
      );

      await runCli({
        args: ['--config-loader', 'tsx', 'checker', 'build'],
        cliPath,
        configPath: tsConfigPath,
        cwd: rootDir,
      });

      expect(
        await readFile(path.join(rootDir, 'tsc-args.txt'), 'utf8'),
      ).toContain('.limina/tsconfig/checkers/tsc/tsconfig.build.json');
    });
  });

  it('runs checker build globally from the public command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await runCli({
        args: ['checker', 'build'],
        cliPath,
        cwd: rootDir,
      });

      expect(
        await readFile(path.join(rootDir, 'tsc-args.txt'), 'utf8'),
      ).toContain('.limina/tsconfig/checkers/tsc/tsconfig.build.json');
    });
  });

  it('runs checker check globally from the public command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const result = await runCli({
        args: ['checker', 'check'],
        cliPath,
        cwd: rootDir,
      });

      expect(stripAnsi(result.stdout)).toContain('limina checker check');
      expect(stripAnsi(result.stdout)).toContain('limina checker passed');
      expect(
        await readFile(path.join(rootDir, 'tsc-args.txt'), 'utf8'),
      ).toContain('.limina/tsconfig/checkers/tsc/tsconfig.build.json');
    });
  });

  it('resolves NodeNext package imports through source outDir and emits only managed declarations', async () => {
    await withTemporaryDirectory(
      'limina-cli-declaration-emit-',
      async (rootDirectory) => {
        const cliPath = await createIsolatedLiminaCli(rootDirectory);
        const staleDeclaration = 'export declare function get(): "stale";\n';
        const sourceOutputDirectory = path.join(rootDirectory, 'dist');

        await writeFiles(rootDirectory, {
          'package.json': stringifyConfig({
            name: 'root',
            private: true,
            type: 'module',
            imports: { '#dep': './dist/b.js' },
          }),
          'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
          'limina.config.mjs':
            'export default { regions: { checkers: { tsc: { include: ["tsconfig.json"] } } } };\n',
          'tsconfig.json': stringifyConfig({
            compilerOptions: {
              composite: true,
              lib: ['ES5'],
              module: 'NodeNext',
              outDir: './dist',
              rootDir: './src',
              types: [],
            },
            files: ['src/a.ts', 'src/b.ts'],
          }),
          'src/a.ts':
            'import { get } from "#dep";\nexport const answer = get();\n',
          'src/b.ts':
            'export function get(): "current" { return "current"; }\n',
          'dist/b.d.ts': staleDeclaration,
        });

        const result = await runCli({
          args: ['checker', 'build'],
          cliPath,
          configPath: false,
          cwd: rootDirectory,
        });

        expect(result.stdout).toContain('limina checker passed');
        const managed = path.join(
          rootDirectory,
          '.limina/dts/checkers/tsc/tsconfig.json',
        );
        expect(new Set(await readdir(managed))).toEqual(
          new Set(['a.d.ts', 'b.d.ts', 'package.json']),
        );
        expect(await readFile(path.join(managed, 'a.d.ts'), 'utf8')).toBe(
          'export declare const answer: "current";\n',
        );
        expect(await readdir(sourceOutputDirectory)).toEqual(['b.d.ts']);
        expect(
          await readFile(path.join(sourceOutputDirectory, 'b.d.ts'), 'utf8'),
        ).toBe(staleDeclaration);
      },
    );
  });

  it.each([
    {
      name: 'checker build',
      preservesSuccessfulCheck: true,
      commands: [
        {
          args: ['checker', 'build', 'packages/missing/tsconfig.json'],
          expectedTask: 'checker:build',
          defaultConfig: true,
        },
        {
          args: ['checker', 'build', 'packages/missing/tsconfig.json'],
          expectedTask: 'checker:build',
          defaultConfig: false,
        },
      ],
    },
    {
      name: 'graph and proof',
      preservesSuccessfulCheck: false,
      commands: [
        {
          args: ['graph', 'check'],
          expectedTask: 'graph:check',
          defaultConfig: false,
        },
        {
          args: ['proof', 'check'],
          expectedTask: 'proof:check',
          defaultConfig: false,
        },
      ],
    },
    {
      name: 'package and release',
      preservesSuccessfulCheck: false,
      commands: [
        {
          args: [
            'package',
            'check',
            '--package',
            '@example/boundary',
            '--tool',
            'boundary',
          ],
          expectedTask: 'package:check',
          defaultConfig: false,
        },
        {
          args: ['release', 'check', '--package', '@example/release'],
          expectedTask: 'release:check',
          defaultConfig: false,
        },
      ],
    },
  ])(
    'keeps $name standalone failures queryable without replacing the last check',
    async ({ commands, preservesSuccessfulCheck }) => {
      await withCliBuildFixture(async ({ cliPath, rootDir }) => {
        const configPath = path.join(rootDir, 'limina config.mjs');
        const explicitConfigArgument = path.join(
          'packages',
          '..',
          'limina config.mjs',
        );
        const lastRunPath = path.join(rootDir, '.limina/check/last-run.json');
        const otherCwd = await mkdtemp(
          path.join(tmpdir(), 'limina-invocation-query-'),
        );

        try {
          await writeText(
            configPath,
            await readFile(path.join(rootDir, 'limina.config.mjs'), 'utf8'),
          );
          await writeText(
            lastRunPath,
            stringifyConfig({
              command: 'limina check',
              createdAt: '2026-07-17T00:00:00.000Z',
              issues: [
                {
                  code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
                  id: 'seed-check-issue',
                  reason: 'seed issue',
                  task: 'proof:check',
                  title: 'Seed check issue',
                },
              ],
              status: 'completed',
              version: CHECK_ISSUE_SNAPSHOT_VERSION,
            }),
          );
          const seedSnapshot = await readFile(lastRunPath, 'utf8');

          if (preservesSuccessfulCheck) {
            await runCli({
              args: ['checker', 'build'],
              cliPath,
              configPath,
              cwd: rootDir,
            });
            expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);
          }

          await writeFiles(rootDir, {
            'limina config.mjs': moduleConfig({
              regions: {
                checkers: { tsc: { include: ['packages/**/tsconfig.json'] } },
              },
              package: {
                entries: [
                  {
                    checks: ['boundary'],
                    name: '@example/boundary',
                    outDir: 'packages/boundary/dist',
                  },
                  {
                    name: '@example/release',
                    outDir: 'packages/release-missing/dist',
                  },
                ],
              },
            }),
            'packages/pkg/package.json': stringifyConfig({
              dependencies: { '@example/b': 'workspace:*' },
              name: '@example/a',
            }),
            'packages/pkg/src/index.ts':
              "import { value } from '@example/b';\nexport const appValue = value;\n",
            'packages/pkg/uncovered.ts': 'export const uncovered = 1;\n',
            'packages/b/package.json': stringifyConfig({
              exports: { '.': './src/index.ts' },
              name: '@example/b',
            }),
            'packages/b/src/index.ts': 'export const value = 1;\n',
            'packages/b/tsconfig.lib.json': libraryTsconfig(),
            'packages/b/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
            'packages/boundary/dist/package.json': stringifyConfig({
              exports: { '.': './browser/index.js' },
              name: '@example/boundary',
              version: '1.0.0',
            }),
            'packages/boundary/dist/browser/index.js':
              "import '@example/undeclared';\n",
          });

          const runFailure = async (
            arguments_: string[],
            expectedTask: string,
            options: {
              configArgument?: string;
              expectedConfigPath: string;
            } = {
              configArgument: explicitConfigArgument,
              expectedConfigPath: configPath,
            },
          ): Promise<{
            expectedConfigPath: string;
            expectedTask: string;
            invocationId: string;
          }> => {
            const mode = 'standalone pnpm invocation mode';
            let stdout: string;

            try {
              await runCli({
                args: [
                  '--config-loader',
                  'native',
                  '--mode',
                  mode,
                  ...arguments_,
                ],
                cliPath,
                configPath: options.configArgument ?? false,
                cwd: rootDir,
              });
              throw new Error(`Expected ${arguments_.join(' ')} to fail.`);
            } catch (error) {
              expect(error).toMatchObject({ code: 1 });
              stdout = String((error as { stdout?: unknown }).stdout ?? '');
            }

            const { queryArguments, invocationId } = readStandaloneQuery(
              stdout,
              rootDir,
            );
            expect(queryArguments).toEqual([
              toPortablePath(cliPath),
              '--config',
              toPortablePath(options.expectedConfigPath),
              '--config-loader',
              'native',
              '--mode',
              mode,
              'check',
              '--issues',
              '--invocation',
              invocationId,
            ]);
            expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);

            return {
              expectedConfigPath: options.expectedConfigPath,
              expectedTask,
              invocationId,
            };
          };

          const queryFailure = async ({
            expectedConfigPath,
            expectedTask,
            invocationId,
          }: {
            expectedConfigPath: string;
            expectedTask: string;
            invocationId: string;
          }): Promise<void> => {
            const query = await captureIssueInventory({
              cwd: otherCwd,
              flags: {
                config: expectedConfigPath,
                format: 'json',
                invocation: invocationId,
                issues: true,
              },
            });
            const payload = JSON.parse(query) as {
              invocationId: string;
              issueCount: number;
              issues: {
                code: string;
                filePath?: string;
                reason: string;
                task: string;
              }[];
              kind: string;
              result: string;
              version: number;
            };

            expect(payload).toMatchObject({
              invocationId,
              kind: 'standalone-invocation',
              result: 'failed',
              version: 1,
            });
            expect(payload.issueCount).toBeGreaterThan(0);
            const expectedIssue = expect.objectContaining({
              code: expect.any(String),
              filePath: expect.any(String),
              reason: expect.any(String),
              task: expectedTask,
            });
            expect(payload.issues).toEqual(
              expect.arrayContaining([expectedIssue]),
            );
            expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);
          };

          // Each case owns a fresh namespace and at most three CLI starts.
          // Keep writers sequential, then query both records after the second
          // failure so later invocations cannot silently replace earlier ones.
          const failures = [];
          for (const command of commands) {
            failures.push(
              await runFailure(
                command.args,
                command.expectedTask,
                command.defaultConfig
                  ? {
                      expectedConfigPath: path.join(
                        rootDir,
                        'limina.config.mjs',
                      ),
                    }
                  : undefined,
              ),
            );
          }

          for (const failure of failures) {
            await queryFailure(failure);
          }
        } finally {
          await rm(otherCwd, { force: true, recursive: true });
        }
      });
    },
  );

  it('keeps the completed snapshot but fails issue queries closed when a running check is terminated', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const barrierScript = path.join(rootDir, 'slow-check.cjs');
      const markerPath = path.join(rootDir, 'slow-check.started');
      const lastRunPath = path.join(rootDir, '.limina/check/last-run.json');
      let checkProcessPid: number | undefined;
      let commandPid: number | undefined;

      await writeFiles(rootDir, {
        'slow-check.cjs': [
          "const { writeFileSync } = require('node:fs');",
          'const markerPath = process.argv[2];',
          'if (!markerPath) process.exit(98);',
          'writeFileSync(markerPath, JSON.stringify({ commandPid: process.pid, parentPid: process.ppid }));',
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
        'limina.config.mjs': moduleConfig({
          pipelines: {
            slow: [
              {
                args: [barrierScript, markerPath],
                command: process.execPath,
                type: 'command',
              },
            ],
          },
        }),
        '.limina/check/last-run.json': stringifyConfig({
          command: 'limina check',
          createdAt: '2026-07-17T00:00:00.000Z',
          issues: [
            {
              code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
              id: 'completed-check-a',
              reason: 'completed check A',
              task: 'proof:check',
              title: 'Completed check A',
            },
          ],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      });
      const completedCheck = await readFile(lastRunPath, 'utf8');
      const child = spawn(process.execPath, [cliPath, 'check', 'slow'], {
        cwd: rootDir,
        env: { ...process.env, CI: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.resume();
      child.stderr.resume();
      let hasFinished = false;
      const closed = new Promise<void>((resolve) => {
        const finish = () => {
          hasFinished = true;
          resolve();
        };
        child.once('close', finish);
        child.once('error', finish);
      });

      const killQuietly = (pid: number | undefined) => {
        if (!pid || !Number.isSafeInteger(pid)) return;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The process may have already exited.
        }
      };

      try {
        while (!existsSync(markerPath)) {
          if (hasFinished)
            throw new Error('CLI exited before the slow command started.');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const processInfo = JSON.parse(await readFile(markerPath, 'utf8')) as {
          commandPid: number;
          parentPid: number;
        };
        checkProcessPid = processInfo.parentPid;
        commandPid = processInfo.commandPid;
        expect(() => process.kill(checkProcessPid!, 'SIGKILL')).not.toThrow();
        killQuietly(commandPid);
        await closed;

        expect(await readFile(lastRunPath, 'utf8')).toBe(completedCheck);
        await expect(
          runCli({
            args: ['check', '--issues', '--format', 'json'],
            cliPath,
            configPath: false,
            cwd: rootDir,
          }),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining('"status": "interrupted"'),
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await closed;
        }
        killQuietly(checkProcessPid);
        killQuietly(commandPid);
      }
    });
  });

  it('keeps concurrent checker failure invocations isolated', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const barrierDirectory = path.join(rootDir, 'barrier');
      const configPath = path.join(rootDir, 'limina.config.mjs');
      const lastRunPath = path.join(rootDir, '.limina/check/last-run.json');
      const checkerConfig = {
        regions: {
          checkers: { tsc: { include: ['packages/*/tsconfig.json'] } },
        },
      };

      await writeFiles(rootDir, {
        'packages/b/src/index.ts': 'export const value = 2;\n',
        'packages/b/tsconfig.lib.json': libraryTsconfig({
          extra: { liminaOptions: { outputs: {} } },
        }),
        'packages/b/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'limina.config.mjs': moduleConfig(checkerConfig),
      });
      // This case races issue writers. Prepare their shared artifact revision
      // first so cold materialization cannot reject one before its compiler runs.
      const preflight = new LiminaPreflightManager({
        config: await loadConfig({ configPath }),
      });
      try {
        await preflight.ensureGeneratedArtifactsMaterialized();
      } finally {
        preflight.dispose();
      }
      await writeFiles(rootDir, {
        'limina.config.mjs': [
          "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          'const barrierDir = process.env.LIMINA_TEST_BARRIER_DIR;',
          'const name = process.env.LIMINA_TEST_BARRIER_NAME;',
          "if (!barrierDir || !['pkg', 'b'].includes(name)) throw new Error('missing barrier participant');",
          'mkdirSync(barrierDir, { recursive: true });',
          "writeFileSync(join(barrierDir, name + '-started'), name);",
          'await new Promise((resolve) => {',
          '  const timer = setInterval(() => {',
          "    if (existsSync(join(barrierDir, 'pkg-started')) && existsSync(join(barrierDir, 'b-started'))) {",
          '      clearInterval(timer);',
          "      writeFileSync(join(barrierDir, name + '-released'), name);",
          '      resolve();',
          '    }',
          '  }, 10);',
          '});',
          `export default ${JSON.stringify(checkerConfig)};\n`,
        ].join('\n'),
        '.limina/check/last-run.json': stringifyConfig({
          command: 'limina check',
          createdAt: '2026-07-17T00:00:00.000Z',
          issues: [],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      });
      await writeBinShim(
        rootDir,
        'tsc',
        [
          "const { writeFileSync } = require('node:fs');",
          "const { join } = require('node:path');",
          'const barrierDir = process.env.LIMINA_TEST_BARRIER_DIR;',
          "if (!barrierDir) throw new Error('missing barrier dir');",
          "const args = process.argv.slice(2).join(' ').replaceAll('\\\\', '/');",
          "const name = args.includes('/packages/pkg/') ? 'pkg' : 'b';",
          "const code = name === 'pkg' ? 7 : 8;",
          "writeFileSync(join(barrierDir, name + '-exit'), String(code));",
          'process.exit(code);',
          '',
        ].join('\n'),
      );
      const seedSnapshot = await readFile(lastRunPath, 'utf8');

      const runChecker = async (config: string) => {
        try {
          await runCli({
            args: ['checker', 'build', config],
            cliPath,
            configPath,
            cwd: rootDir,
            env: {
              LIMINA_TEST_BARRIER_DIR: barrierDirectory,
              LIMINA_TEST_BARRIER_NAME: config.includes('/pkg/') ? 'pkg' : 'b',
            },
          });
        } catch (error) {
          return error as { code?: number; stdout?: string; stderr?: string };
        }
        throw new Error(`Expected checker build ${config} to fail.`);
      };
      const [packageResult, bResult] = await Promise.all([
        runChecker('packages/pkg/tsconfig.lib.json'),
        runChecker('packages/b/tsconfig.lib.json'),
      ]);

      // Join before generated-artifact leases: a compiler-held read lease can
      // otherwise prevent the other invocation from reaching its barrier.
      for (const name of ['pkg', 'b']) {
        expect(
          await readFile(
            path.join(barrierDirectory, `${name}-released`),
            'utf8',
          ),
        ).toBe(name);
      }
      for (const [name, result] of [
        ['pkg', packageResult],
        ['b', bResult],
      ] as const) {
        expect(
          existsSync(path.join(barrierDirectory, `${name}-exit`)),
          `${result.stdout}\n${result.stderr}`,
        ).toBe(true);
      }
      expect(
        await readFile(path.join(barrierDirectory, 'pkg-exit'), 'utf8'),
      ).toBe('7');
      expect(
        await readFile(path.join(barrierDirectory, 'b-exit'), 'utf8'),
      ).toBe('8');
      expect(packageResult.code).toBe(1);
      expect(bResult.code).toBe(1);
      const invocationIds = [packageResult, bResult].map(
        (result) =>
          /Standalone issue invocation: ([0-9a-f-]+)/u.exec(
            result.stdout ?? '',
          )?.[1],
      );

      expect(invocationIds[0]).toBeTruthy();
      expect(invocationIds[1]).toBeTruthy();
      expect(invocationIds[0]).not.toBe(invocationIds[1]);

      // The race is between the real checker processes above. Read their
      // completed records without charging two more source CLI starts here;
      // standalone query subprocess transport has independent CLI/smoke tests.
      const payloads = [];
      for (const invocationId of invocationIds) {
        const query = await captureIssueInventory({
          cwd: rootDir,
          flags: {
            config: configPath,
            format: 'json',
            invocation: invocationId!,
            issues: true,
          },
        });
        payloads.push(
          JSON.parse(query) as {
            issueCount: number;
            issues: { filePath?: string; id?: string }[];
          },
        );
      }

      expect(payloads[0]).toMatchObject({ issueCount: 1 });
      expect(payloads[1]).toMatchObject({ issueCount: 1 });
      expect(payloads[0]!.issues[0]?.filePath).toContain('packages/pkg');
      expect(payloads[1]!.issues[0]?.filePath).toContain('packages/b');
      expect(payloads[0]!.issues[0]?.id).not.toBe(payloads[1]!.issues[0]?.id);
      expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);
    });
  });

  it('prints only the current check result when two checks finish concurrently', async () => {
    await withTemporaryDirectory(
      'limina-concurrent-checks-',
      async (rootDirectory) => {
        const barrierScript = path.join(rootDirectory, 'check-barrier.cjs');
        const barrierDirectory = path.join(rootDirectory, 'barrier');

        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'check-barrier.cjs': [
            "const { existsSync, mkdirSync, writeFileSync } = require('node:fs');",
            "const { join } = require('node:path');",
            'const [name, barrierDir] = process.argv.slice(2);',
            'const run = process.env.LIMINA_TEST_RUN;',
            'if (!name || !barrierDir || !run) process.exit(98);',
            'mkdirSync(barrierDir, { recursive: true });',
            'writeFileSync(join(barrierDir, `${run}-${name}`), name);',
            'const timer = setInterval(() => {',
            "  const ready = ['ALPHA_RESULT', 'BETA_RESULT'].every((item) => existsSync(join(barrierDir, `${run}-${item}`)));",
            '  if (ready) {',
            '    clearInterval(timer);',
            "    process.exit(name === 'ALPHA_RESULT' ? 7 : 8);",
            '  }',
            '}, 10);',
            '',
          ].join('\n'),
          'limina.config.mjs': moduleConfig({
            pipelines: {
              alpha: [
                {
                  args: [barrierScript, 'ALPHA_RESULT', barrierDirectory],
                  command: process.execPath,
                  type: 'command',
                },
              ],
              beta: [
                {
                  args: [barrierScript, 'BETA_RESULT', barrierDirectory],
                  command: process.execPath,
                  type: 'command',
                },
              ],
            },
          }),
        });

        const runCheck = async (pipeline: 'alpha' | 'beta', run: string) => {
          try {
            await runCli({
              args: ['check', pipeline],
              configPath: false,
              cwd: rootDirectory,
              env: { LIMINA_TEST_RUN: run },
            });
          } catch (error) {
            return error as { code?: number; stderr?: string; stdout?: string };
          }
          throw new Error(`Expected check ${pipeline} to fail.`);
        };

        for (let iteration = 0; iteration < 3; iteration += 1) {
          const run = `run-${iteration}`;
          const [alpha, beta] = await Promise.all([
            runCheck('alpha', run),
            runCheck('beta', run),
          ]);
          const alphaOutput = stripAnsi(alpha.stdout ?? '');
          const betaOutput = stripAnsi(beta.stdout ?? '');
          const alphaSummary = alphaOutput.slice(
            alphaOutput.lastIndexOf('Limina check summary'),
          );
          const betaSummary = betaOutput.slice(
            betaOutput.lastIndexOf('Limina check summary'),
          );

          expect(alpha.code, `${alphaOutput}\n${alpha.stderr ?? ''}`).toBe(1);
          expect(beta.code, `${betaOutput}\n${beta.stderr ?? ''}`).toBe(1);
          expect(`${alphaOutput}\n${alpha.stderr ?? ''}`).not.toContain(
            'Unable to write the failed-run snapshot',
          );
          expect(`${betaOutput}\n${beta.stderr ?? ''}`).not.toContain(
            'Unable to write the failed-run snapshot',
          );
          expect(alphaSummary).toContain('ALPHA_RESULT');
          expect(alphaSummary).not.toContain('BETA_RESULT');
          expect(alphaSummary).toContain(
            'limina check --issues --task command --verbose',
          );
          expect(betaSummary).toContain('BETA_RESULT');
          expect(betaSummary).not.toContain('ALPHA_RESULT');
          expect(betaSummary).toContain(
            'limina check --issues --task command --verbose',
          );
        }

        let stableTaskQuery: {
          code?: number;
          stderr?: string;
          stdout?: string;
        };
        try {
          const queryResult = await runCli({
            args: [
              'check',
              '--issues',
              '--task',
              'command',
              '--format',
              'json',
            ],
            configPath: false,
            cwd: rootDirectory,
          });
          stableTaskQuery = { ...queryResult, code: 0 };
        } catch (error) {
          stableTaskQuery = error as typeof stableTaskQuery;
        }
        let completionStatus = '';
        if (stableTaskQuery.code !== 0) {
          const latestAttempt = JSON.parse(
            await readFile(
              path.join(rootDirectory, '.limina/check/latest-attempt.json'),
              'utf8',
            ),
          );
          completionStatus = await readFile(
            path.join(
              rootDirectory,
              '.limina/check/attempts',
              latestAttempt.attemptId,
              'status.json',
            ),
            'utf8',
          );
        }
        expect(
          stableTaskQuery.code,
          `${stableTaskQuery.stdout ?? ''}\n${stableTaskQuery.stderr ?? ''}\n${completionStatus}`,
        ).toBe(0);
        expect(JSON.parse(stableTaskQuery.stdout ?? '')).toMatchObject({
          issueCount: 1,
          issues: [{ task: 'command' }],
        });
      },
    );
  });

  it('runs managed output build from the public command', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        const result = await runCli({
          args: ['build', 'packages/pkg/tsconfig.lib.json'],
          cliPath,
          cwd: rootDir,
        });
        const capturePath = path.join(rootDir, 'tsc-args.txt');
        const tscArguments = await readFile(capturePath, 'utf8');

        const output = stripAnsi(result.stdout);
        const sections = output.split('Limina build summary');
        expect(sections).toHaveLength(2);
        const [flow, summary] = sections;
        expect(flow).toContain('[start] limina build');
        expect(flow).toContain('[pass] prepare output graph');
        expect(flow).toContain('[pass] check build prerequisites');
        expect(flow).toContain('[pass] verify build inputs');
        expect(flow).toContain('[pass] tsc: packages/pkg/tsconfig.lib.json');
        expect(flow).toContain('[pass] publish build declarations');
        expect(flow).toContain('[done] limina build passed');
        expect(summary).toContain('✓ build');
        expect(summary).toContain('✓ tsc: packages/pkg/tsconfig.lib.json');
        expect(summary).toContain('· prepare output graph');
        expect(summary).toContain('· check build prerequisites');
        expect(summary).toContain('· verify build inputs');
        expect(summary).toContain('· publish build declarations');
        expect(summary).not.toContain('setup & overhead');
        expect(summary).toContain('Duration:');
        expect(output).not.toMatch(
          /limina\[task\.typecheck\]|check\/last-run\.json|Standalone issue invocation:/u,
        );
        const [command, entry] = tscArguments.split('\n', 2);
        expect(command).toBe('-b');
        const configPath = path.join(rootDir, entry!);
        const config = JSON.parse(await readFile(configPath, 'utf8')) as {
          files: string[];
          compilerOptions: { outDir: string };
        };
        const resolveConfigPath = (file: string) =>
          toPortableRelativePath(
            rootDir,
            path.resolve(path.dirname(configPath), file),
          );
        expect(config.files.map(resolveConfigPath)).toEqual([
          'packages/pkg/src/index.ts',
        ]);
        expect(resolveConfigPath(config.compilerOptions.outDir)).toBe(
          'packages/pkg/dist',
        );
        expect(entry).toMatch(
          /^\.limina\/tsconfig\/checkers\/tsc\/outputs\/targets\/[^/]+\/projects\/packages\/pkg\/tsconfig\.lib\.output\.json$/u,
        );

        await rm(capturePath);
        const generatedInput = await runCliExpectFailure({
          args: ['build', configPath],
          cliPath,
          rootDir,
        });
        expect(unwrapReport(generatedInput)).toContain('Invalid build config:');
        expect(unwrapReport(generatedInput)).toContain(
          'internal build artifacts',
        );
        expect(existsSync(capturePath)).toBe(false);
      },
      { noLib: true },
    );
  });

  it('builds with the source launcher in a deeply nested temporary directory', async () => {
    await withTemporaryDirectory('limina-bootstrap-', async (rootDirectory) => {
      const temporary = path.join(rootDirectory, 'build-inputs-'.repeat(9));
      await mkdir(temporary);
      await writeFiles(rootDirectory, {
        'limina.config.mjs': moduleConfig({}),
        'package.json': stringifyConfig({ name: 'bootstrap', private: true }),
        'src/index.ts': 'export const answer = 42;\n',
        'tsconfig.json': stringifyConfig({
          compilerOptions: { lib: ['es5'], types: [] },
          include: ['src/**/*.ts'],
          liminaOptions: { outputs: { rootDir: 'src' } },
        }),
      });
      await runCli({
        cliPath: fileURLToPath(new URL('../../bin/limina.js', import.meta.url)),
        cwd: rootDirectory,
        args: ['build'],
        env: { TMPDIR: temporary, TEMP: temporary, TMP: temporary },
      });
      const output = path.join(rootDirectory, 'dist/index.js');
      expect(await readFile(output, 'utf8')).toContain('answer');
    });
  });

  it('builds only the calling directory default and never searches parent directories', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        const configPath = path.join(rootDir, 'limina.config.mjs');
        const packageDirectory = path.join(rootDir, 'packages/pkg');
        const capturePath = path.join(rootDir, 'tsc-args.txt');
        const failure = await runCliExpectFailure({
          args: ['build'],
          cliPath,
          configPath,
          rootDir: path.join(packageDirectory, 'src'),
        });
        expect(failure).toContain('packages/pkg/src/tsconfig.json');
        expect(stripAnsi(failure)).toMatch(
          /Limina build summary.*✕ build.*Standalone issue invocation:/su,
        );
        expect(existsSync(capturePath)).toBe(false);

        await runCli({
          args: ['build'],
          cliPath,
          configPath,
          cwd: packageDirectory,
        });
        const compilerArguments = await readFile(capturePath, 'utf8');
        await rm(capturePath);
        await runCli({
          args: ['build', 'packages/pkg'],
          cliPath,
          cwd: rootDir,
        });
        expect(await readFile(capturePath, 'utf8')).toBe(compilerArguments);
        expect(compilerArguments).toMatch(
          /^-b\n\.limina\/tsconfig\/checkers\/tsc\/outputs\/targets\/[^/]+\/solutions\/packages\/pkg\/tsconfig\.output\.json\n/u,
        );

        await rm(capturePath);
        await writeText(
          path.join(packageDirectory, 'src/tsconfig.json/tsconfig.json'),
          stringifyConfig({ files: ['../index.ts'] }),
        );
        const directoryFailure = await runCliExpectFailure({
          args: ['build'],
          cliPath,
          configPath,
          rootDir: path.join(packageDirectory, 'src'),
        });
        expect(unwrapReport(directoryFailure)).toContain(
          'expected a tsconfig*.json file, but received a directory',
        );
        expect(existsSync(capturePath)).toBe(false);
      },
      { noLib: true },
    );
  });

  it('rejects rootDir-escaping effective emit paths before public managed build spawn', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const externalMarker = path.join(rootDir, 'external/marker.txt');
      await writeFiles(rootDir, {
        'external/marker.txt': 'external marker bytes\n',
        'packages/pkg/outside.ts': 'export const outside = 1;\n',
        'packages/pkg/tsconfig.lib.json': stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            declarationMap: true,
            noEmit: true,
            sourceMap: true,
          },
          files: ['src/index.ts', 'outside.ts'],
          liminaOptions: {
            outputs: { outDir: './dist', rootDir: './src' },
          },
        }),
      });

      const output = await runCliExpectFailure({
        args: ['build', 'packages/pkg/tsconfig.lib.json'],
        cliPath,
        rootDir,
      });

      expect(unwrapReport(output)).toContain(
        'outside its authenticated authority',
      );
      await expect(
        readFile(path.join(rootDir, 'tsc-args.txt')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      for (const fileName of [
        'outside.js',
        'outside.js.map',
        'outside.d.ts',
        'outside.d.ts.map',
      ]) {
        await expect(
          lstat(path.join(rootDir, 'packages/pkg', fileName)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(
        lstat(path.join(rootDir, 'packages/pkg/dist')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(externalMarker, 'utf8')).resolves.toBe(
        'external marker bytes\n',
      );
    });
  });

  it.each([
    ['managed output build', ['build', 'packages/pkg/tsconfig.lib.json']],
    [
      'selected checker build',
      ['checker', 'build', 'packages/pkg/tsconfig.lib.json'],
    ],
    ['global checker build', ['checker', 'build']],
  ])(
    'rejects inherited outFile before %s spawn',
    async (_label, arguments_) => {
      await withCliBuildFixture(async ({ cliPath, rootDir }) => {
        const externalMarker = path.join(rootDir, 'external/marker.txt');
        const bundlePath = path.join(rootDir, 'external/bundle.js');
        await writeFiles(rootDir, {
          'external/marker.txt': 'external marker bytes\n',
          'packages/pkg/tsconfig.base.json': stringifyConfig({
            compilerOptions: { outFile: bundlePath },
          }),
          'packages/pkg/tsconfig.lib.json': libraryTsconfig({
            extra: {
              extends: './tsconfig.base.json',
              liminaOptions: { outputs: {} },
            },
          }),
        });

        const output = await runCliExpectFailure({
          args: arguments_,
          cliPath,
          rootDir,
        });

        expect(output).toContain('outFile');
        await expect(
          readFile(path.join(rootDir, 'tsc-args.txt')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(lstat(bundlePath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(
          lstat(path.join(rootDir, 'external/bundle.d.ts')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readFile(externalMarker, 'utf8')).resolves.toBe(
          'external marker bytes\n',
        );
      });
    },
  );

  it('rejects an inherited outFile even when it is lexically inside outDir', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await writeText(
        path.join(rootDir, 'packages/pkg/tsconfig.lib.json'),
        libraryTsconfig({
          compilerOptions: {
            outFile: path.join(rootDir, 'packages/pkg/dist/bundle.js'),
          },
          extra: {
            liminaOptions: {
              outputs: { outDir: './dist', rootDir: './src' },
            },
          },
        }),
      );

      const output = await runCliExpectFailure({
        args: ['build', 'packages/pkg/tsconfig.lib.json'],
        cliPath,
        rootDir,
      });

      expect(output).toContain('outFile');
      await expect(
        readFile(path.join(rootDir, 'tsc-args.txt')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it.each(['nested-directory-link', 'final-file-link'])(
    'rejects an unsafe user outDir %s before public managed build spawn',
    async (unsafeKind) => {
      await withCliBuildFixture(async ({ cliPath, rootDir }) => {
        const outDirectory = path.join(rootDir, 'packages/pkg/dist');
        const externalDirectory = path.join(rootDir, 'external');
        const markerPath = path.join(externalDirectory, 'marker.txt');
        await writeText(markerPath, 'external marker bytes\n');
        await mkdir(outDirectory, { recursive: true });
        await symlink(
          unsafeKind === 'nested-directory-link'
            ? externalDirectory
            : markerPath,
          path.join(
            outDirectory,
            unsafeKind === 'nested-directory-link' ? 'sub' : 'index.d.ts',
          ),
        );
        await writeText(
          path.join(rootDir, 'packages/pkg/tsconfig.lib.json'),
          libraryTsconfig({
            extra: {
              liminaOptions: {
                outputs: { outDir: './dist', rootDir: './src' },
              },
            },
          }),
        );

        const output = await runCliExpectFailure({
          args: ['build', 'packages/pkg/tsconfig.lib.json'],
          cliPath,
          rootDir,
        });

        expect(unwrapReport(output)).toContain('symbolic link or junction');
        await expect(
          readFile(path.join(rootDir, 'tsc-args.txt')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(readFile(markerPath, 'utf8')).resolves.toBe(
          'external marker bytes\n',
        );
      });
    },
  );

  it.each([
    ['build', ['build', 'packages/pkg/tsconfig.lib.json'], 'tsbuildinfo/build'],
    ['checker dts', ['checker', 'build'], 'dts/checkers'],
    ['checker tsbuildinfo', ['checker', 'build'], 'tsbuildinfo/checkers'],
  ])(
    'rejects an unsafe internal %s runtime directory before checker spawn',
    async (_label, arguments_, runtimeDirectory) => {
      await withCliBuildFixture(
        async ({ cliPath, rootDir }) => {
          const externalDirectory = path.join(rootDir, 'external');
          const markerPath = path.join(externalDirectory, 'marker.txt');
          const internalPath = path.join(rootDir, '.limina', runtimeDirectory);
          await writeText(markerPath, 'external marker bytes\n');
          await mkdir(path.dirname(internalPath), { recursive: true });
          await symlink(externalDirectory, internalPath);

          const output = await runCliExpectFailure({
            args: arguments_,
            cliPath,
            rootDir,
          });

          expect(unwrapReport(output)).toContain('symbolic link');
          await expect(
            readFile(path.join(rootDir, 'tsc-args.txt')),
          ).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(readFile(markerPath, 'utf8')).resolves.toBe(
            'external marker bytes\n',
          );
          await expect(readdir(externalDirectory)).resolves.toEqual([
            'marker.txt',
          ]);
          await expect(
            lstat(path.join(externalDirectory, 'lib.tsbuildinfo')),
          ).rejects.toMatchObject({ code: 'ENOENT' });
        },
        { noLib: true },
      );
    },
  );

  it('rejects a final output tsBuildInfoFile symlink before public managed build spawn', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const markerPath = path.join(rootDir, 'external/marker.txt');
      const buildInfoPath = path.join(
        rootDir,
        '.limina/tsbuildinfo/build/packages/pkg/tsconfig.lib.json.tsbuildinfo',
      );
      await writeText(markerPath, 'external marker bytes\n');
      await mkdir(path.dirname(buildInfoPath), { recursive: true });
      await symlink(markerPath, buildInfoPath);

      const output = await runCliExpectFailure({
        args: ['build', 'packages/pkg/tsconfig.lib.json'],
        cliPath,
        rootDir,
      });

      expect(unwrapReport(output)).toContain('symbolic link or junction');
      await expect(
        readFile(path.join(rootDir, 'tsc-args.txt')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(markerPath, 'utf8')).resolves.toBe(
        'external marker bytes\n',
      );
    });
  });

  it('rejects legacy raw build scripts before any compiler starts', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await writeFiles(rootDir, {
        'packages/raw/src/index.vue': '<script setup lang="ts"></script>\n',
        'packages/raw/tsconfig.raw.json': libraryTsconfig({
          include: ['src/**/*.vue'],
        }),
      });

      const failure = await runCliExpectFailure({
        args: [
          'build',
          'packages/raw/tsconfig.raw.json',
          '--raw',
          '--preset',
          'vue-tsc',
        ],
        cliPath,
        rootDir,
      });

      expect(failure).toContain('Run the compiler directly');
      expect(existsSync(path.join(rootDir, 'vue-tsc-args.txt'))).toBe(false);
      expect(existsSync(path.join(rootDir, 'tsc-args.txt'))).toBe(false);
    });
  });

  it('passes watch flags through checker build from the public command', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        await runCli({
          args: ['checker', 'build', 'packages/pkg/tsconfig.lib.json', '-w'],
          cliPath,
          cwd: rootDir,
        });
        const watchTscArguments = await readFile(
          path.join(rootDir, 'tsc-args.txt'),
          'utf8',
        );

        expect(watchTscArguments).toContain('--watch');
        expect(watchTscArguments).toContain('--preserveWatchOutput');
      },
      { noLib: true },
    );
  });

  it('hides checker build process output from the check command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await withTemporaryDirectory(
        'limina-checker-marker-',
        async (markerDirectory) => {
          const secretError = 'SECRET_CHECKER_BUILD_FAILURE';
          const markerPath = path.join(markerDirectory, 'checker-started.txt');

          // This numeric fixture observes process reporting, not library checking.
          const projectPath = path.join(
            rootDir,
            'packages/pkg/tsconfig.lib.json',
          );
          const project = JSON.parse(await readFile(projectPath, 'utf8'));
          project.compilerOptions.noLib = true;
          await writeText(projectPath, stringifyConfig(project));
          await writeText(
            path.join(rootDir, 'packages/pkg/package.json'),
            stringifyConfig({
              exports: { '.': './src/index.ts' },
              name: '@example/pkg',
              scripts: { build: 'limina build tsconfig.json' },
              type: 'module',
            }),
          );
          await writeBinShim(
            rootDir,
            'tsc',
            [
              "const { writeFileSync } = require('node:fs');",
              `writeFileSync(${JSON.stringify(markerPath)}, 'started');`,
              `process.stderr.write(${JSON.stringify(`${secretError}\n`)});`,
              'process.exit(2);',
              '',
            ].join('\n'),
          );

          let stdout: string;
          let stderr: string;
          try {
            await runCli({ args: ['check'], cliPath, cwd: rootDir });
            throw new Error('Expected limina check to fail.');
          } catch (error) {
            expect(error).toMatchObject({ code: 1 });
            stdout =
              typeof (error as { stdout?: unknown }).stdout === 'string'
                ? (error as { stdout: string }).stdout
                : '';
            stderr =
              typeof (error as { stderr?: unknown }).stderr === 'string'
                ? (error as { stderr: string }).stderr
                : '';
          }

          expect(await readFile(markerPath, 'utf8')).toBe('started');
          expect(stdout).toContain('Limina check summary');
          expect(stdout).toContain('checker:build');
          expect(`${stdout}\n${stderr}`).not.toContain(secretError);
          expect(`${stdout}\n${stderr}`).not.toContain(
            `Checker build failed: ${secretError}`,
          );
          const snapshot = JSON.parse(
            await readFile(
              path.join(rootDir, '.limina/check/last-run.json'),
              'utf8',
            ),
          ) as { issues: { code: string; fix?: string }[] };
          const buildIssue = snapshot.issues.find(
            (issue) => issue.code === 'LIMINA_CHECKER_BUILD_FAILED',
          );
          expect(buildIssue?.fix).toContain('Run `limina checker build`');
          expect(buildIssue?.fix).not.toContain('output above');
        },
      );
    });
  });

  it.each([
    [
      [
        'checker',
        'build',
        'packages/pkg/tsconfig.lib.json',
        '--checker',
        'vue-tsc',
      ],
      'Unknown option: --checker.',
    ],
    [
      [
        'checker',
        'typecheck',
        'packages/pkg/tsconfig.lib.json',
        '--checker',
        'vue-tsc',
      ],
      'Unknown option: --checker.',
    ],
    [
      ['build', 'packages/pkg/tsconfig.lib.json', '--checker', 'vue-tsc'],
      'Unknown option: --checker.',
    ],
    [
      ['checker', 'build', '--project', 'packages/pkg/tsconfig.lib.json'],
      'Unknown option: --project.',
    ],
    [
      ['checker', 'typecheck', '--project', 'packages/pkg/tsconfig.lib.json'],
      'Unknown option: --project.',
    ],
    [
      ['checker', 'build', '--preset', 'vue-tsc'],
      'checker build --preset requires a config argument.',
    ],
    [
      ['checker', 'build', '--watch'],
      'checker build --watch requires a config argument.',
    ],
    [
      ['checker', 'check', 'packages/pkg/tsconfig.lib.json'],
      'checker check does not accept a config argument.',
    ],
    [
      ['checker', 'check', '--preset', 'vue-tsc'],
      'checker check does not accept --preset.',
    ],
    [
      ['checker', 'check', '--watch'],
      'checker check does not accept --watch; use `limina checker build <config> --watch` to watch a single config.',
    ],
    [
      ['checker', 'typecheck', '--watch'],
      'checker typecheck does not accept --watch; rerun it after source config, parser package, generated type, or framework source changes.',
    ],
    [
      ['build', 'packages/pkg/tsconfig.lib.json', '--raw'],
      'limina build no longer accepts --raw',
    ],
    [['build', '--preset=tsc'], 'limina build no longer accepts --preset'],
    [
      ['build', 'packages/pkg/tsconfig.lib.json', '--preset', 'vue-tsc'],
      'limina build no longer accepts --preset',
    ],
    [['build', '-w'], 'limina build no longer accepts -w or --watch'],
    [['build', '--watch'], 'limina build no longer accepts -w or --watch'],
    [['build', '--no-watch'], 'limina build no longer accepts -w or --watch'],
    [['build', '--', '--watch'], 'limina build does not forward arguments'],
    [['build', ''], 'limina build requires a nonempty target when specified.'],
    ...['vue-tsgo', 'svelte-check'].map(
      (preset) =>
        [
          [
            'checker',
            'build',
            'packages/pkg/tsconfig.lib.json',
            '--preset',
            preset,
          ],
          `Invalid checker build --preset "${preset}". Expected one of: tsc, vue-tsc, tsgo.`,
        ] as const,
    ),
  ] as const)(
    'rejects removed and invalid checker build options from the public command: %j',
    async (arguments_, diagnostic) => {
      let failure:
        | { code?: number; stderr?: string; stdout?: string }
        | undefined;
      try {
        await execFileAsync(process.execPath, [
          defaultCliPath(),
          ...arguments_,
        ]);
      } catch (error) {
        failure = error as typeof failure;
      }

      expect(failure).toMatchObject({
        code: 1,
        stderr: expect.stringContaining(diagnostic),
      });
      if (!diagnostic.startsWith('Unknown option: ')) return;
      expect(failure?.stderr).not.toContain('Use --preset instead.');
      expect(failure?.stderr).not.toContain(
        'Pass the config as a positional argument.',
      );
      expect(failure?.stdout ?? '').not.toContain('limina checker');
      expect(failure?.stdout ?? '').not.toContain('limina build');
    },
  );

  it('shows progress and a single-task summary for each standalone governance check', async () => {
    await withTemporaryDirectory('limina-cli-', async (rootDirectory) => {
      await writeFiles(rootDirectory, {
        'pnpm-workspace.yaml': 'packages:\n  - app\n',
        'package.json': stringifyConfig({ name: 'root', private: true }),
        'limina.config.mjs': moduleConfig({
          regions: { checkers: { tsc: { include: ['app/tsconfig.json'] } } },
        }),
        'tsconfig.build.json': solutionConfig(['./app/tsconfig.lib.dts.json']),
        'app/package.json': stringifyConfig({
          name: '@example/app',
          scripts: { build: 'limina build tsconfig.json' },
          type: 'module',
        }),
        'app/src/index.ts': 'export const value = 1;\n',
        'app/tsconfig.lib.dts.json': stringifyConfig({
          compilerOptions: buildCompilerOptions,
          include: ['src/**/*.ts'],
        }),
        'app/tsconfig.json': solutionConfig(['./tsconfig.lib.json']),
        'app/tsconfig.lib.json': libraryTsconfig({
          extra: { liminaOptions: { outputs: {} } },
        }),
      });

      for (const [domain, item] of [
        ['source', 'tsconfig governance'],
        ['graph', 'reference completeness'],
        ['proof', 'source coverage'],
      ] as const) {
        const { stdout } = await runCli({
          args: [domain, 'check'],
          cwd: rootDirectory,
        });
        const parts = stripAnsi(stdout).split(`Limina ${domain} check summary`);
        expect(parts).toHaveLength(2);
        const [flow, summary] = parts;
        expect(flow).toContain(`[start] limina ${domain} check`);
        expect(flow).toContain(`[pass] ${item}`);
        expect(flow).toContain(`[done] limina ${domain} passed`);
        expect(summary).not.toMatch(
          /Command:|Executed tasks:|Passed tasks:|Open issues:/u,
        );
        expect(summary).toContain(`✓ ${domain}:check`);
        expect(summary).toContain(`✓ ${item}`);
      }
      expect(
        existsSync(path.join(rootDirectory, '.limina/check/last-run.json')),
      ).toBe(false);
    });
  });

  it('keeps the proof failure visible if the invocation record cannot be written', async () => {
    await withTemporaryDirectory('limina-cli-proof-', async (rootDirectory) => {
      await writeFiles(rootDirectory, {
        'package.json': stringifyConfig({ name: 'example', private: true }),
        'limina.config.mjs': moduleConfig({}),
        'tsconfig.json': stringifyConfig({ include: ['src/**/*.ts'] }),
        'src/index.ts': 'export const value = 1;',
        'scripts/tool.ts': 'export const tool = true;',
        '.limina/check/invocations': 'not a directory',
      });
      const output = await runCliExpectFailure({
        rootDir: rootDirectory,
        args: ['proof', 'check'],
      });
      expect(output).toContain('Limina proof check summary');
      expect(output).toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
      expect(output).toContain('scripts/tool.ts');
      expect(output).toContain('Generated-artifact parent is not a directory');
      expect(output).not.toContain('--invocation');
    });
  });

  it('hard-fails standalone source check when isolated Knip resolution is missing', async () => {
    await withTemporaryDirectory(
      'limina-cli-knip-missing-',
      async (rootDirectory) => {
        const cliPath = await createIsolatedLiminaCli(rootDirectory);
        const configPath = path.join(rootDirectory, 'limina.config.mjs');

        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages:\n  - app\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'app/package.json': stringifyConfig({
            name: '@example/app',
            private: true,
          }),
          'limina.config.mjs': 'export default {source: { knip: true }};\n',
        });

        const output = await runCliExpectFailure({
          args: ['source', 'check'],
          cliPath,
          configPath,
          rootDir: rootDirectory,
        });
        expect(output).toContain('Missing Limina runtime dependency:');
        expect(output).toContain('pnpm add -D knip');
        expect(output).not.toContain('skipping check');
        expect(output).not.toContain('Checked ');

        const invocationId = /Standalone issue invocation: ([0-9a-f-]+)/u.exec(
          output,
        )?.[1];
        expect(invocationId).toEqual(expect.any(String));
        const invocation = JSON.parse(
          await readFile(
            path.join(
              rootDirectory,
              '.limina/check/invocations',
              `${invocationId}.json`,
            ),
            'utf8',
          ),
        ) as { issues: { code: string; reason?: string; task?: string }[] };
        const expectedMissingIssue = expect.arrayContaining([
          expect.objectContaining({
            code: 'LIMINA_SOURCE_CHECK_FAILED',
            reason: expect.stringContaining(
              'Missing Limina runtime dependency:',
            ),
            task: 'source:check',
          }),
        ]);
        expect(invocation.issues).toEqual(expectedMissingIssue);

        const sourceSnapshot = JSON.parse(
          await readFile(
            path.join(rootDirectory, '.limina/source-check/last-run.json'),
            'utf8',
          ),
        ) as { issues: unknown[]; status: string };
        expect(sourceSnapshot).toMatchObject({ issues: [], status: 'not-run' });

        const query = await runCli({
          args: [
            'check',
            '--issues',
            '--invocation',
            invocationId!,
            '--format',
            'json',
          ],
          cliPath,
          configPath,
          cwd: rootDirectory,
        });
        const queryPayload = JSON.parse(query.stdout) as {
          issues: { code: string; reason?: string; task?: string }[];
        };
        expect(queryPayload.issues).toEqual(expectedMissingIssue);
      },
    );
  });

  it('prints source and Proof issue filters from the last run', async () => {
    await withTemporaryDirectory(
      'limina-cli-issues-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages:\n  - app\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'limina.config.mjs': moduleConfig({
            regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
            graph: { rules: [] },
            source: { knip: true },
            proof: { allowlist: [] },
          }),
          'tsconfig.json': solutionConfig([
            './app/tsconfig.json',
            './app/tsconfig.extra.json',
          ]),
          'app/package.json': stringifyConfig({
            exports: { '.': './src/index.ts' },
            name: '@example/app',
            scripts: { build: 'limina build tsconfig.json' },
            type: 'module',
          }),
          'app/extra.d.ts': 'export {};\n',
          'app/src/index.ts': 'export const value = 1;\n',
          'app/scripts/missing.ts': 'export {};\n',
          'app/src/theme/dead.ts': 'export const deadValue = 1;\n',
          'app/tsconfig.json': libraryTsconfig({
            extra: { liminaOptions: { outputs: {} } },
          }),
          'app/tsconfig.extra.json': stringifyConfig({
            compilerOptions: {
              ...buildCompilerOptions,
              noEmit: true,
            },
            files: ['./extra.d.ts'],
            liminaOptions: { outputs: {} },
          }),
        });

        let checkFailureStdout: string;
        try {
          await runCli({ args: ['check'], cwd: rootDirectory });
          throw new Error('Expected limina check to fail.');
        } catch (error) {
          expect(error).toMatchObject({ code: 1 });
          checkFailureStdout =
            typeof (error as { stdout?: unknown }).stdout === 'string'
              ? (error as { stdout: string }).stdout
              : '';
        }
        const checkFailurePlainStdout = stripAnsi(checkFailureStdout);

        for (const expectedText of [
          'Limina check summary',
          'Open issues: 2',
          '✓ checker check',
          '✕ source:check',
          '✕ knip source usage',
          'Next commands:',
        ]) {
          expect(checkFailurePlainStdout).toContain(expectedText);
        }
        expect(checkFailurePlainStdout).not.toContain('Result: FAILED');
        expect(checkFailurePlainStdout).not.toContain(
          'Blocked at: source:check',
        );
        expect(checkFailurePlainStdout).not.toContain('Source check summary');
        expect(unwrapReport(checkFailurePlainStdout)).toContain(
          'check --issues --verbose',
        );

        await writeText(
          path.join(rootDirectory, 'limina.config.mjs'),
          'export default () => { throw new Error("config executed"); };\n',
        );
        const [explicitQuery, defaultNestedQuery] = await Promise.all([
          runCli({
            args: [
              '--config-loader',
              'unavailable',
              '--mode',
              'must-not-run',
              'check',
              '--issues',
              '--format',
              'json',
            ],
            cwd: rootDirectory,
          }),
          runCli({
            args: ['check', '--issues', '--format', 'json'],
            configPath: false,
            cwd: path.join(rootDirectory, 'app/src'),
          }),
        ]);

        expect(JSON.parse(explicitQuery.stdout)).toMatchObject({
          issueCount: 2,
        });
        expect(JSON.parse(defaultNestedQuery.stdout)).toMatchObject({
          issueCount: 2,
        });

        const runIssueQuery = (flags: CheckFlags = {}) =>
          captureIssueInventory({
            flags: {
              config: path.join(rootDirectory, 'limina.config.mjs'),
              issues: true,
              ...flags,
            },
          });
        const missingConfigQuery = await captureIssueInventory({
          flags: {
            config: path.join(rootDirectory, 'missing.config.mjs'),
            format: 'json',
            issues: true,
          },
        });
        const result = await runIssueQuery();
        const detailsResult = await runIssueQuery({ verbose: true });
        const jsonResult = await runIssueQuery({ format: 'json' });
        const ndjsonResult = await runIssueQuery({ format: 'ndjson' });
        const ruleFilteredResult = await runIssueQuery({
          rule: 'LIMINA_SOURCE_UNUSED_MODULE',
        });
        const packageFilteredResult = await runIssueQuery({
          package: '@example/app',
        });
        const unmatchedRuleResult = await runIssueQuery({
          rule: 'LIMINA_GRAPH_CHECK_FAILED',
        });

        expect(JSON.parse(missingConfigQuery)).toMatchObject({ issueCount: 2 });

        const plainResult = stripAnsi(result);
        expect(plainResult).not.toContain('Command:');
        for (const expectedText of [
          'Limina check issue summary',
          'Matched: 2 / 2 issues',
          'Issue overview:',
          'source:check (1)',
          'proof:check (1)',
          'Packages: @example/app (1)',
          '1  LIMINA_SOURCE_UNUSED_MODULE',
          'Next commands:',
        ]) {
          expect(plainResult).toContain(expectedText);
        }
        expect(unwrapReport(plainResult)).toContain(
          'check --issues --task proof:check --rule LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
        );

        const plainDetailsResult = stripAnsi(detailsResult);
        expect(plainDetailsResult).toContain('Showing 2 of 2 issues');
        expect(plainDetailsResult).toContain('Unused source module');
        expect(plainDetailsResult).toContain('fix steps:');

        const jsonPayload = JSON.parse(jsonResult) as {
          issueCount: number;
          issues: { code: string; task?: string; tool?: string }[];
          overview: { issueCount: number };
          topBlockers: { code: string; task: string }[];
        };
        expect(jsonPayload).toMatchObject({
          issueCount: 2,
          overview: { issueCount: 2 },
        });
        expect(jsonPayload.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'LIMINA_SOURCE_UNUSED_MODULE',
              tool: 'knip',
            }),
            expect.objectContaining({
              code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
              task: 'proof:check',
            }),
          ]),
        );
        expect(jsonPayload.topBlockers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'LIMINA_SOURCE_UNUSED_MODULE',
              task: 'source:check',
            }),
          ]),
        );
        expect(jsonPayload.topBlockers[0]).toMatchObject({
          code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
          task: 'proof:check',
        });

        const ndjsonIssues = ndjsonResult
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { code: string; tool?: string });
        expect(ndjsonIssues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'LIMINA_SOURCE_UNUSED_MODULE',
              tool: 'knip',
            }),
          ]),
        );
        expect(ndjsonResult).not.toContain('Limina check issue summary');

        const plainRuleFilteredResult = stripAnsi(ruleFilteredResult);
        expect(plainRuleFilteredResult).toContain('Filters:');
        expect(plainRuleFilteredResult).toContain(
          'rule: LIMINA_SOURCE_UNUSED_MODULE',
        );
        expect(plainRuleFilteredResult).toContain('Matched: 1 / 2 issues');
        expect(plainRuleFilteredResult).toContain(
          '1  LIMINA_SOURCE_UNUSED_MODULE',
        );

        const plainPackageFilteredResult = stripAnsi(packageFilteredResult);
        expect(plainPackageFilteredResult).toContain('Filters:');
        expect(plainPackageFilteredResult).toContain('package: @example/app');
        expect(plainPackageFilteredResult).toContain('Matched: 2 / 2 issues');

        const plainUnmatchedRuleOutput = stripAnsi(unmatchedRuleResult);
        const normalizedUnmatchedRuleOutput = unwrapReport(
          plainUnmatchedRuleOutput,
        );
        expect(plainUnmatchedRuleOutput).toContain('Matched: 0 / 2 issues');
        expect(plainUnmatchedRuleOutput).toContain(
          'rule: LIMINA_GRAPH_CHECK_FAILED',
        );
        expect(plainUnmatchedRuleOutput).toContain('Top rules:');
        expect(plainUnmatchedRuleOutput).toContain('(none)');
        expect(plainUnmatchedRuleOutput).toContain('Filter diagnostics:');
        expect(normalizedUnmatchedRuleOutput).toContain(
          'Supported rule "LIMINA_GRAPH_CHECK_FAILED"',
        );
        expect(normalizedUnmatchedRuleOutput).toContain(
          'absent from the last snapshot.',
        );
        expect(normalizedUnmatchedRuleOutput).toContain('--rule --help');
      },
    );
  });

  it('supports bounded human issue views while keeping machine output complete', async () => {
    await withTemporaryDirectory(
      'limina-cli-issues-limit-',
      async (rootDirectory) => {
        const invocationId = '00000000-0000-4000-8000-000000000000';
        await writeFiles(rootDirectory, {
          'limina.config.mjs': 'export default {};\n',
          'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          '.limina/check/last-run.json': stringifyConfig({
            command: 'limina check recorded-command-that-must-not-be-reused',
            createdAt: '2026-07-17T00:00:00.000Z',
            issues: Array.from({ length: 25 }, (_, index) => ({
              code: 'LIMINA_SOURCE_UNUSED_MODULE',
              detailLines: [`raw diagnostic ${index}`],
              filePath: `packages/app/src/file-${String(index).padStart(2, '0')}.ts`,
              packageName: '@example/app',
              reason: 'The module is unused.',
              summary: 'Unused source module.',
              task: 'source:check',
              title: 'Unused source module',
            })),
            status: 'completed',
            version: CHECK_ISSUE_SNAPSHOT_VERSION,
          }),
          [`.limina/check/invocations/${invocationId}.json`]: stringifyConfig({
            command: 'recorded standalone command --not-a-query-template',
            completedAt: '2026-07-17T00:00:01.000Z',
            invocationId,
            issues: [
              {
                code: 'LIMINA_SOURCE_UNUSED_MODULE',
                filePath: 'packages/app/src/invocation.ts',
                reason: 'The invocation failed.',
                task: 'source:check',
                title: 'Invocation issue',
              },
            ],
            kind: 'standalone-invocation',
            result: 'failed',
            version: 1,
          }),
        });

        const runIssues = (flags: CheckFlags = {}) =>
          captureIssueInventory({
            cwd: rootDirectory,
            flags: { issues: true, ...flags },
          });
        const summary = await runIssues();
        const compact = await runIssues({ limit: '5' });
        const allCompact = await runIssues({ limit: 'all' });
        const detailed = await runIssues({ verbose: true });
        const allDetailed = await runIssues({ limit: 'all', verbose: true });
        const json = await runIssues({ format: 'json' });
        const verboseJson = await runIssues({ format: 'json', verbose: true });
        const ndjson = await runIssues({ format: 'ndjson' });
        const verboseNdjson = await runIssues({
          format: 'ndjson',
          verbose: true,
        });
        const invocation = await runIssues({ invocation: invocationId });

        expect(summary).not.toContain('Showing');
        expect(summary).toContain('Show issues:');
        expect(summary).toContain('--limit 20');
        expect(compact).toContain('Showing 5 of 25 issues');
        expect(compact).not.toContain('raw diagnostic');
        expect(allCompact).toContain('Showing 25 of 25 issues');
        expect(allCompact).not.toContain('raw diagnostic');
        expect(detailed).toContain('Showing 20 of 25 issues');
        expect(detailed).toContain('raw diagnostic 0');
        expect(detailed).not.toContain('raw diagnostic 24');
        expect(allDetailed).toContain('Showing 25 of 25 issues');
        expect(allDetailed).toContain('raw diagnostic 24');
        expect(verboseJson).toBe(json);
        expect(verboseNdjson).toBe(ndjson);
        expect(JSON.parse(json)).toMatchObject({ issueCount: 25 });
        expect(ndjson.trim().split('\n')).toHaveLength(25);
        expect(invocation).toContain(`Invocation: ${invocationId}`);
        expect(invocation).toContain('Kind: standalone-invocation');
        expect(invocation).toContain('Result: failed');
        expect(invocation).toContain('Showing 1 of 1 issues');
        expect(unwrapReport(stripAnsi(invocation))).toContain(
          `check --issues --invocation ${invocationId}`,
        );
      },
    );
  });

  it('validates issue limits before reading a workspace or snapshot', async () => {
    await withTemporaryDirectory(
      'limina-cli-limit-invalid-',
      async (rootDirectory) => {
        for (const value of [
          '0',
          '-1',
          '1.5',
          '1e2',
          'invalid',
          '9007199254740992',
        ]) {
          expect(() =>
            assertIssueInventoryLimitArgv([
              'node',
              'limina',
              'check',
              '--issues',
              '--limit',
              value,
            ]),
          ).toThrow(`Invalid check --issues --limit "${value}"`);
        }

        for (const format of ['json', 'ndjson']) {
          expect(() =>
            assertIssueInventoryLimitArgv([
              'node',
              'limina',
              'check',
              '--issues',
              '--limit',
              '20',
              '--format',
              format,
            ]),
          ).toThrow(
            '`limina check --issues --limit` is only available with --format human.',
          );
        }

        await Promise.all([
          expect(
            runCli({
              args: ['check', '--issues', '--limit', '0'],
              configPath: false,
              cwd: rootDirectory,
            }),
          ).rejects.toMatchObject({
            stderr: expect.stringContaining(
              'Invalid check --issues --limit "0"',
            ),
          }),
          expect(
            runCli({
              args: ['check', '--limit', '20'],
              configPath: false,
              cwd: rootDirectory,
            }),
          ).rejects.toMatchObject({
            stderr: expect.stringContaining(
              '`--invocation`, and `--limit` require --issues.',
            ),
          }),
        ]);
      },
    );
  });

  it('keeps help and stored issue queries available when the compiler cannot load', async () => {
    await withIssueCliFixture(async ({ rootDir }) => {
      const hook = path.join(rootDir, 'unavailable-compiler.mjs');
      await writeFile(
        hook,
        `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'typescript') throw new Error('compiler unavailable');
    return nextResolve(specifier, context);
  },
});`,
      );
      const run = (...arguments_: string[]) =>
        runCli({
          args: arguments_,
          cwd: rootDir,
          env: { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` },
        });
      expect((await run('graph', '--help')).stdout).toContain('Usage:');
      await writeText(
        path.join(rootDir, '.limina/check/last-run.json'),
        stringifyConfig({
          command: 'limina check',
          createdAt: '2026-06-21T00:00:00.000Z',
          issues: [],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      );
      const query = await run('check', '--issues', '--format', 'json');
      expect(JSON.parse(query.stdout)).toMatchObject({
        command: 'limina check',
        createdAt: '2026-06-21T00:00:00.000Z',
        issues: [],
      });
      await expect(run('check')).rejects.toMatchObject({
        stderr: expect.stringContaining('compiler unavailable'),
      });
    });
  });

  it('keeps fast daemon management and machine issue queries free of compiler and human-box loads', async () => {
    await withIssueCliFixture(async ({ rootDir }) => {
      const hook = path.join(rootDir, 'block-heavy-fast-path-modules.mjs');
      await writeFile(
        hook,
        [
          "import { registerHooks } from 'node:module';",
          "const blocked = new Set(['typescript', 'string-width', 'boxen']);",
          'registerHooks({',
          '  resolve(specifier, context, nextResolve) {',
          "    const normalized = specifier.replaceAll('\\\\', '/');",
          '    for (const name of blocked) {',
          '      if (',
          '        normalized === name ||',
          '        normalized.startsWith(`${name}/`) ||',
          '        normalized.includes(`/node_modules/${name}/`)',
          '      ) {',
          '        throw new Error(`unexpected eager load: ${name}`);',
          '      }',
          '    }',
          '    return nextResolve(specifier, context);',
          '  },',
          '});',
        ].join('\n'),
      );
      await writeText(
        path.join(rootDir, '.limina/check/last-run.json'),
        stringifyConfig({
          command: 'limina check',
          createdAt: '2026-06-21T00:00:00.000Z',
          issues: [
            {
              code: 'LIMINA_SOURCE_UNUSED_MODULE',
              filePath: 'packages/app/src/unused.ts',
              packageName: '@example/app',
              reason: 'The module is unused.',
              summary: 'Unused source module.',
              task: 'source:check',
              title: 'Unused source module',
            },
          ],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      );
      const run = (...arguments_: string[]) =>
        runCli({
          args: arguments_,
          cwd: rootDir,
          env: { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` },
        });

      const status = await run('daemon', 'status', '--json');
      expect(JSON.parse(status.stdout)).toMatchObject({ running: false });

      const stop = await run('daemon', 'stop');
      expect(stop.stdout).toContain('Limina daemon stopped');

      const jsonQuery = await run('check', '--issues', '--format', 'json');
      expect(JSON.parse(jsonQuery.stdout)).toMatchObject({
        command: 'limina check',
        issueCount: 1,
      });

      const ndjsonQuery = await run('check', '--issues', '--format', 'ndjson');
      expect(ndjsonQuery.stdout.trim().split('\n')).toHaveLength(1);

      // Negative control: human formatting exercises the deferred boxen/string-width import.
      await expect(
        run('check', '--issues', '--limit', '1'),
      ).rejects.toMatchObject({
        stderr: expect.stringMatching(
          /unexpected eager load: (?:boxen|string-width)/u,
        ),
      });
    });
  });

  it('reports missing and invalid check issue inventory requests', async () => {
    await withIssueCliFixture(async ({ cliPath, rootDir }) => {
      const result = await runCli({
        args: ['check', '--issues'],
        cliPath,
        cwd: rootDir,
      });
      expect(result.stdout).toContain('No check issue snapshot found.');

      const missingTaskHelpResult = await runCli({
        args: ['check', '--issues', '--task', '--help'],
        cliPath,
        cwd: rootDir,
      });
      const missingTaskHelpPlainStdout = stripAnsi(
        missingTaskHelpResult.stdout,
      );
      for (const task of PUBLIC_CHECK_ISSUE_TASKS) {
        expect(missingTaskHelpPlainStdout).toContain(`- ${task}  0 issues`);
      }

      await expect(
        runCli({
          args: ['check', '--issues', '--invocation', 'not-a-uuid'],
          cliPath,
          configPath: false,
          cwd: rootDir,
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          'Invalid standalone issue invocation ID: not-a-uuid.',
        ),
      });
      const missingInvocationId = '00000000-0000-4000-8000-000000000000';
      await expect(
        runCli({
          args: ['check', '--issues', '--invocation', missingInvocationId],
          cliPath,
          configPath: false,
          cwd: rootDir,
        }),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          `No standalone issue invocation found for ${missingInvocationId}.`,
        ),
      });
    });
  });

  it('lists check issue filters for an empty snapshot', async () => {
    await withIssueCliFixture(async ({ cliPath, rootDir }) => {
      await writeText(
        path.join(rootDir, '.limina/check/last-run.json'),
        stringifyConfig({
          command: 'limina check',
          createdAt: '2026-06-21T00:00:00.000Z',
          issues: [],
          run: {
            command: 'limina check',
            completedAt: '2026-06-21T00:00:00.000Z',
            createdAt: '2026-06-21T00:00:00.000Z',
            durationMs: 0,
            pipeline: 'default',
            result: 'passed',
            startedAt: '2026-06-21T00:00:00.000Z',
            tasks: [
              {
                completedAt: '2026-06-21T00:00:00.000Z',
                durationMs: 0,
                generation: 0,
                id: 'task:source-check',
                issueTask: 'source:check',
                kind: 'task',
                label: 'source:check',
                startedAt: '2026-06-21T00:00:00.000Z',
                state: 'passed',
              },
            ],
          },
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      );

      const emptyTaskHelpResult = await runCli({
        args: [
          '--config-loader',
          'native',
          'check',
          '--issues',
          '--task',
          '--help',
        ],
        cliPath,
        cwd: rootDir,
      });
      const emptyTaskHelpPlainStdout = stripAnsi(emptyTaskHelpResult.stdout);
      expect(emptyTaskHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(emptyTaskHelpPlainStdout).toContain('Check issue tasks:');
      for (const task of PUBLIC_CHECK_ISSUE_TASKS) {
        expect(emptyTaskHelpPlainStdout).toContain(`- ${task}  0 issues`);
      }
      expect(emptyTaskHelpPlainStdout).not.toContain(
        'No task filters are available',
      );

      for (const [flag, header, emptyMessage] of [
        [
          '--package',
          'Check issue packages:',
          'No package filters are available',
        ],
        ['-p', 'Check issue packages:', 'No package filters are available'],
        [
          '--checker',
          'Check issue checkers:',
          'No checker filters are available',
        ],
      ] as const) {
        const helpResult = await runCli({
          args: ['check', '--issues', flag, '--help'],
          cliPath,
          cwd: rootDir,
        });
        const plain = stripAnsi(helpResult.stdout);
        expect(helpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
        expect(plain).toContain(header);
        expect(plain).toContain(emptyMessage);
      }
    });
  });

  it('lists check issue filters for a populated snapshot', async () => {
    await withIssueCliFixture(async ({ cliPath, rootDir }) => {
      await writeText(
        path.join(rootDir, '.limina/check/last-run.json'),
        stringifyConfig({
          command: 'limina check',
          createdAt: '2026-06-21T00:00:00.000Z',
          issues: [
            {
              checkerName: 'tsc',
              code: 'LIMINA_CHECKER_BUILD_FAILED',
              packageName: '@example/app',
              reason: 'Checker build failed.',
              task: 'checker:build',
              title: 'Checker build failed',
            },
          ],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      );

      for (const [flag, expectedLines, unexpectedLines = []] of [
        [
          '--rule',
          [
            'Supported check issue rules:',
            'source:check',
            'LIMINA_SOURCE_TSCONFIG_GOVERNANCE',
            'source tsconfig is missing or outside checker governance',
          ],
          ['Usage:'],
        ],
        [
          '--task',
          [
            'Check issue tasks:',
            '- checker:build  1 issue',
            '- checker:check  1 issue',
            '- command  0 issues',
            '- package:check  0 issues',
            '- release:check  0 issues',
          ],
        ],
        ['--package', ['Check issue packages:', '- @example/app  1 issue']],
        ['--checker', ['Check issue checkers:', '- tsc  1 issue']],
      ] as const) {
        const helpResult = await runCli({
          args: ['check', '--issues', flag, '--help'],
          cliPath,
          cwd: rootDir,
        });
        const plain = stripAnsi(helpResult.stdout);
        expect(helpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
        for (const expectedLine of expectedLines) {
          expect(plain).toContain(expectedLine);
        }
        for (const unexpectedLine of unexpectedLines) {
          expect(plain).not.toContain(unexpectedLine);
        }
      }
    });
  });

  it('rejects invalid check issue command options', async () => {
    await withIssueCliFixture(async ({ cliPath, rootDir }) => {
      await expect(
        execFileAsync(process.execPath, [cliPath, 'check', 'demo', '--issues']),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          '`limina check --issues` does not accept a pipeline name.',
        ),
      });
      await expect(
        execFileAsync(process.execPath, [
          cliPath,
          'check',
          '--task',
          'proof:check',
        ]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          '`limina check --task`, `--checker`, `--format`, `--invocation`, and `--limit` require --issues.',
        ),
      });
      await Promise.all(
        [
          [['--tool', 'knip'], 'Unknown option `--tool`'],
          [['--fixes'], 'Unknown option `--fixes`'],
          [['--details'], 'Unknown option `--details`'],
        ].map(([extraArguments, expectedMessage]) =>
          expect(
            execFileAsync(process.execPath, [
              cliPath,
              'check',
              '--issues',
              ...extraArguments,
            ]),
          ).rejects.toMatchObject({
            stderr: expect.stringContaining(expectedMessage as string),
          }),
        ),
      );
      try {
        await runCli({
          args: ['check', '--issues', '--rule', 'LIMINA_NOT_A_REAL_RULE'],
          cliPath,
          cwd: rootDir,
        });
        throw new Error('Expected unknown rule to fail.');
      } catch (error) {
        const stderr =
          typeof (error as { stderr?: unknown }).stderr === 'string'
            ? (error as { stderr: string }).stderr
            : '';

        expect(stderr).toContain(
          'Unknown check --rule code "LIMINA_NOT_A_REAL_RULE".',
        );
        expect(stderr).toContain(
          'Run `limina check --issues --rule --help` to see supported rule codes.',
        );
        expect(stderr).not.toContain(
          'Expected one of the built-in Limina rule codes',
        );
        expect(stderr).not.toContain('LIMINA_SOURCE_UNUSED_MODULE');
      }
    });
  });

  it('does not import config while reading checker filter help', async () => {
    await withTemporaryDirectory(
      'limina-cli-auto-issues-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, {
          'package.json': '{}\n',
          'pnpm-workspace.yaml': 'packages:\n  - app\n',
          'limina.config.mjs': 'throw new Error("config must not execute");\n',
          'app/src/index.ts': 'export const value = 1;\n',
          'app/package.json': stringifyConfig({ name: 'app', private: true }),
          'app/tsconfig.json': stringifyConfig({
            compilerOptions: {
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              target: 'ES2023',
              types: [],
            },
            include: ['src/**/*.ts'],
          }),
        });

        const result = await runCli({
          args: ['check', '--issues', '--checker', '--help'],
          cwd: rootDirectory,
        });
        const plainStdout = stripAnsi(result.stdout);

        expect(result.stdout).toContain(`${ANSI_ESCAPE}[`);
        expect(plainStdout).toContain('No check issue snapshot found.');
        expect(plainStdout).not.toContain('config must not execute');
      },
    );
  });

  it('runs release check with repeated package filters from the public command', async () => {
    await withTemporaryDirectory(
      'limina-cli-release-',
      async (rootDirectory) => {
        const writeReleasePackage = async (packageName: string) => {
          const packageDirectory = `packages/${packageName.split('/').at(-1) ?? packageName}`;
          await writeFiles(rootDirectory, {
            [`${packageDirectory}/package.json`]: stringifyConfig({
              name: packageName,
              version: '1.0.0',
            }),
            [`${packageDirectory}/src/index.ts`]: 'export {};\n',
            [`${packageDirectory}/dist/package.json`]: stringifyConfig({
              exports: { '.': './index.js' },
              license: 'MIT',
              name: packageName,
              types: './index.d.ts',
              version: '1.0.0',
            }),
            [`${packageDirectory}/dist/index.js`]: 'export const value = 1;\n',
            [`${packageDirectory}/dist/README.md`]: '# Example package\n',
            [`${packageDirectory}/dist/LICENSE.md`]: 'MIT\n',
          });
        };

        await writeFiles(rootDirectory, {
          'package.json': '{}\n',
          'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
          'limina.config.mjs': moduleConfig({
            package: {
              entries: [
                { name: '@example/a', outDir: 'packages/a/dist' },
                { name: '@example/b', outDir: 'packages/b/dist' },
              ],
            },
          }),
        });
        await writeReleasePackage('@example/a');
        await writeReleasePackage('@example/b');

        const result = await runCli({
          args: [
            'release',
            'check',
            '--package',
            '@example/a',
            '--package',
            '@example/b',
          ],
          cwd: rootDirectory,
        });

        expect(result.stdout).toContain('limina release check');
        expect(result.stdout).toContain('limina release passed');
      },
    );
  });

  it('prints standalone graph check verbose issue details from the public command', async () => {
    await withTemporaryDirectory(
      'limina-cli-graph-verbose-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, createTwoPackageWorkspaceFiles());

        let result: { code?: number; output: string };
        try {
          const { stderr, stdout } = await runCli({
            args: ['graph', 'check', '--verbose'],
            cwd: rootDirectory,
          });
          result = { code: 0, output: `${stdout}${stderr}` };
        } catch (error) {
          const failure = error as {
            code?: number;
            stderr?: string;
            stdout?: string;
          };
          result = {
            code: failure.code,
            output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
          };
        }

        const output = stripAnsi(result.output);
        expect(result.code).toBe(1);
        expect(output).toContain('Limina graph check summary');
        expect(output).toContain('Open issues: 1');
        expect(output).not.toMatch(/Executed tasks:|Passed tasks:/u);
        expect(output).toContain('✕ graph:check');
        expect(output).not.toContain('check/last-run.json');
        const { queryArguments, invocationId } = readStandaloneQuery(
          output,
          rootDirectory,
        );
        expect(queryArguments.slice(-4)).toEqual([
          'check',
          '--issues',
          '--invocation',
          invocationId,
        ]);
        expect(output).toContain('details:');
        // With no installed package, the checker has no target to reference.
        expect(output).toContain('Unresolved workspace import');
      },
    );
  });

  it('exports the dependency graph to stdout from the public command', async () => {
    await withTemporaryDirectory(
      'limina-cli-graph-export-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, createTwoPackageWorkspaceFiles());
        await linkSemanticWorkspacePackages(rootDirectory, ['b']);

        const result = await runCli({
          args: ['graph', 'export'],
          cwd: rootDirectory,
        });
        const graph = JSON.parse(result.stdout) as {
          edges: { from: string; kind: string; to: string }[];
        };

        expect(graph.edges).toEqual([
          {
            evidence: [
              {
                importer: 'packages/a/src/index.ts',
                resolvedPath: 'packages/b/src/index.ts',
                specifier: '@example/b',
              },
            ],
            from: 'pkg:@example/a',
            kind: 'source',
            to: 'pkg:@example/b',
          },
        ]);
      },
    );
  });

  it('runs graph prepare from the public command', async () => {
    await withTemporaryDirectory(
      'limina-cli-graph-prepare-',
      async (rootDirectory) => {
        await writeFiles(rootDirectory, {
          'pnpm-workspace.yaml': 'packages:\n  - app\n',
          'package.json': stringifyConfig({ name: 'root', private: true }),
          'app/package.json': stringifyConfig({ name: 'app', private: true }),
          'limina.config.mjs': moduleConfig({
            regions: { checkers: { tsc: { include: ['app/tsconfig.json'] } } },
          }),
          'app/node.ts': 'export const nodeValue = 1;\n',
          'app/runtime.ts':
            "import { nodeValue } from './node';\nexport const runtimeValue = nodeValue;\n",
          'app/tsconfig.node.json': stringifyConfig({
            compilerOptions: buildCompilerOptions,
            include: ['node.ts'],
          }),
          'app/tsconfig.runtime.json': stringifyConfig({
            compilerOptions: buildCompilerOptions,
            include: ['runtime.ts'],
          }),
          'app/tsconfig.json': solutionConfig([
            './tsconfig.node.json',
            './tsconfig.runtime.json',
          ]),
        });

        const result = await runCli({
          args: ['graph', 'prepare'],
          cwd: rootDirectory,
        });

        expect(result.stdout).toContain('limina graph prepare');
        expect(result.stdout).toContain('limina graph passed');
        expect(result.stdout).not.toContain('Limina graph check summary');
        expect(
          await readFile(
            path.join(
              rootDirectory,
              '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.runtime.dts.json',
            ),
            'utf8',
          ),
        ).toContain('"path": "./tsconfig.node.dts.json"');
      },
    );
  });

  it('exports an artifact dependency graph to an output file', async () => {
    await withTemporaryDirectory(
      'limina-cli-graph-export-output-',
      async (rootDirectory) => {
        await writeFiles(
          rootDirectory,
          createTwoPackageWorkspaceFiles({
            'packages/a/src/index.ts':
              "import { runtimeValue } from '@example/b/runtime';\nexport const value = runtimeValue;\n",
            'packages/b/package.json': stringifyConfig({
              exports: {
                './runtime': {
                  default: './dist/runtime.js',
                  types: './dist/runtime.d.ts',
                },
              },
              name: '@example/b',
            }),
            'packages/b/dist/runtime.d.ts':
              'export declare const runtimeValue = 1;\n',
            'packages/b/dist/runtime.js': 'export const runtimeValue = 1;\n',
            'packages/b/src/index.ts': 'export const sourceValue = 1;\n',
            'packages/b/tsconfig.lib.json': libraryTsconfig({
              extra: { liminaOptions: { outputs: { rootDir: './src' } } },
            }),
          }),
        );
        await linkSemanticWorkspacePackages(rootDirectory, ['b']);

        const result = await runCli({
          args: [
            'graph',
            'export',
            '--view',
            'artifact',
            '--output',
            'dependency-graph.json',
          ],
          cwd: rootDirectory,
        });
        const graph = JSON.parse(
          await readFile(
            path.join(rootDirectory, 'dependency-graph.json'),
            'utf8',
          ),
        ) as { edges: { kind: string }[]; view: string };

        expect(result.stdout).toBe('');
        expect(graph.view).toBe('artifact');
        expect(graph.edges.map((edge) => edge.kind)).toEqual(['artifact']);
      },
    );
  });

  it.each([
    {
      args: ['nx'],
      expectedStderr: 'Unknown command "nx".',
      name: 'rejects the removed task orchestrator command from the public command',
      prefix: 'limina-cli-nx-generate-',
    },
    {
      args: ['paths', 'check'],
      expectedStderr: 'Unknown command',
      name: 'rejects removed paths commands from the public command',
      prefix: 'limina-cli-paths-',
    },
  ])('$name', async ({ args, expectedStderr, prefix }) => {
    await withTemporaryDirectory(prefix, async (rootDirectory) => {
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        'export default {};\n',
      );

      await expect(runCli({ args, cwd: rootDirectory })).rejects.toMatchObject({
        stderr: expect.stringContaining(expectedStderr),
      });
    });
  });

  it('runs init from the public command', async () => {
    await withTemporaryDirectory('limina-cli-init-', async (rootDirectory) => {
      await writeFiles(rootDirectory, {
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'package.json': stringifyConfig({
          name: 'root',
          private: true,
          type: 'module',
        }),
        'packages/app/package.json': stringifyConfig({
          name: 'app',
          type: 'module',
        }),
        'packages/app/src/index.ts': 'export const value = 1;\n',
        'packages/app/tsconfig.json': stringifyConfig({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      });

      const result = await runCli({
        args: ['init', '--yes'],
        configPath: false,
        cwd: rootDirectory,
      });
      const stdout = stripAnsi(result.stdout);

      expect(stdout).not.toContain('limina init');
      expect(stdout).not.toContain('limina init finished');
      expect(stdout).not.toContain('[start]');
      expect(stdout).not.toContain('npx limina migration');
      expect(stdout).toContain(
        'init updated 3 files (limina.config.mts, .gitignore, package.json)',
      );
      expect(stdout).toContain(
        'pnpm dlx skills add senaoxi/limina --skill limina',
      );
      expect(stdout).toContain('limina.config.mts requires Checker coverage');
      expect(stdout).toContain('pnpm exec limina check');
      expect(stdout).toContain(
        'after pnpm install, if existing source tsconfigs declare project references, preview first with pnpm dlx limina-migrate@',
      );
      const generatedConfig = await readFile(
        path.join(rootDirectory, 'limina.config.mts'),
        'utf8',
      );
      expect(generatedConfig).toBe(
        "import { defineConfig } from 'limina';\n\nexport default defineConfig({});\n",
      );
      expect(
        await readFile(path.join(rootDirectory, '.gitignore'), 'utf8'),
      ).toContain('.limina/');
    });
  });
});

describe('CLI command help exit status', () => {
  it.each([
    ['--help'],
    ['release', '--help'],
    ['release', 'check', '--help'],
    ['graph', 'export', '-h'],
    ['checker', 'check', '--help'],
    ['checker', 'typecheck', '--help'],
    ['--help', 'source', 'check'],
  ])('prints help without loading configuration: %j', async (...arguments_) => {
    await withTemporaryDirectory('limina-help-', async (root) => {
      await writeFile(
        path.join(root, 'limina.config.mts'),
        "throw new Error('help imported config');",
      );
      const result = await execFileAsync(
        process.execPath,
        [defaultCliPath(), ...arguments_],
        { cwd: root },
      );
      expect(result.stdout).toContain('Usage:');
      expect(result.stdout.match(/-h, --help/g)).toHaveLength(1);
      expect(result.stderr).not.toContain('limina failed');
      expect(existsSync(path.join(root, '.limina'))).toBe(false);
    });
  });

  it.each([
    ['not-a-command'],
    ['not-a-command', '--help'],
    ['graph', 'bad-action'],
  ])('still rejects unknown commands/actions: %j', async (...arguments_) => {
    await expect(
      execFileAsync(process.execPath, [defaultCliPath(), ...arguments_]),
    ).rejects.toMatchObject({ code: 1 });
  });
});
