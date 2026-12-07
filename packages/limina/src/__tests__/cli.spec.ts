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
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import parsePosix from 'shell-quote/parse.js';
import { describe, expect, it, vi } from 'vitest';
import { CHECK_ISSUE_SNAPSHOT_VERSION } from '../check-reporting/snapshot';
import { createLiminaCli, runCheckWithCliFlowCleanup } from '../cli';
import { assertIssueInventoryLimitArgv } from '../cli/argv';
import { showIssueInventory } from '../cli/issue-query';
import type { CheckFlags } from '../cli/types';
import { loadConfig } from '../config/loader';
import { LiminaPreflightManager } from '../preflight';
import { toPortablePath } from './helpers/path';
import { linkSemanticWorkspacePackages } from './helpers/semantic-repair';

const execFileAsync = promisify(execFile);
const ANSI_ESCAPE = String.fromCodePoint(0x1b);
const ANSI_PATTERN = new RegExp(
  String.raw`${ANSI_ESCAPE}\[[\d:;<=>?]*[\u0020-\u002F]*[\u0040-\u007E]`,
  'gu',
);

function stripAnsi(value: string): string {
  return value.replaceAll(ANSI_PATTERN, '');
}

function unwrapReport(value: string): string {
  return value.replaceAll(/\s*│\s*/gu, ' ').replaceAll(/\s+/gu, ' ');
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

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

function stringifyConfig(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function createIssueCliFixture(): Promise<{
  cliPath: string;
  rootDir: string;
}> {
  const rootDirectoryTemporaryPath = await mkdtemp(
    path.join(tmpdir(), 'limina-cli-issues-empty-'),
  );
  const rootDirectory = await realpath(rootDirectoryTemporaryPath);
  await writeText(path.join(rootDirectory, 'package.json'), '{}\n');
  try {
    await writeText(
      path.join(rootDirectory, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    );
    await writeText(
      path.join(rootDirectory, 'limina.config.mjs'),
      `export default {
`,
    );
    return {
      cliPath: fileURLToPath(new URL('../../bin/limina.js', import.meta.url)),
      rootDir: rootDirectory,
    };
  } catch (error) {
    await rm(rootDirectory, { force: true, recursive: true });
    throw error;
  }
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

  await mkdir(path.join(packageRoot, 'bin'), { recursive: true });
  await cp(path.join(sourcePackageRoot, 'src'), path.join(packageRoot, 'src'), {
    recursive: true,
    // Only runtime source belongs to the isolated CLI package.
    filter: (sourcePath) => path.basename(sourcePath) !== '__tests__',
  });
  await cp(
    path.join(sourcePackageRoot, 'bin/limina.js'),
    path.join(packageRoot, 'bin/limina.js'),
  );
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

async function createCliBuildFixture(
  compilerOptions: { noLib?: boolean } = {},
): Promise<CliBuildFixture> {
  const rootDirectoryTemporaryPath = await mkdtemp(
    path.join(tmpdir(), 'limina-cli-build-'),
  );
  const rootDirectory = await realpath(rootDirectoryTemporaryPath);
  const cliPath = await createIsolatedLiminaCli(rootDirectory, true);

  await writeText(
    path.join(rootDirectory, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\n',
  );
  await writeText(
    path.join(rootDirectory, 'package.json'),
    stringifyConfig({
      name: 'root',
      private: true,
    }),
  );
  await writeText(
    path.join(rootDirectory, 'limina.config.mjs'),
    `export default ${JSON.stringify(
      {
        scope: {
          checkers: {
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
            },
          },
        },
      },
      null,
      2,
    )};\n`,
  );
  await writeBinShim(
    rootDirectory,
    'tsc',
    [
      "const { writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "writeFileSync(join(process.cwd(), 'tsc-args.txt'), `${process.argv.slice(2).join('\\n')}\\n`);",
      '',
    ].join('\n'),
  );
  await writeText(
    path.join(rootDirectory, 'node_modules/typescript/package.json'),
    stringifyConfig({
      name: 'tsc',
      version: '0.0.0-test',
    }),
  );
  await writeBinShim(
    rootDirectory,
    'vue-tsc',
    [
      "const { writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "writeFileSync(join(process.cwd(), 'vue-tsc-args.txt'), `${process.argv.slice(2).join('\\n')}\\n`);",
      '',
    ].join('\n'),
  );
  await writeText(
    path.join(rootDirectory, 'node_modules/vue-tsc/bin/vue-tsc.js'),
    [
      "const { writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "writeFileSync(join(process.cwd(), 'vue-tsc-args.txt'), process.argv.slice(2).join('\\n'));",
    ].join('\n'),
  );
  await writeText(
    path.join(rootDirectory, 'node_modules/vue-tsc/package.json'),
    stringifyConfig({
      name: 'vue-tsc',
      version: '3.2.4',
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/pkg/src/index.ts'),
    'export const value = 1;\n',
  );
  await writeText(
    path.join(rootDirectory, 'packages/pkg/tsconfig.lib.json'),
    stringifyConfig({
      liminaOptions: {
        outputs: {},
      },
      compilerOptions: {
        ...buildCompilerOptions,
        noEmit: true,
        ...compilerOptions,
      },
      include: ['src/**/*.ts'],
    }),
  );
  await writeText(
    path.join(rootDirectory, 'packages/pkg/tsconfig.json'),
    stringifyConfig({
      files: [],
      references: [
        {
          path: './tsconfig.lib.json',
        },
      ],
    }),
  );

  return {
    cliPath,
    rootDir: rootDirectory,
  };
}

async function withCliBuildFixture(
  callback: (fixture: CliBuildFixture) => Promise<void>,
  compilerOptions?: { noLib?: boolean },
): Promise<void> {
  const fixture = await createCliBuildFixture(compilerOptions);

  try {
    await callback(fixture);
  } finally {
    await rm(fixture.rootDir, {
      force: true,
      recursive: true,
    });
  }
}

async function runCliExpectFailure(options: {
  args: string[];
  cliPath: string;
  rootDir: string;
}): Promise<string> {
  try {
    await execFileAsync(
      process.execPath,
      [
        options.cliPath,
        '--config',
        path.join(options.rootDir, 'limina.config.mjs'),
        ...options.args,
      ],
      {
        cwd: options.rootDir,
        env: { ...process.env, CI: 'true' },
      },
    );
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
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-writer-failure-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({ name: 'root', private: true }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify({
          pipelines: {
            demo: [
              {
                args: ['-e', 'process.exit(0)'],
                command: process.execPath,
                type: 'command',
              },
            ],
          },
        })};\n`,
      );
      await mkdir(path.join(rootDirectory, '.limina/check/last-run.json'), {
        recursive: true,
      });

      let stdout: string;
      let stderr: string;
      try {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'check',
            'demo',
          ],
          {
            cwd: rootDirectory,
            env: { ...process.env, CI: 'true' },
          },
        );
        throw new Error('Expected snapshot writer failure.');
      } catch (error) {
        expect(error).toMatchObject({ code: 1 });
        stdout = String((error as { stdout?: unknown }).stdout ?? '');
        stderr = String((error as { stderr?: unknown }).stderr ?? '');
      }

      const output = stripAnsi(`${stdout}\n${stderr}`);
      expect(output).toMatch(/^\[start\] limina check demo$/mu);
      expect(output).not.toContain('pipeline: demo');
      expect(output).toMatch(/^\[done\] limina check demo failed$/mu);
      expect(output.match(/limina failed:/gu)).toHaveLength(1);
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 15_000);

  it('rejects an empty named pipeline before flow and snapshot creation', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-empty-pipeline-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );
    const snapshotPath = path.join(
      rootDirectory,
      '.limina/check/last-run.json',
    );
    const previousSnapshot = '{"sentinel":"unchanged"}\n';

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages: []\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({ name: 'root', private: true }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default {pipelines: { demo: [] }};
`,
      );
      await writeText(snapshotPath, previousSnapshot);

      let stdout: string;
      let stderr: string;
      try {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'check',
            'demo',
          ],
          {
            cwd: rootDirectory,
            env: { ...process.env, CI: 'true' },
          },
        );
        throw new Error('Expected empty pipeline planning failure.');
      } catch (error) {
        expect(error).toMatchObject({ code: 1 });
        stdout = String((error as { stdout?: unknown }).stdout ?? '');
        stderr = String((error as { stderr?: unknown }).stderr ?? '');
      }

      const output = stripAnsi(`${stdout}\n${stderr}`);
      expect(output).toContain(
        'Pipeline "demo" must contain at least one step.',
      );
      expect(output).not.toMatch(/^\[(?:start|done)\] limina check/mu);
      expect(await readFile(snapshotPath, 'utf8')).toBe(previousSnapshot);
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 15_000);

  it('shows graph export options without the removed task orchestrator command', () => {
    const rootHelp = getHelpOutput(['node', 'limina', '--help']);
    const graphHelp = getHelpOutput(['node', 'limina', 'graph', '--help']);

    expect(rootHelp).toContain('checker <action> [config]');
    expect(rootHelp).toContain('build <config>');
    expect(rootHelp).toContain('graph <action>');
    expect(rootHelp).not.toContain('nx <action>');
    expect(graphHelp).toContain('--view <view>');
    expect(graphHelp).toContain('--output <path>');
  });

  it('runs checker build for a selected source config from the public command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'checker',
          'build',
          'packages/pkg/tsconfig.lib.json',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const tscArguments = await readFile(
        path.join(rootDir, 'tsc-args.txt'),
        'utf8',
      );

      expect(result.stdout).toContain('limina checker build');
      expect(result.stdout).toContain('limina checker passed');
      expect(tscArguments).toContain(
        '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
      );
    });
  });

  it('loads a TypeScript config through the public --config-loader flag', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const tsConfigPath = path.join(rootDir, 'limina.config.ts');

      await writeText(
        tsConfigPath,
        `
export default {scope: {checkers: {
      tsc: {
        include: ['packages/pkg/tsconfig.json'],
      },
    }}};
`,
      );

      await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          tsConfigPath,
          '--config-loader',
          'tsx',
          'checker',
          'build',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      const tscArguments = await readFile(
        path.join(rootDir, 'tsc-args.txt'),
        'utf8',
      );

      expect(tscArguments).toContain(
        '.limina/tsconfig/checkers/tsc/tsconfig.build.json',
      );
    });
  });

  it('runs checker build globally from the public command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'checker',
          'build',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      const globalTscArguments = await readFile(
        path.join(rootDir, 'tsc-args.txt'),
        'utf8',
      );

      expect(globalTscArguments).toContain(
        '.limina/tsconfig/checkers/tsc/tsconfig.build.json',
      );
    });
  });

  it('resolves NodeNext package imports through source outDir and emits only managed declarations', async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-declaration-emit-'),
    );
    const rootDirectory = await realpath(temporaryDirectory);
    try {
      const cliPath = await createIsolatedLiminaCli(rootDirectory);
      const staleDeclaration = 'export declare function get(): "stale";\n';
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
          type: 'module',
          imports: { '#dep': './dist/b.js' },
        }),
      );
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        'export default { scope: { checkers: { tsc: { include: ["tsconfig.json"] } } } };\n',
      );
      await writeText(
        path.join(rootDirectory, 'tsconfig.json'),
        stringifyConfig({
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
      );
      await writeText(
        path.join(rootDirectory, 'src/a.ts'),
        'import { get } from "#dep";\nexport const answer = get();\n',
      );
      await writeText(
        path.join(rootDirectory, 'src/b.ts'),
        'export function get(): "current" { return "current"; }\n',
      );
      const sourceOutputDirectory = path.join(rootDirectory, 'dist');
      await writeText(
        path.join(sourceOutputDirectory, 'b.d.ts'),
        staleDeclaration,
      );

      const result = await execFileAsync(
        process.execPath,
        [cliPath, 'checker', 'build'],
        { cwd: rootDirectory, env: { ...process.env, CI: 'true' } },
      );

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
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 60_000);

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
            await execFileAsync(
              process.execPath,
              [cliPath, '--config', configPath, 'checker', 'build'],
              {
                cwd: rootDir,
                env: { ...process.env, CI: 'true' },
              },
            );
            expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);
          }

          await writeText(
            configPath,
            `export default ${JSON.stringify(
              {
                scope: {
                  checkers: {
                    tsc: {
                      include: ['packages/**/tsconfig.json'],
                    },
                  },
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
              },
              null,
              2,
            )};\n`,
          );
          await writeText(
            path.join(rootDir, 'packages/pkg/package.json'),
            stringifyConfig({
              dependencies: { '@example/b': 'workspace:*' },
              name: '@example/a',
            }),
          );
          await writeText(
            path.join(rootDir, 'packages/pkg/src/index.ts'),
            "import { value } from '@example/b';\nexport const appValue = value;\n",
          );
          await writeText(
            path.join(rootDir, 'packages/b/package.json'),
            stringifyConfig({
              exports: { '.': './src/index.ts' },
              name: '@example/b',
            }),
          );
          await writeText(
            path.join(rootDir, 'packages/b/src/index.ts'),
            'export const value = 1;\n',
          );
          await writeText(
            path.join(rootDir, 'packages/b/tsconfig.lib.json'),
            stringifyConfig({
              compilerOptions: {
                ...buildCompilerOptions,
                noEmit: true,
              },
              include: ['src/**/*.ts'],
            }),
          );
          await writeText(
            path.join(rootDir, 'packages/b/tsconfig.json'),
            stringifyConfig({
              files: [],
              references: [{ path: './tsconfig.lib.json' }],
            }),
          );
          await writeText(
            path.join(rootDir, 'packages/boundary/dist/package.json'),
            stringifyConfig({
              exports: { '.': './browser/index.js' },
              name: '@example/boundary',
              version: '1.0.0',
            }),
          );
          await writeText(
            path.join(rootDir, 'packages/boundary/dist/browser/index.js'),
            "import '@example/undeclared';\n",
          );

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
              await execFileAsync(
                process.execPath,
                [
                  cliPath,
                  ...(options.configArgument === undefined
                    ? []
                    : ['--config', options.configArgument]),
                  '--config-loader',
                  'native',
                  '--mode',
                  mode,
                  ...arguments_,
                ],
                {
                  cwd: rootDir,
                  env: { ...process.env, CI: 'true' },
                },
              );
              throw new Error(`Expected ${arguments_.join(' ')} to fail.`);
            } catch (error) {
              expect(error).toMatchObject({ code: 1 });
              stdout = String((error as { stdout?: unknown }).stdout ?? '');
            }

            const invocationId =
              /Standalone issue invocation: ([0-9a-f-]+)/u.exec(stdout)?.[1];
            const outputLines = stdout.split('\n');
            const queryLines = outputLines.filter(
              (line) =>
                line.startsWith('PowerShell: ') || line.startsWith('Query: '),
            );

            expect(stdout).not.toContain('cmd.exe (/V:OFF):');

            expect(invocationId).toMatch(
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
            );
            expect(queryLines).toHaveLength(1);
            const queryLine = queryLines[0];
            const expectedArguments = [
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
            ];
            if (process.platform === 'win32') {
              // PowerShell literals escape a quote by doubling it. The final
              // literal carries the CLI entry and argv as Base64 JSON.
              const transport =
                /^PowerShell: Set-Location -LiteralPath '((?:[^']|'')*)' -ErrorAction Stop; & '((?:[^']|'')*)' '-e' '(?:[^']|'')*' '([A-Za-z0-9+/=]+)'\s*$/u.exec(
                  queryLine,
                );
              expect(transport).not.toBeNull();
              expect(transport![1].replaceAll("''", "'")).toBe(
                toPortablePath(rootDir),
              );
              expect(transport![2].replaceAll("''", "'")).toBe(
                toPortablePath(process.execPath),
              );
              expect(
                JSON.parse(
                  Buffer.from(transport![3], 'base64').toString('utf8'),
                ),
              ).toEqual(expectedArguments);
            } else {
              expect(queryLine).toMatch(/^Query: /u);
              expect(parsePosix(queryLine.slice('Query: '.length))).toEqual([
                toPortablePath(process.execPath),
                ...expectedArguments,
              ]);
            }
            expect(await readFile(lastRunPath, 'utf8')).toBe(seedSnapshot);

            return {
              expectedConfigPath: options.expectedConfigPath,
              expectedTask,
              invocationId: invocationId!,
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
            const expectedIssues = expect.arrayContaining([
              expect.objectContaining({
                code: expect.any(String),
                filePath: expect.any(String),
                reason: expect.any(String),
                task: expectedTask,
              }),
            ]);
            expect(payload.issues).toEqual(expectedIssues);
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
    60_000,
  );

  it('keeps the completed snapshot but fails issue queries closed when a running check is terminated', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const barrierScript = path.join(rootDir, 'slow-check.cjs');
      const configPath = path.join(rootDir, 'limina.config.mjs');
      const markerPath = path.join(rootDir, 'slow-check.started');
      const lastRunPath = path.join(rootDir, '.limina/check/last-run.json');
      let checkProcessPid: number | undefined;
      let commandPid: number | undefined;

      await writeText(
        barrierScript,
        [
          "const { writeFileSync } = require('node:fs');",
          'const markerPath = process.argv[2];',
          'if (!markerPath) process.exit(98);',
          'writeFileSync(markerPath, JSON.stringify({ commandPid: process.pid, parentPid: process.ppid }));',
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
      );
      await writeText(
        configPath,
        `export default ${JSON.stringify({
          pipelines: {
            slow: [
              {
                args: [barrierScript, markerPath],
                command: process.execPath,
                type: 'command',
              },
            ],
          },
        })};\n`,
      );
      await writeText(
        lastRunPath,
        stringifyConfig({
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
      );
      const completedCheck = await readFile(lastRunPath, 'utf8');
      const child = spawn(process.execPath, [cliPath, 'check', 'slow'], {
        cwd: rootDir,
        env: { ...process.env, CI: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.resume();
      child.stderr.resume();
      const closed = new Promise<void>((resolve) => {
        child.once('close', () => resolve());
        child.once('error', () => resolve());
      });

      try {
        await vi.waitFor(
          () => {
            expect(existsSync(markerPath)).toBe(true);
          },
          // This fixture boots the source CLI through tsx before the command starts.
          { timeout: 20_000 },
        );
        const processInfo = JSON.parse(await readFile(markerPath, 'utf8')) as {
          commandPid: number;
          parentPid: number;
        };
        checkProcessPid = processInfo.parentPid;
        commandPid = processInfo.commandPid;
        expect(() => process.kill(checkProcessPid!, 'SIGKILL')).not.toThrow();
        if (Number.isSafeInteger(commandPid)) {
          try {
            process.kill(commandPid, 'SIGKILL');
          } catch {
            // The command child may exit when its Limina parent is terminated.
          }
        }
        await closed;

        expect(await readFile(lastRunPath, 'utf8')).toBe(completedCheck);
        await expect(
          execFileAsync(
            process.execPath,
            [cliPath, 'check', '--issues', '--format', 'json'],
            {
              cwd: rootDir,
              env: { ...process.env, CI: 'true' },
            },
          ),
        ).rejects.toMatchObject({
          code: 1,
          stdout: expect.stringContaining('"status": "interrupted"'),
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await closed;
        }
        if (checkProcessPid && Number.isSafeInteger(checkProcessPid)) {
          try {
            process.kill(checkProcessPid, 'SIGKILL');
          } catch {
            // The check process was expected to be terminated above.
          }
        }
        if (commandPid && Number.isSafeInteger(commandPid)) {
          try {
            process.kill(commandPid, 'SIGKILL');
          } catch {
            // The command child may already have exited with its Limina parent.
          }
        }
      }
    });
  }, 60_000);

  it('keeps concurrent checker failure invocations isolated', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const barrierDirectory = path.join(rootDir, 'barrier');
      const configPath = path.join(rootDir, 'limina.config.mjs');
      const lastRunPath = path.join(rootDir, '.limina/check/last-run.json');

      await writeText(
        path.join(rootDir, 'packages/b/src/index.ts'),
        'export const value = 2;\n',
      );
      await writeText(
        path.join(rootDir, 'packages/b/tsconfig.lib.json'),
        stringifyConfig({
          liminaOptions: { outputs: {} },
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDir, 'packages/b/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );
      const checkerConfig = {
        scope: { checkers: { tsc: { include: ['packages/*/tsconfig.json'] } } },
      };
      // This case races issue writers. Prepare their shared artifact revision
      // first so cold materialization cannot reject one before its compiler runs.
      await writeText(
        configPath,
        `export default ${JSON.stringify(checkerConfig)};`,
      );
      const preflight = new LiminaPreflightManager({
        config: await loadConfig({ configPath }),
      });
      try {
        await preflight.ensureGeneratedArtifactsMaterialized();
      } finally {
        preflight.dispose();
      }
      await writeText(
        configPath,
        [
          "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          'const barrierDir = process.env.LIMINA_TEST_BARRIER_DIR;',
          'const name = process.env.LIMINA_TEST_BARRIER_NAME;',
          "if (!barrierDir || !['pkg', 'b'].includes(name)) throw new Error('missing barrier participant');",
          'mkdirSync(barrierDir, { recursive: true });',
          "writeFileSync(join(barrierDir, name + '-started'), name);",
          'await new Promise((resolve, reject) => {',
          '  const deadline = Date.now() + 10000;',
          '  const timer = setInterval(() => {',
          "    if (existsSync(join(barrierDir, 'pkg-started')) && existsSync(join(barrierDir, 'b-started'))) {",
          '      clearInterval(timer);',
          "      writeFileSync(join(barrierDir, name + '-released'), name);",
          '      resolve();',
          '    } else if (Date.now() > deadline) {',
          '      clearInterval(timer);',
          "      reject(new Error('checker CLI startup barrier timed out'));",
          '    }',
          '  }, 10);',
          '});',
          `export default ${JSON.stringify(checkerConfig)};\n`,
        ].join('\n'),
      );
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
      await writeText(
        lastRunPath,
        stringifyConfig({
          command: 'limina check',
          createdAt: '2026-07-17T00:00:00.000Z',
          issues: [],
          status: 'completed',
          version: CHECK_ISSUE_SNAPSHOT_VERSION,
        }),
      );
      const seedSnapshot = await readFile(lastRunPath, 'utf8');

      const runChecker = async (config: string) => {
        try {
          await execFileAsync(
            process.execPath,
            [cliPath, '--config', configPath, 'checker', 'build', config],
            {
              cwd: rootDir,
              env: {
                ...process.env,
                CI: 'true',
                LIMINA_TEST_BARRIER_DIR: barrierDirectory,
                LIMINA_TEST_BARRIER_NAME: config.includes('/pkg/')
                  ? 'pkg'
                  : 'b',
              },
            },
          );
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
  }, 45_000);

  it('prints only the current check result when two checks finish concurrently', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-concurrent-checks-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );
    const barrierScript = path.join(rootDirectory, 'check-barrier.cjs');
    const barrierDirectory = path.join(rootDirectory, 'barrier');

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({ name: 'root', private: true }),
      );
      await writeText(
        barrierScript,
        [
          "const { existsSync, mkdirSync, writeFileSync } = require('node:fs');",
          "const { join } = require('node:path');",
          'const [name, barrierDir] = process.argv.slice(2);',
          'const run = process.env.LIMINA_TEST_RUN;',
          'if (!name || !barrierDir || !run) process.exit(98);',
          'mkdirSync(barrierDir, { recursive: true });',
          'writeFileSync(join(barrierDir, `${run}-${name}`), name);',
          'const deadline = Date.now() + 10000;',
          'const timer = setInterval(() => {',
          "  const ready = ['ALPHA_RESULT', 'BETA_RESULT'].every((item) => existsSync(join(barrierDir, `${run}-${item}`)));",
          '  if (ready) {',
          '    clearInterval(timer);',
          "    process.exit(name === 'ALPHA_RESULT' ? 7 : 8);",
          '  }',
          '  if (Date.now() > deadline) {',
          '    clearInterval(timer);',
          '    process.exit(99);',
          '  }',
          '}, 10);',
          '',
        ].join('\n'),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify({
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
        })};\n`,
      );

      const runCheck = async (pipeline: 'alpha' | 'beta', run: string) => {
        try {
          await execFileAsync(process.execPath, [cliPath, 'check', pipeline], {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
              LIMINA_TEST_RUN: run,
            },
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

      let stableTaskQuery: { code?: number; stderr?: string; stdout?: string };
      try {
        const queryResult = await execFileAsync(
          process.execPath,
          [
            cliPath,
            'check',
            '--issues',
            '--task',
            'command',
            '--format',
            'json',
          ],
          {
            cwd: rootDirectory,
            env: { ...process.env, CI: 'true' },
          },
        );
        stableTaskQuery = { ...queryResult, code: 0 };
      } catch (error) {
        stableTaskQuery = error as {
          code?: number;
          stderr?: string;
          stdout?: string;
        };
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
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 45_000);

  it('runs managed output build from the public command', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        const result = await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDir, 'limina.config.mjs'),
            'build',
            'packages/pkg/tsconfig.lib.json',
          ],
          {
            cwd: rootDir,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
        const tscArguments = await readFile(
          path.join(rootDir, 'tsc-args.txt'),
          'utf8',
        );

        expect(result.stdout).toContain('limina build');
        expect(result.stdout).toContain('limina build passed');
        expect(tscArguments).toContain(
          '.limina/tsconfig/checkers/tsc/outputs/projects/packages/pkg/tsconfig.lib.output.json',
        );
      },
      { noLib: true },
    );
  }, 60_000);

  it('rejects rootDir-escaping effective emit paths before public managed build spawn', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const externalMarker = path.join(rootDir, 'external/marker.txt');
      await writeText(externalMarker, 'external marker bytes\n');
      await writeText(
        path.join(rootDir, 'packages/pkg/outside.ts'),
        'export const outside = 1;\n',
      );
      await writeText(
        path.join(rootDir, 'packages/pkg/tsconfig.lib.json'),
        stringifyConfig({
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
      );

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
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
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
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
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
        await writeText(externalMarker, 'external marker bytes\n');
        await writeText(
          path.join(rootDir, 'packages/pkg/tsconfig.base.json'),
          stringifyConfig({
            compilerOptions: { outFile: bundlePath },
          }),
        );
        await writeText(
          path.join(rootDir, 'packages/pkg/tsconfig.lib.json'),
          stringifyConfig({
            compilerOptions: {
              ...buildCompilerOptions,
              noEmit: true,
            },
            extends: './tsconfig.base.json',
            include: ['src/**/*.ts'],
            liminaOptions: { outputs: {} },
          }),
        );

        const output = await runCliExpectFailure({
          args: arguments_,
          cliPath,
          rootDir,
        });

        expect(output).toContain('outFile');
        await expect(
          readFile(path.join(rootDir, 'tsc-args.txt')),
        ).rejects.toMatchObject({
          code: 'ENOENT',
        });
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
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
            outFile: path.join(rootDir, 'packages/pkg/dist/bundle.js'),
          },
          include: ['src/**/*.ts'],
          liminaOptions: {
            outputs: { outDir: './dist', rootDir: './src' },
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
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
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
          stringifyConfig({
            compilerOptions: {
              ...buildCompilerOptions,
              noEmit: true,
            },
            include: ['src/**/*.ts'],
            liminaOptions: {
              outputs: { outDir: './dist', rootDir: './src' },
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
        ).rejects.toMatchObject({
          code: 'ENOENT',
        });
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
          ).rejects.toMatchObject({
            code: 'ENOENT',
          });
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
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(markerPath, 'utf8')).resolves.toBe(
        'external marker bytes\n',
      );
    });
  });

  it('runs raw build with the requested preset from the public command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      await writeText(
        path.join(rootDir, 'packages/raw/src/index.vue'),
        '<script setup lang="ts"></script>\n',
      );
      await writeText(
        path.join(rootDir, 'packages/raw/tsconfig.raw.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.vue'],
        }),
      );

      await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'build',
          'packages/raw/tsconfig.raw.json',
          '--raw',
          '--preset',
          'vue-tsc',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      const vueTscArguments = await readFile(
        path.join(rootDir, 'vue-tsc-args.txt'),
        'utf8',
      );

      expect(vueTscArguments).toContain('packages/raw/tsconfig.raw.json');
    });
  });

  it('passes watch flags through checker build from the public command', async () => {
    await withCliBuildFixture(
      async ({ cliPath, rootDir }) => {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDir, 'limina.config.mjs'),
            'checker',
            'build',
            'packages/pkg/tsconfig.lib.json',
            '-w',
          ],
          {
            cwd: rootDir,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
        const watchTscArguments = await readFile(
          path.join(rootDir, 'tsc-args.txt'),
          'utf8',
        );

        expect(watchTscArguments).toContain('--watch');
        expect(watchTscArguments).toContain('--preserveWatchOutput');
      },
      { noLib: true },
    );
  }, 60_000);

  it('hides checker build process output from the check command', async () => {
    await withCliBuildFixture(async ({ cliPath, rootDir }) => {
      const secretError = 'SECRET_CHECKER_BUILD_FAILURE';

      // This numeric fixture observes process reporting, not library checking.
      const projectPath = path.join(rootDir, 'packages/pkg/tsconfig.lib.json');
      const project = JSON.parse(await readFile(projectPath, 'utf8'));
      project.compilerOptions.noLib = true;
      await writeText(projectPath, stringifyConfig(project));
      await writeText(
        path.join(rootDir, 'packages/pkg/package.json'),
        stringifyConfig({
          exports: {
            '.': './src/index.ts',
          },
          name: '@example/pkg',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
      );
      await writeBinShim(
        rootDir,
        'tsc',
        [
          "const { writeFileSync } = require('node:fs');",
          "writeFileSync('checker-started.txt', 'started');",
          `process.stderr.write(${JSON.stringify(`${secretError}\n`)});`,
          'process.exit(2);',
          '',
        ].join('\n'),
      );

      let stdout: string;
      let stderr: string;

      try {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDir, 'limina.config.mjs'),
            'check',
          ],
          {
            cwd: rootDir,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
        throw new Error('Expected limina check to fail.');
      } catch (error) {
        expect(error).toMatchObject({
          code: 1,
        });
        stdout =
          typeof (error as { stdout?: unknown }).stdout === 'string'
            ? (error as { stdout: string }).stdout
            : '';
        stderr =
          typeof (error as { stderr?: unknown }).stderr === 'string'
            ? (error as { stderr: string }).stderr
            : '';
      }

      expect(
        await readFile(path.join(rootDir, 'checker-started.txt'), 'utf8'),
      ).toBe('started');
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
    });
  }, 30_000);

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
      ['checker', 'typecheck', '--watch'],
      'checker typecheck does not accept --watch; rerun it after source config, parser package, generated type, or framework source changes.',
    ],
    [
      ['build', 'packages/pkg/tsconfig.lib.json', '--raw'],
      'limina build --raw requires --preset.',
    ],
    ...['vue-tsgo', 'svelte-check'].map(
      (preset) =>
        [
          [
            'build',
            'packages/pkg/tsconfig.lib.json',
            '--raw',
            '--preset',
            preset,
          ],
          `Invalid build --preset "${preset}". Expected one of: tsc, vue-tsc, tsgo.`,
        ] as const,
    ),
  ] as const)(
    'rejects removed and invalid checker build options from the public command: %j',
    async (arguments_, diagnostic) => {
      const cliPath = fileURLToPath(
        new URL('../../bin/limina.js', import.meta.url),
      );
      let failure:
        | { code?: number; stderr?: string; stdout?: string }
        | undefined;
      try {
        await execFileAsync(process.execPath, [cliPath, ...arguments_]);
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
    30_000,
  );

  it('runs source check from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - app\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          name: 'app',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['app/tsconfig.json'],
                },
              },
            },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'tsconfig.build.json'),
        stringifyConfig({
          files: [],
          references: [
            {
              path: './app/tsconfig.lib.dts.json',
            },
          ],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          name: '@example/app',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.lib.dts.json'),
        stringifyConfig({
          compilerOptions: buildCompilerOptions,
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.lib.json'),
        stringifyConfig({
          liminaOptions: {
            outputs: {},
          },
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );

      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'source',
          'check',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      expect(result.stdout).toContain('limina source check');
      expect(result.stdout).toContain('limina source passed');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('hard-fails standalone source check when isolated Knip resolution is missing', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-knip-missing-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = await createIsolatedLiminaCli(rootDirectory);
    const configPath = path.join(rootDirectory, 'limina.config.mjs');

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - app\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({ name: 'root', private: true }),
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({ name: '@example/app', private: true }),
      );
      await writeText(
        configPath,
        `export default {source: { knip: true }};
`,
      );

      let failure:
        | { code?: number; stderr?: string; stdout?: string }
        | undefined;
      try {
        await execFileAsync(
          process.execPath,
          [cliPath, '--config', configPath, 'source', 'check'],
          {
            cwd: rootDirectory,
            env: { ...process.env, CI: 'true' },
          },
        );
      } catch (error) {
        failure = error as typeof failure;
      }

      expect(failure?.code).toBe(1);
      const output = stripAnsi(
        `${failure?.stdout ?? ''}\n${failure?.stderr ?? ''}`,
      );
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
      const expectedIssues = expect.arrayContaining([
        expect.objectContaining({
          code: 'LIMINA_SOURCE_CHECK_FAILED',
          reason: expect.stringContaining('Missing Limina runtime dependency:'),
          task: 'source:check',
        }),
      ]);
      expect(invocation.issues).toEqual(expectedIssues);

      const sourceSnapshot = JSON.parse(
        await readFile(
          path.join(rootDirectory, '.limina/source-check/last-run.json'),
          'utf8',
        ),
      ) as { issues: unknown[]; status: string };
      expect(sourceSnapshot).toMatchObject({ issues: [], status: 'not-run' });

      const query = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          configPath,
          'check',
          '--issues',
          '--invocation',
          invocationId!,
          '--format',
          'json',
        ],
        {
          cwd: rootDirectory,
          env: { ...process.env, CI: 'true' },
        },
      );
      const queryPayload = JSON.parse(query.stdout) as {
        issues: { code: string; reason?: string; task?: string }[];
      };
      const expectedQueryIssues = expect.arrayContaining([
        expect.objectContaining({
          code: 'LIMINA_SOURCE_CHECK_FAILED',
          reason: expect.stringContaining('Missing Limina runtime dependency:'),
          task: 'source:check',
        }),
      ]);
      expect(queryPayload.issues).toEqual(expectedQueryIssues);
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 40_000);

  it('prints source and Proof issue filters from the last run', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-issues-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - app\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          name: 'app',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['app/tsconfig.json'],
                },
              },
            },
            graph: { rules: {} },
            source: {
              knip: true,
            },
            proof: { allowlist: [] },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          exports: {
            '.': './src/index.ts',
          },
          name: '@example/app',
          scripts: {
            build: 'limina build tsconfig.json',
          },
          type: 'module',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/src/theme/dead.ts'),
        'export const deadValue = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.lib.dts.json'),
        stringifyConfig({
          compilerOptions: buildCompilerOptions,
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [
            {
              path: './tsconfig.lib.json',
            },
          ],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.lib.json'),
        stringifyConfig({
          liminaOptions: {
            outputs: {},
          },
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );

      let checkFailureStdout = '';

      try {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'check',
          ],
          {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
        throw new Error('Expected limina check to fail.');
      } catch (error) {
        expect(error).toMatchObject({
          code: 1,
        });
        checkFailureStdout =
          typeof (error as { stdout?: unknown }).stdout === 'string'
            ? (error as { stdout: string }).stdout
            : '';
      }
      const checkFailurePlainStdout = stripAnsi(checkFailureStdout);
      const normalizedCheckFailureStdout = checkFailurePlainStdout
        .replaceAll(/\s*│\s*/gu, ' ')
        .replaceAll(/\s+/gu, ' ');

      expect(checkFailurePlainStdout).toContain('Limina check summary');
      expect(checkFailurePlainStdout).not.toContain('Result: FAILED');
      expect(checkFailurePlainStdout).not.toContain('Blocked at: source:check');
      expect(checkFailurePlainStdout).toContain(
        'Executed tasks: 4 / 5 (1 disabled)',
      );
      expect(checkFailurePlainStdout).toContain('Passed tasks: 2 / 4');
      expect(checkFailurePlainStdout).toContain('◇ checker:typecheck');
      expect(checkFailurePlainStdout).toContain('✕ source:check');
      expect(checkFailurePlainStdout).toContain('✕ knip source usage');
      expect(checkFailurePlainStdout).toContain('Next commands:');
      expect(normalizedCheckFailureStdout).toContain(
        'check --issues --verbose',
      );
      expect(checkFailurePlainStdout).not.toContain('Source check summary');

      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default () => { throw new Error("config executed"); };
`,
      );
      const [explicitQuery, defaultNestedQuery] = await Promise.all([
        execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            '--config-loader',
            'unavailable',
            '--mode',
            'must-not-run',
            'check',
            '--issues',
            '--format',
            'json',
          ],
          {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        ),
        execFileAsync(
          process.execPath,
          [cliPath, 'check', '--issues', '--format', 'json'],
          {
            cwd: path.join(rootDirectory, 'app/src'),
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        ),
      ]);

      expect(JSON.parse(explicitQuery.stdout)).toMatchObject({ issueCount: 2 });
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

      expect(JSON.parse(missingConfigQuery)).toMatchObject({
        issueCount: 2,
      });

      const plainResult = stripAnsi(result);

      expect(plainResult).toContain('Limina check issue summary');
      expect(plainResult).toContain('Matched: 2 / 2 issues');
      expect(plainResult).toContain('Command: limina check');
      expect(plainResult).toContain('Issue overview:');
      expect(plainResult).toContain('source:check (1)');
      expect(plainResult).toContain('proof:check (1)');
      expect(plainResult).toContain('Packages: @example/app (1)');
      expect(plainResult).toContain('1  LIMINA_SOURCE_UNUSED_MODULE');
      expect(plainResult).toContain('Next commands:');
      const normalizedResult = plainResult
        .replaceAll(/\s*│\s*/gu, ' ')
        .replaceAll(/\s+/gu, ' ');
      expect(normalizedResult).toContain(
        'check --issues --task proof:check --rule LIMINA_PROOF_DEFAULT_TSCONFIG_INVALID',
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
        overview: {
          issueCount: 2,
        },
      });
      expect(jsonPayload.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'LIMINA_SOURCE_UNUSED_MODULE',
            tool: 'knip',
          }),
          expect.objectContaining({
            code: 'LIMINA_PROOF_DEFAULT_TSCONFIG_INVALID',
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
        code: 'LIMINA_PROOF_DEFAULT_TSCONFIG_INVALID',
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
      const normalizedUnmatchedRuleOutput = plainUnmatchedRuleOutput
        .replaceAll(/\s*│\s*/gu, ' ')
        .replaceAll(/\s+/gu, ' ');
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
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 40_000);

  it('supports bounded human issue views while keeping machine output complete', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-issues-limit-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    await writeText(
      path.join(rootDirectory, 'limina.config.mjs'),
      `export default {};
`,
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({ name: 'root', private: true }),
      );
      await writeText(
        path.join(rootDirectory, '.limina/check/last-run.json'),
        stringifyConfig({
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
      );
      const invocationId = '00000000-0000-4000-8000-000000000000';
      await writeText(
        path.join(
          rootDirectory,
          '.limina/check/invocations',
          `${invocationId}.json`,
        ),
        stringifyConfig({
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
      );

      const runIssues = (flags: CheckFlags = {}) =>
        captureIssueInventory({
          cwd: rootDirectory,
          flags: {
            issues: true,
            ...flags,
          },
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
      const normalizedInvocation = stripAnsi(invocation)
        .replaceAll(/\s*│\s*/gu, ' ')
        .replaceAll(/\s+/gu, ' ');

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
      expect(normalizedInvocation).toContain(
        `check --issues --invocation ${invocationId}`,
      );
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 40_000);

  it('validates issue limits before reading a workspace or snapshot', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-limit-invalid-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );
    const environment = { ...process.env, CI: 'true' };
    const run = (arguments_: readonly string[]) =>
      execFileAsync(process.execPath, [cliPath, 'check', ...arguments_], {
        cwd: rootDirectory,
        env: environment,
      });

    try {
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
        expect(run(['--issues', '--limit', '0'])).rejects.toMatchObject({
          stderr: expect.stringContaining('Invalid check --issues --limit "0"'),
        }),
        expect(run(['--limit', '20'])).rejects.toMatchObject({
          stderr: expect.stringContaining(
            '`--invocation`, and `--limit` require --issues.',
          ),
        }),
      ]);
    } finally {
      await rm(rootDirectory, { force: true, recursive: true });
    }
  }, 40_000);

  it('reports missing and invalid check issue inventory requests', async () => {
    const { cliPath, rootDir } = await createIssueCliFixture();

    try {
      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      expect(result.stdout).toContain('No check issue snapshot found.');
      const missingTaskHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--task',
          '--help',
        ],
        {
          cwd: rootDir,
          env: { ...process.env, CI: 'true' },
        },
      );
      const missingTaskHelpPlainStdout = stripAnsi(
        missingTaskHelpResult.stdout,
      );
      for (const task of PUBLIC_CHECK_ISSUE_TASKS) {
        expect(missingTaskHelpPlainStdout).toContain(`- ${task}  0 issues`);
      }

      await expect(
        execFileAsync(
          process.execPath,
          [cliPath, 'check', '--issues', '--invocation', 'not-a-uuid'],
          {
            cwd: rootDir,
            env: { ...process.env, CI: 'true' },
          },
        ),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          'Invalid standalone issue invocation ID: not-a-uuid.',
        ),
      });
      const missingInvocationId = '00000000-0000-4000-8000-000000000000';
      await expect(
        execFileAsync(
          process.execPath,
          [cliPath, 'check', '--issues', '--invocation', missingInvocationId],
          {
            cwd: rootDir,
            env: { ...process.env, CI: 'true' },
          },
        ),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining(
          `No standalone issue invocation found for ${missingInvocationId}.`,
        ),
      });
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  }, 60_000);

  it('lists check issue filters for an empty snapshot', async () => {
    const { cliPath, rootDir } = await createIssueCliFixture();

    try {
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

      const emptyTaskHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          '--config-loader',
          'native',
          'check',
          '--issues',
          '--task',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const emptyTaskHelpPlainStdout = stripAnsi(emptyTaskHelpResult.stdout);
      expect(emptyTaskHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(emptyTaskHelpPlainStdout).toContain('Check issue tasks:');
      for (const task of PUBLIC_CHECK_ISSUE_TASKS) {
        expect(emptyTaskHelpPlainStdout).toContain(`- ${task}  0 issues`);
      }
      expect(emptyTaskHelpPlainStdout).not.toContain(
        'No task filters are available',
      );

      const emptyPackageHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--package',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const emptyPackageHelpPlainStdout = stripAnsi(
        emptyPackageHelpResult.stdout,
      );
      expect(emptyPackageHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(emptyPackageHelpPlainStdout).toContain('Check issue packages:');
      expect(emptyPackageHelpPlainStdout).toContain(
        'No package filters are available',
      );

      const emptyShortPackageHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '-p',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const emptyShortPackageHelpPlainStdout = stripAnsi(
        emptyShortPackageHelpResult.stdout,
      );
      expect(emptyShortPackageHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(emptyShortPackageHelpPlainStdout).toContain(
        'Check issue packages:',
      );
      expect(emptyShortPackageHelpPlainStdout).toContain(
        'No package filters are available',
      );

      const emptyCheckerHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--checker',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const emptyCheckerHelpPlainStdout = stripAnsi(
        emptyCheckerHelpResult.stdout,
      );
      expect(emptyCheckerHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(emptyCheckerHelpPlainStdout).toContain('Check issue checkers:');
      expect(emptyCheckerHelpPlainStdout).toContain(
        'No checker filters are available',
      );
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  }, 60_000);

  it('lists check issue filters for a populated snapshot', async () => {
    const { cliPath, rootDir } = await createIssueCliFixture();

    try {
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

      const ruleHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--rule',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const ruleHelpPlainStdout = stripAnsi(ruleHelpResult.stdout);
      expect(ruleHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(ruleHelpPlainStdout).toContain('Supported check issue rules:');
      expect(ruleHelpPlainStdout).toContain('source:check');
      expect(ruleHelpPlainStdout).toContain(
        'LIMINA_SOURCE_TSCONFIG_GOVERNANCE',
      );
      expect(ruleHelpPlainStdout).toContain(
        'source tsconfig is missing or outside checker governance',
      );
      expect(ruleHelpPlainStdout).not.toContain('Usage:');

      const taskHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--task',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const taskHelpPlainStdout = stripAnsi(taskHelpResult.stdout);
      expect(taskHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(taskHelpPlainStdout).toContain('Check issue tasks:');
      expect(taskHelpPlainStdout).toContain('- checker:build  1 issue');
      expect(taskHelpPlainStdout).toContain('- command  0 issues');
      expect(taskHelpPlainStdout).toContain('- package:check  0 issues');
      expect(taskHelpPlainStdout).toContain('- release:check  0 issues');

      const packageHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--package',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const packageHelpPlainStdout = stripAnsi(packageHelpResult.stdout);
      expect(packageHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(packageHelpPlainStdout).toContain('Check issue packages:');
      expect(packageHelpPlainStdout).toContain('- @example/app  1 issue');

      const checkerHelpResult = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDir, 'limina.config.mjs'),
          'check',
          '--issues',
          '--checker',
          '--help',
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const checkerHelpPlainStdout = stripAnsi(checkerHelpResult.stdout);
      expect(checkerHelpResult.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(checkerHelpPlainStdout).toContain('Check issue checkers:');
      expect(checkerHelpPlainStdout).toContain('- tsc  1 issue');
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  }, 60_000);

  it('rejects invalid check issue command options', async () => {
    const { cliPath, rootDir } = await createIssueCliFixture();

    try {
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
      await Promise.all([
        expect(
          execFileAsync(process.execPath, [
            cliPath,
            'check',
            '--issues',
            '--tool',
            'knip',
          ]),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining('Unknown option `--tool`'),
        }),
        expect(
          execFileAsync(process.execPath, [
            cliPath,
            'check',
            '--issues',
            '--fixes',
          ]),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining('Unknown option `--fixes`'),
        }),
        expect(
          execFileAsync(process.execPath, [
            cliPath,
            'check',
            '--issues',
            '--details',
          ]),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining('Unknown option `--details`'),
        }),
      ]);
      try {
        await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDir, 'limina.config.mjs'),
            'check',
            '--issues',
            '--rule',
            'LIMINA_NOT_A_REAL_RULE',
          ],
          {
            cwd: rootDir,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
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
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  }, 60_000);

  it('does not import config while reading checker filter help', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-auto-issues-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    await writeText(path.join(rootDirectory, 'package.json'), '{}\n');
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - app\n',
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        'throw new Error("config must not execute");\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          name: 'app',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.json'),
        stringifyConfig({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      );

      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'check',
          '--issues',
          '--checker',
          '--help',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const plainStdout = stripAnsi(result.stdout);

      expect(result.stdout).toContain(`${ANSI_ESCAPE}[`);
      expect(plainStdout).toContain('No check issue snapshot found.');
      expect(plainStdout).not.toContain('config must not execute');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('runs release check with repeated package filters from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-release-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    await writeText(path.join(rootDirectory, 'package.json'), '{}\n');
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    async function writePackage(packageName: string): Promise<void> {
      const packageDirectoryName = packageName.split('/').at(-1) ?? packageName;
      const packageDirectory = path.join(
        rootDirectory,
        'packages',
        packageDirectoryName,
      );
      const outDirectory = path.join(packageDirectory, 'dist');

      await writeText(
        path.join(packageDirectory, 'package.json'),
        stringifyConfig({
          name: packageName,
          version: '1.0.0',
        }),
      );
      await writeText(
        path.join(packageDirectory, 'src/index.ts'),
        'export {};\n',
      );
      await writeText(
        path.join(outDirectory, 'package.json'),
        stringifyConfig({
          exports: {
            '.': './index.js',
          },
          license: 'MIT',
          name: packageName,
          types: './index.d.ts',
          version: '1.0.0',
        }),
      );
      await writeText(
        path.join(outDirectory, 'index.js'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(outDirectory, 'README.md'),
        '# Example package\n',
      );
      await writeText(path.join(outDirectory, 'LICENSE.md'), 'MIT\n');
    }

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writePackage('@example/a');
      await writePackage('@example/b');
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            package: {
              entries: [
                {
                  name: '@example/a',
                  outDir: 'packages/a/dist',
                },
                {
                  name: '@example/b',
                  outDir: 'packages/b/dist',
                },
              ],
            },
          },
          null,
          2,
        )};\n`,
      );

      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'release',
          'check',
          '--package',
          '@example/a',
          '--package',
          '@example/b',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      expect(result.stdout).toContain('limina release check');
      expect(result.stdout).toContain('limina release passed');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 30_000);

  it('prints standalone graph check verbose issue details from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-graph-verbose-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['packages/**/tsconfig.json'],
                },
              },
            },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/package.json'),
        stringifyConfig({
          dependencies: {
            '@example/b': 'workspace:*',
          },
          name: '@example/a',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/src/index.ts'),
        "import { value } from '@example/b';\nexport const appValue = value;\n",
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/package.json'),
        stringifyConfig({
          exports: {
            '.': './src/index.ts',
          },
          name: '@example/b',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );

      let result: { code?: number; output: string };
      try {
        const { stderr, stdout } = await execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'graph',
            'check',
            '--verbose',
          ],
          {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        );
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

      expect(result.code).toBe(1);
      expect(result.output).toContain('Graph check summary');
      expect(result.output).toContain('details:');
      // With no installed package, the checker has no target to reference.
      expect(result.output).toContain('Unresolved workspace import');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 30_000);

  it('exports the dependency graph to stdout from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-graph-export-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['packages/**/tsconfig.json'],
                },
              },
            },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/package.json'),
        stringifyConfig({
          dependencies: {
            '@example/b': 'workspace:*',
          },
          name: '@example/a',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/src/index.ts'),
        "import { value } from '@example/b';\nexport const appValue = value;\n",
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/package.json'),
        stringifyConfig({
          exports: {
            '.': './src/index.ts',
          },
          name: '@example/b',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );

      await linkSemanticWorkspacePackages(rootDirectory, ['b']);
      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'graph',
          'export',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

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
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('runs graph prepare from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-graph-prepare-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - app\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/package.json'),
        stringifyConfig({
          name: 'app',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['app/tsconfig.json'],
                },
              },
            },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'app/node.ts'),
        'export const nodeValue = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'app/runtime.ts'),
        "import { nodeValue } from './node';\nexport const runtimeValue = nodeValue;\n",
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.node.json'),
        stringifyConfig({
          compilerOptions: buildCompilerOptions,
          include: ['node.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.runtime.json'),
        stringifyConfig({
          compilerOptions: buildCompilerOptions,
          include: ['runtime.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'app/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [
            {
              path: './tsconfig.node.json',
            },
            {
              path: './tsconfig.runtime.json',
            },
          ],
        }),
      );

      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'graph',
          'prepare',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );

      expect(result.stdout).toContain('limina graph prepare');
      expect(result.stdout).toContain('limina graph passed');
      expect(
        await readFile(
          path.join(
            rootDirectory,
            '.limina/tsconfig/checkers/tsc/projects/app/tsconfig.runtime.dts.json',
          ),
          'utf8',
        ),
      ).toContain('"path": "./tsconfig.node.dts.json"');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('exports an artifact dependency graph to an output file', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-graph-export-output-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
        }),
      );
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default ${JSON.stringify(
          {
            scope: {
              checkers: {
                tsc: {
                  include: ['packages/**/tsconfig.json'],
                },
              },
            },
          },
          null,
          2,
        )};\n`,
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/package.json'),
        stringifyConfig({
          dependencies: {
            '@example/b': 'workspace:*',
          },
          name: '@example/a',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/src/index.ts'),
        "import { runtimeValue } from '@example/b/runtime';\nexport const value = runtimeValue;\n",
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/a/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/package.json'),
        stringifyConfig({
          exports: {
            './runtime': {
              default: './dist/runtime.js',
              types: './dist/runtime.d.ts',
            },
          },
          name: '@example/b',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/dist/runtime.d.ts'),
        'export declare const runtimeValue = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/dist/runtime.js'),
        'export const runtimeValue = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/src/index.ts'),
        'export const sourceValue = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.lib.json'),
        stringifyConfig({
          compilerOptions: {
            ...buildCompilerOptions,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
          liminaOptions: { outputs: { rootDir: './src' } },
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/b/tsconfig.json'),
        stringifyConfig({
          files: [],
          references: [{ path: './tsconfig.lib.json' }],
        }),
      );

      await linkSemanticWorkspacePackages(rootDirectory, ['b']);
      const result = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--config',
          path.join(rootDirectory, 'limina.config.mjs'),
          'graph',
          'export',
          '--view',
          'artifact',
          '--output',
          'dependency-graph.json',
        ],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const graph = JSON.parse(
        await readFile(
          path.join(rootDirectory, 'dependency-graph.json'),
          'utf8',
        ),
      ) as { edges: { kind: string }[]; view: string };

      expect(result.stdout).toBe('');
      expect(graph.view).toBe('artifact');
      expect(graph.edges.map((edge) => edge.kind)).toEqual(['artifact']);
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('rejects the removed task orchestrator command from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-nx-generate-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default {};
`,
      );

      await expect(
        execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'nx',
          ],
          {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        ),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('Unknown command "nx".'),
      });
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('rejects removed paths commands from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-paths-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'limina.config.mjs'),
        `export default {};
`,
      );

      await expect(
        execFileAsync(
          process.execPath,
          [
            cliPath,
            '--config',
            path.join(rootDirectory, 'limina.config.mjs'),
            'paths',
            'check',
          ],
          {
            cwd: rootDirectory,
            env: {
              ...process.env,
              CI: 'true',
            },
          },
        ),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('Unknown command'),
      });
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 15_000);

  it('runs init from the public command', async () => {
    const rootDirectoryTemporaryPath = await mkdtemp(
      path.join(tmpdir(), 'limina-cli-init-'),
    );
    const rootDirectory = await realpath(rootDirectoryTemporaryPath);
    const cliPath = fileURLToPath(
      new URL('../../bin/limina.js', import.meta.url),
    );

    try {
      await writeText(
        path.join(rootDirectory, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/*\n',
      );
      await writeText(
        path.join(rootDirectory, 'package.json'),
        stringifyConfig({
          name: 'root',
          private: true,
          type: 'module',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/app/package.json'),
        stringifyConfig({
          name: 'app',
          type: 'module',
        }),
      );
      await writeText(
        path.join(rootDirectory, 'packages/app/src/index.ts'),
        'export const value = 1;\n',
      );
      await writeText(
        path.join(rootDirectory, 'packages/app/tsconfig.json'),
        stringifyConfig({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts'],
        }),
      );

      const result = await execFileAsync(
        process.execPath,
        [cliPath, 'init', '--yes'],
        {
          cwd: rootDirectory,
          env: {
            ...process.env,
            CI: 'true',
          },
        },
      );
      const stdout = stripAnsi(result.stdout);

      expect(stdout).not.toContain('limina init');
      expect(stdout).not.toContain('limina init finished');
      expect(stdout).not.toContain('[start]');
      expect(
        await readFile(path.join(rootDirectory, 'limina.config.mts'), 'utf8'),
      ).toContain('auto: {');
      expect(
        await readFile(path.join(rootDirectory, 'limina.config.mts'), 'utf8'),
      ).toContain('exclude: []');
      expect(
        await readFile(path.join(rootDirectory, 'limina.config.mts'), 'utf8'),
      ).not.toContain('include:');
      expect(
        await readFile(path.join(rootDirectory, '.gitignore'), 'utf8'),
      ).toContain('.limina/');
    } finally {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    }
  }, 30_000);
});

describe('CLI command help exit status', () => {
  it.each([
    ['--help'],
    ['release', '--help'],
    ['release', 'check', '--help'],
    ['graph', 'export', '-h'],
    ['checker', 'typecheck', '--help'],
    ['--help', 'source', 'check'],
  ])('prints help without loading configuration: %j', async (...arguments_) => {
    const root = await mkdtemp(path.join(tmpdir(), 'limina-help-'));
    try {
      await writeFile(
        path.join(root, 'limina.config.mts'),
        "throw new Error('help imported config');",
      );
      const cli = fileURLToPath(
        new URL('../../bin/limina.js', import.meta.url),
      );
      const result = await execFileAsync(
        process.execPath,
        [cli, ...arguments_],
        {
          cwd: root,
        },
      );
      expect(result.stdout).toContain('Usage:');
      expect(result.stdout.match(/-h, --help/g)).toHaveLength(1);
      expect(result.stderr).not.toContain('limina failed');
      expect(existsSync(path.join(root, '.limina'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['not-a-command'],
    ['not-a-command', '--help'],
    ['graph', 'bad-action'],
  ])('still rejects unknown commands/actions: %j', async (...arguments_) => {
    const cli = fileURLToPath(new URL('../../bin/limina.js', import.meta.url));
    await expect(
      execFileAsync(process.execPath, [cli, ...arguments_]),
    ).rejects.toMatchObject({ code: 1 });
  });
});
