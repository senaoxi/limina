import type { CheckerPackageResolver } from '#checkers';
import type { ResolvedLiminaConfig } from '#config/runner';
import { readAstroTestToolchain } from '@limina/gates/test-support/astro-toolchain';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { LiminaCheckIssue } from '../check-reporting/snapshot';
import { isRunProofCheck } from '../commands/proof';
import {
  runBuild as runBuildCommand,
  type RunBuildOptions,
  runCheckerBuild as runCheckerBuildCommand,
  type RunCheckerBuildOptions,
  runCheckerTypecheck as runCheckerTypecheckCommand,
  type RunCheckerTypecheckOptions,
} from '../commands/typecheck';
import { materializationMarkerRelativePath } from '../core/build-graph/materialization-state';
import * as materializer from '../core/build-graph/materializer';
import { TypecheckLogger } from '../logger';
import { LiminaPreflightManager } from '../preflight';
import type {
  TypecheckRunner,
  TypecheckRunnerResult,
  TypecheckTarget,
} from '../typecheck/targets';
import { createDefaultRunner } from '../typecheck/targets';
import { withFixtureGovernanceRoot } from './helpers/governance-root';
import { createFixturePathResolver, toPortablePath } from './helpers/path';

const requireFromTest = createRequire(import.meta.url);
const tscEntry = requireFromTest.resolve('typescript/bin/tsc');

function resolveInstalledPackageRoot(options: {
  installedName: string;
  packageName: string;
}): string {
  const readPackageName = (manifestPath: string): string | undefined => {
    try {
      return (
        JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string }
      ).name;
    } catch {
      return undefined;
    }
  };
  try {
    const manifestPath = requireFromTest.resolve(
      `${options.installedName}/package.json`,
    );
    if (readPackageName(manifestPath) === options.packageName) {
      return path.dirname(manifestPath);
    }
  } catch {
    // Packages may intentionally hide package.json behind exports.
  }
  let directory = path.dirname(requireFromTest.resolve(options.installedName));
  while (true) {
    if (
      readPackageName(path.join(directory, 'package.json')) ===
      options.packageName
    )
      return directory;
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(
        `Unable to find the ${options.packageName} package root for ${options.installedName}.`,
      );
    }
    directory = parent;
  }
}

async function writeText(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function linkInstalledPackage(options: {
  installedName: string;
  packageName: string;
  rootDir: string;
}): Promise<void> {
  const packageRoot = resolveInstalledPackageRoot({
    installedName: options.installedName,
    packageName: options.packageName,
  });
  const segments = options.packageName.split('/');
  const packageBaseName = segments.pop()!;
  const nodeModulesDirectory = path.join(
    options.rootDir,
    'node_modules',
    ...segments,
  );
  await mkdir(nodeModulesDirectory, { recursive: true });
  await symlink(
    packageRoot,
    path.join(nodeModulesDirectory, packageBaseName),
    'junction',
  );
}

async function linkAstroToolchain(rootDirectory: string): Promise<void> {
  await Promise.all([
    linkInstalledPackage({
      installedName: '@astrojs/check',
      packageName: '@astrojs/check',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'astro',
      packageName: 'astro',
      rootDir: rootDirectory,
    }),
    linkInstalledPackage({
      installedName: 'typescript',
      packageName: 'typescript',
      rootDir: rootDirectory,
    }),
  ]);
}

async function linkVueToolchain(rootDirectory: string): Promise<void> {
  const vueTscPackagePath = requireFromTest.resolve('vue-tsc/package.json');
  const nodeModulesDirectory = path.join(rootDirectory, 'node_modules');

  await mkdir(nodeModulesDirectory, { recursive: true });
  await symlink(
    path.dirname(vueTscPackagePath),
    path.join(nodeModulesDirectory, 'vue-tsc'),
    'junction',
  );
}

async function createFixture(files: Record<string, string>): Promise<{
  cleanup: () => Promise<void>;
  path: ReturnType<typeof createFixturePathResolver>;
  rootDir: string;
}> {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-typecheck-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  const hasAstro = Object.keys(files).some((filePath) =>
    filePath.endsWith('.astro'),
  );
  const hasSvelte = Object.keys(files).some((filePath) =>
    filePath.endsWith('.svelte'),
  );
  const fixtureFiles = {
    'package.json': `${JSON.stringify(
      {
        dependencies:
          hasAstro || hasSvelte
            ? {
                ...(hasAstro && {
                  ...readAstroTestToolchain(requireFromTest).dependencies,
                }),
                ...(hasSvelte && { svelte: '4.0.0' }),
              }
            : undefined,
        name: 'root',
        private: true,
      },
      null,
      2,
    )}\n`,
    'pnpm-workspace.yaml': 'packages:\n  - app\n  - packages/*\n',
    ...files,
  };

  for (const [relativePath, text] of Object.entries(fixtureFiles)) {
    await writeText(path.join(rootDirectory, relativePath), text);
  }
  await linkVueToolchain(rootDirectory);
  if (hasAstro) {
    await linkAstroToolchain(rootDirectory);
  }
  if (hasSvelte) {
    await Promise.all([
      linkInstalledPackage({
        installedName: 'svelte-v4-min',
        packageName: 'svelte',
        rootDir: rootDirectory,
      }),
      linkInstalledPackage({
        installedName: 'svelte2tsx',
        packageName: 'svelte2tsx',
        rootDir: rootDirectory,
      }),
      linkInstalledPackage({
        installedName: 'typescript',
        packageName: 'typescript',
        rootDir: rootDirectory,
      }),
    ]);
  }

  return {
    cleanup: async () => {
      await rm(rootDirectory, {
        force: true,
        recursive: true,
      });
    },
    path: createFixturePathResolver(rootDirectory),
    rootDir: rootDirectory,
  };
}

function tsconfig(value: unknown): string {
  return JSON.stringify(value);
}

const installedCheckerPackageResolver: CheckerPackageResolver = ({
  packageName,
}) => packageName;

function runCheckerBuild(options: RunCheckerBuildOptions) {
  return runCheckerBuildCommand({
    checkerPackageResolver: installedCheckerPackageResolver,
    ...options,
  });
}

function runBuild(options: RunBuildOptions) {
  return runBuildCommand({
    checkerPackageResolver: installedCheckerPackageResolver,
    ...options,
  });
}

function runCheckerTypecheck(options: RunCheckerTypecheckOptions) {
  return runCheckerTypecheckCommand({
    checkerPackageResolver: installedCheckerPackageResolver,
    ...options,
  });
}

function passingRunner(calls: TypecheckTarget[] = []) {
  return async (target: TypecheckTarget): Promise<TypecheckRunnerResult> => {
    calls.push(target);

    return {
      configPath: target.configPath,
      status: 0,
    };
  };
}

function failingRunner(calls: TypecheckTarget[] = []) {
  return async (target: TypecheckTarget): Promise<TypecheckRunnerResult> => {
    calls.push(target);

    return {
      configPath: target.configPath,
      status: 1,
    };
  };
}

async function runFrameworkBin(
  target: TypecheckTarget,
  binary: string,
): Promise<TypecheckRunnerResult> {
  expect(target.command).toBe(binary.split('/', 1)[0]);
  const packageRoot = target.dependencyRootDir ?? target.cwd;
  try {
    await promisify(execFile)(
      process.execPath,
      [path.join(packageRoot, 'node_modules', binary), ...target.args],
      { cwd: target.executionRootDir ?? target.cwd },
    );
    return { configPath: target.configPath, status: 0 };
  } catch (error) {
    const failure = error as Error & {
      code?: number;
      stderr: string;
      stdout: string;
    };
    if (typeof failure.code !== 'number') throw error;
    return {
      configPath: target.configPath,
      error: new Error(failure.stdout + failure.stderr, { cause: failure }),
      status: failure.code,
    };
  }
}

function getExpectedDefaultBuildConcurrency(targetCount: number): number {
  return Math.min(targetCount, availableParallelism() ?? 4);
}

function delayedRunner(options: {
  calls: TypecheckTarget[];
  delayMs?: (target: TypecheckTarget) => number;
  status?: number;
  waitForActiveCount?: number;
}): {
  getMaxActive: () => number;
  runner: TypecheckRunner;
} {
  let activeCount = 0;
  let maxActiveCount = 0;
  const { promise: activeCountReached, resolve: releaseWait } =
    Promise.withResolvers<void>();

  return {
    getMaxActive: () => maxActiveCount,
    runner: async (target): Promise<TypecheckRunnerResult> => {
      options.calls.push(target);
      activeCount += 1;
      maxActiveCount = Math.max(maxActiveCount, activeCount);

      if (options.waitForActiveCount === undefined) {
        await new Promise((resolve) => {
          setTimeout(resolve, options.delayMs?.(target) ?? 10);
        });
      } else {
        if (activeCount >= options.waitForActiveCount) releaseWait();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activeCountReached,
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, 10_000);
            }),
          ]);
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      }

      activeCount -= 1;

      return {
        configPath: target.configPath,
        status: options.status ?? 0,
      };
    },
  };
}

function createLiminaConfig(rootDirectory: string): ResolvedLiminaConfig {
  return withFixtureGovernanceRoot({
    configPath: path.join(rootDirectory, 'limina.config.mjs'),
    rootDir: rootDirectory,
    scope: {
      checkers: {
        'svelte-check': {
          include: ['svelte/tsconfig.json'],
        },
        tsc: {
          include: ['tsconfig.json'],
        },
        'vue-tsc': {
          include: ['vue/tsconfig.json'],
        },
      },
    },
  });
}

describe('runCheckerBuild', () => {
  it('returns zero checker results for an empty solution and retains outputless selection', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'tsconfig.json': tsconfig({ include: [], references: [] }),
    });
    const config = withFixtureGovernanceRoot({
      rootDir: fixture.rootDir,
      configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
      scope: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    });
    try {
      const result = await runCheckerBuild({
        config,
        configPath: 'tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });
      expect(result).toMatchObject({
        passed: true,
        rootConfigPaths: [],
        targetResults: [],
        targetOutcomes: [],
      });
      const output = await runBuild({
        config,
        configPath: 'tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });
      expect(output).toMatchObject({
        passed: false,
        failureKind: 'target-selection',
      });
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'No output-enabled source configs were found under this solution config.',
      );
      expect(calls).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects a framework-only solution as typecheck-only before launching a build', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'tsconfig.json': tsconfig({
        include: [],
        references: [{ path: './svelte' }],
      }),
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: { types: [] },
        include: ['src/**/*'],
      }),
      'svelte/src/App.svelte': '<p>hello</p>',
    });
    const config = withFixtureGovernanceRoot({
      rootDir: fixture.rootDir,
      configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
      scope: { checkers: { 'svelte-check': { include: ['tsconfig.json'] } } },
    });
    try {
      const result = await runCheckerBuild({
        config,
        configPath: 'tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });
      expect(result).toMatchObject({
        passed: false,
        failureKind: 'target-selection',
      });
      expect(errorSpy.mock.calls.join('\n')).toContain('typecheck-only');
      expect(calls).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('runs only build checker entries', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'tsconfig.svelte.build.json': tsconfig({ files: [] }),
      'vue/src/App.vue': '<script setup lang="ts">const value = 1;</script>\n',
      'vue/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        config: createLiminaConfig(fixture.rootDir),
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      const orderedCalls = calls.toSorted((left, right) =>
        (left.label ?? left.command).localeCompare(
          right.label ?? right.command,
        ),
      );
      expect(orderedCalls.map((target) => target.command)).toEqual([
        process.execPath,
        process.execPath,
      ]);
      expect(orderedCalls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          '.limina/tsconfig/checkers/tsc/tsconfig.build.json',
          '--pretty',
          'false',
        ],
        [
          requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          '-b',
          '.limina/tsconfig/checkers/vue-tsc/tsconfig.build.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('runs a managed tsc checker into Limina declarations when the source inherits declarationDir', async () => {
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/legacy-types/existing.d.ts':
        'export declare const old: 1;\n',
      'packages/app/tsconfig.base.json': tsconfig({
        compilerOptions: { declarationDir: './legacy-types' },
      }),
      'packages/app/tsconfig.json': tsconfig({
        extends: './tsconfig.base.json',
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
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          tsc: {
            include: ['packages/app/tsconfig.json'],
          },
        },
      },
    });

    try {
      const result = await runCheckerBuild({
        config,
        cwd: fixture.rootDir,
        report: { defer: true },
      });
      expect(result, JSON.stringify(result, null, 2)).toMatchObject({
        passed: true,
      });
      expect(
        existsSync(
          path.join(
            fixture.rootDir,
            '.limina/dts/checkers/tsc/packages/app/tsconfig.json/index.d.ts',
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(fixture.rootDir, 'packages/app/legacy-types/existing.d.ts'),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            fixture.rootDir,
            'packages/app/legacy-types/src/index.d.ts',
          ),
        ),
      ).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('prepares producer declarations before rejecting unavailable framework tools', async () => {
    const buildCalls: TypecheckTarget[] = [];
    const typecheckCalls: TypecheckTarget[] = [];
    const typecheckIssues: LiminaCheckIssue[] = [];
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'svelte/src/index.ts': 'export const svelteValue = 1;\n',
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: { lib: ['ES5'], types: [] },
        include: ['src/**/*.ts'],
      }),
      'tsconfig.json': tsconfig({
        compilerOptions: { lib: ['ES5'], types: [] },
        include: ['src/**/*.ts'],
      }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'tsconfig.svelte.build.json': tsconfig({ files: [] }),
    });
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          'svelte-check': {
            include: ['svelte/tsconfig.json'],
          },
          tsc: {
            include: ['tsconfig.json'],
          },
        },
      },
    });
    const resolveOnlyTypeScript: CheckerPackageResolver = ({ packageName }) =>
      packageName === 'typescript' ? packageName : undefined;

    try {
      for (const [packageName, installedName] of [
        ['svelte', 'svelte-v4-min'],
        ['svelte2tsx', 'svelte2tsx'],
        ['typescript', 'typescript'],
      ] as const)
        await linkInstalledPackage({
          packageName,
          installedName,
          rootDir: fixture.rootDir,
        });
      await expect(
        runCheckerBuildCommand({
          checkerPackageResolver: resolveOnlyTypeScript,
          config,
          cwd: fixture.rootDir,
          runner: async (target, options) => {
            buildCalls.push(target);
            return createDefaultRunner({ stdio: 'ignore' })(target, options);
          },
        }),
      ).resolves.toMatchObject({ passed: true });
      await expect(
        runCheckerBuildCommand({
          checkerPackageResolver: resolveOnlyTypeScript,
          config,
          configPath: 'tsconfig.json',
          cwd: fixture.rootDir,
          runner: async (target, options) => {
            buildCalls.push(target);
            return createDefaultRunner({ stdio: 'ignore' })(target, options);
          },
        }),
      ).resolves.toMatchObject({ passed: true });
      await expect(
        runCheckerTypecheckCommand({
          checkerPackageResolver: resolveOnlyTypeScript,
          config,
          cwd: fixture.rootDir,
          deferSnapshot: true,
          issues: typecheckIssues,
          report: { defer: true },
          runner: passingRunner(typecheckCalls),
        }),
      ).resolves.toMatchObject({
        disabled: false,
        passed: false,
      });

      expect(buildCalls.map((target) => target.command)).toEqual([
        process.execPath,
        process.execPath,
      ]);
      expect(typecheckCalls.map((target) => target.checkerName)).toEqual([
        'tsc',
      ]);
      expect(typecheckIssues).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it('builds a selected producer without resolving unrelated Svelte consumers', async () => {
    const fixture = await createFixture({
      'native/src/index.ts': 'export const value: number = 1;',
      'native/tsconfig.json': tsconfig({
        compilerOptions: { composite: true, types: [] },
        include: ['src'],
      }),
      'svelte/src/App.svelte':
        '<script lang="ts">import Missing from "./missing.svelte";</script><Missing />',
      'svelte/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
    });
    const calls: TypecheckTarget[] = [];
    try {
      const result = await runCheckerBuild({
        config: withFixtureGovernanceRoot({
          rootDir: fixture.rootDir,
          configPath: fixture.path('limina.config.mjs'),
          scope: {
            checkers: {
              tsc: { include: ['native/tsconfig.json'] },
              'svelte-check': { include: ['svelte/tsconfig.json'] },
            },
          },
        }),
        configPath: 'native/tsconfig.json',
        cwd: fixture.rootDir,
        runner: async (target, options) => {
          calls.push(target);
          return createDefaultRunner({ stdio: 'ignore' })(target, options);
        },
      });
      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.sourceConfigPath)).toEqual([
        fixture.path('native/tsconfig.json'),
      ]);
      expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('runs build checker entries with default concurrency', async () => {
    const calls: TypecheckTarget[] = [];
    const delayed = delayedRunner({
      calls,
      waitForActiveCount: getExpectedDefaultBuildConcurrency(2),
    });
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'vue/src/App.vue': '<script setup lang="ts">const value = 1;</script>\n',
      'vue/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['tsconfig.json'],
              },
              'vue-tsc': {
                include: ['vue/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: delayed.runner,
      });

      expect(result.passed).toBe(true);
      expect(
        calls
          .map((target) => target.command)
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual([process.execPath, process.execPath]);
      expect(delayed.getMaxActive()).toBe(
        getExpectedDefaultBuildConcurrency(2),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects cyclic cross-checker provider entries before execution', async () => {
    const calls: TypecheckTarget[] = [];
    const delayed = delayedRunner({
      calls,
      delayMs: () => 30,
    });
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/index';\nexport const appValue = themeValue;\n",
      'packages/app/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/index.ts':
        "import { appValue } from '../../app/src/index';\nexport const themeValue = appValue;\n",
      'packages/theme/tsconfig.json': tsconfig({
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/theme/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runCheckerBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          runner: delayed.runner,
        }),
      ).rejects.toThrow('Build checker ownership conflict');
      expect(calls).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects incompatible primary owners of the same source config before checker execution', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/native/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/vue/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
    });

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsgo: {
              include: ['packages/native/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/vue/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runCheckerBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          runner: passingRunner(calls),
        }),
      ).rejects.toThrow(
        /Checker ownership conflict[\s\S]*checker: tsgo[\s\S]*checker: vue-tsc/u,
      );

      expect(calls).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects cache-incompatible traversal before checker build', async () => {
    const calls: TypecheckTarget[] = [];
    const warnSpy = vi
      .spyOn(TypecheckLogger, 'warn')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/shared/src/index.ts': 'export const sharedValue = 1;\n',
      'packages/shared/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/index.ts':
        "import { sharedValue } from '../../shared/src/index';\nexport const themeValue = sharedValue;\n",
      'packages/theme/tsconfig.json': tsconfig({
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsgo: {
              include: ['packages/shared/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runCheckerBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          runner: passingRunner(calls),
        }),
      ).rejects.toThrow('Build checker ownership conflict');
      expect(calls).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('runs tsgo checker entries with build mode', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsgo: {
                include: ['tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.command)).toEqual(['tsgo']);
      expect(calls.map((target) => target.args)).toEqual([
        [
          '-b',
          '.limina/tsconfig/checkers/tsgo/tsconfig.build.json',
          '--pretty',
          'false',
        ],
      ]);
      expect(calls.map((target) => target.label)).toEqual([
        'tsgo -b .limina/tsconfig/checkers/tsgo/tsconfig.build.json',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('does not require the Vue SFC compiler for vue-tsc by default', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'vue/src/App.vue': '<script setup lang="ts">const value = 1;</script>\n',
      'vue/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        checkerPackageResolver: ({ packageName }) =>
          packageName === 'typescript' || packageName === 'vue-tsc'
            ? packageName
            : undefined,
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['tsconfig.json'],
              },
              'vue-tsc': {
                include: ['vue/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(
        calls
          .map((target) => target.command)
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual([process.execPath, process.execPath]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('requires the native preview package for tsgo entries', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const warnSpy = vi
      .spyOn(TypecheckLogger, 'warn')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        checkerPackageResolver: (): string | undefined => undefined,
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsgo: {
                include: ['tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(false);
      expect(calls).toHaveLength(0);
      expect(errorSpy.mock.calls.join('\n')).toContain(
        '@typescript/native-preview',
      );
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Fix: pnpm add -D @typescript/native-preview',
      );
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reports failed build checker entries', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'tsconfig.svelte.build.json': tsconfig({ files: [] }),
      'vue/src/App.vue': '<script setup lang="ts">const value = 1;</script>\n',
      'vue/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        config: createLiminaConfig(fixture.rootDir),
        cwd: fixture.rootDir,
        runner: failingRunner(calls),
      });

      expect(result.passed).toBe(false);
      expect(calls).toHaveLength(2);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports concurrent build checker failures in target order', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const delayed = delayedRunner({
      calls,
      status: 1,
      waitForActiveCount: getExpectedDefaultBuildConcurrency(2),
    });
    const fixture = await createFixture({
      'src/index.ts': 'export const value = 1;\n',
      'tsconfig.json': tsconfig({ include: ['src/**/*.ts'] }),
      'tsconfig.build.json': tsconfig({ files: [] }),
      'vue/src/App.vue': '<script setup lang="ts">const value = 1;</script>\n',
      'vue/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['tsconfig.json'],
              },
              'vue-tsc': {
                include: ['vue/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: delayed.runner,
      });
      const errorText = errorSpy.mock.calls
        .map(([message]) => message)
        .join('\n');
      const typescriptPath =
        '.limina/tsconfig/checkers/tsc/tsconfig.build.json';
      const vuePath = '.limina/tsconfig/checkers/vue-tsc/tsconfig.build.json';

      expect(result.passed).toBe(false);
      expect(
        calls
          .map((target) => target.command)
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual([process.execPath, process.execPath]);
      expect(delayed.getMaxActive()).toBe(
        getExpectedDefaultBuildConcurrency(2),
      );
      expect(errorText.indexOf(typescriptPath)).toBeGreaterThanOrEqual(0);
      expect(errorText.indexOf(typescriptPath)).toBeLessThan(
        errorText.indexOf(vuePath),
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('does not copy declaration inputs for internal checker builds', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
    });

    try {
      const result = await runCheckerBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(
        existsSync(
          path.join(fixture.rootDir, 'packages/pkg/dist/vite-env.d.ts'),
        ),
      ).toBe(false);
      expect(calls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          '.limina/tsconfig/checkers/tsc/projects/packages/pkg/tsconfig.lib.dts.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('uses the replanned provider generation for standalone checker build mutation authority', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: { outDir: './dist', rootDir: './src' },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.d.ts'],
      }),
    });
    const fixturePath = createFixturePathResolver(fixture.rootDir);
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          tsc: {
            include: ['packages/pkg/tsconfig.json'],
          },
        },
      },
    });
    const sourceConfigPath = fixturePath(
      'packages',
      'pkg',
      'tsconfig.lib.json',
    );
    const managerA = new LiminaPreflightManager({ config });
    let managerB: LiminaPreflightManager | undefined;
    let isMaterializationCompleted = false;
    const workspaceReads: {
      context: Awaited<ReturnType<typeof managerA.ensureWorkspaceValidated>>;
      materializationCompleted: boolean;
    }[] = [];

    try {
      const staleWorkspaceContext = await managerA.ensureWorkspaceValidated();
      const staleGraph = await managerA.ensureGeneratedGraph();

      await writeFile(
        sourceConfigPath,
        tsconfig({
          liminaOptions: {
            outputs: { outDir: './lib', rootDir: './src' },
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts', 'src/**/*.d.ts'],
        }),
      );

      managerB = new LiminaPreflightManager({ config });
      await managerB.ensureGeneratedArtifactsMaterialized();

      const ensureWorkspaceValidated =
        managerA.ensureWorkspaceValidated.bind(managerA);
      const workspaceSpy = vi
        .spyOn(managerA, 'ensureWorkspaceValidated')
        .mockImplementation(async () => {
          const context = await ensureWorkspaceValidated();
          workspaceReads.push({
            context,
            materializationCompleted: isMaterializationCompleted,
          });
          return context;
        });
      const ensureGeneratedArtifactsMaterialized =
        managerA.ensureGeneratedArtifactsMaterialized.bind(managerA);
      const materializationSpy = vi
        .spyOn(managerA, 'ensureGeneratedArtifactsMaterialized')
        .mockImplementation(async () => {
          const receipt = await ensureGeneratedArtifactsMaterialized();
          isMaterializationCompleted = true;
          return receipt;
        });

      const result = await runCheckerBuild({
        config,
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        preflight: managerA,
        runner: passingRunner(calls),
      });
      const currentGraph = await managerA.ensureGeneratedGraph();
      const currentWorkspaceContext = workspaceReads.find(
        (read) => read.materializationCompleted,
      )?.context;
      expect(currentWorkspaceContext).toBeDefined();
      if (currentWorkspaceContext === undefined) {
        throw new Error(
          'Expected workspace validation after artifact materialization.',
        );
      }
      const outputCopy = currentGraph.outputDeclarationCopies
        .get('tsc')
        ?.get(sourceConfigPath)?.[0];
      const outputAuthority =
        currentWorkspaceContext.outputMutationAuthorities?.get(
          sourceConfigPath,
        );

      expect(result.passed).toBe(true);
      expect(calls).toHaveLength(1);
      expect(currentGraph).not.toBe(staleGraph);
      expect(currentWorkspaceContext).not.toBe(staleWorkspaceContext);
      expect(outputCopy?.outDir).toBe(fixturePath('packages', 'pkg', 'lib'));
      expect(outputAuthority?.outputRoot).toBe(
        fixturePath('packages', 'pkg', 'lib'),
      );
      expect(currentGraph.artifactPlan.generationToken).toBe(
        managerA.artifactNamespace.generationToken,
      );
      materializationSpy.mockRestore();
      workspaceSpy.mockRestore();
    } finally {
      managerB?.dispose();
      managerA.dispose();
      await fixture.cleanup();
    }
  });
});

describe('runBuild', () => {
  it('uses the replanned provider generation for managed build mutation authority', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: { outDir: './dist', rootDir: './src' },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.d.ts'],
      }),
    });
    const fixturePath = createFixturePathResolver(fixture.rootDir);
    const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
      configPath: fixturePath('limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          tsc: {
            include: ['packages/pkg/tsconfig.json'],
          },
        },
      },
    });
    const sourceConfigPath = fixturePath(
      'packages',
      'pkg',
      'tsconfig.lib.json',
    );
    const managerA = new LiminaPreflightManager({ config });
    let managerB: LiminaPreflightManager | undefined;
    let isMaterializationCompleted = false;
    const workspaceReads: {
      context: Awaited<ReturnType<typeof managerA.ensureWorkspaceValidated>>;
      materializationCompleted: boolean;
    }[] = [];

    try {
      const staleWorkspaceContext = await managerA.ensureWorkspaceValidated();
      const staleGraph = await managerA.ensureGeneratedGraph();

      await writeFile(
        sourceConfigPath,
        tsconfig({
          liminaOptions: {
            outputs: { outDir: './lib', rootDir: './src' },
          },
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            target: 'ES2023',
            types: [],
          },
          include: ['src/**/*.ts', 'src/**/*.d.ts'],
        }),
      );

      managerB = new LiminaPreflightManager({ config });
      await managerB.ensureGeneratedArtifactsMaterialized();

      const ensureWorkspaceValidated =
        managerA.ensureWorkspaceValidated.bind(managerA);
      const workspaceSpy = vi
        .spyOn(managerA, 'ensureWorkspaceValidated')
        .mockImplementation(async () => {
          const context = await ensureWorkspaceValidated();
          workspaceReads.push({
            context,
            materializationCompleted: isMaterializationCompleted,
          });
          return context;
        });
      const ensureGeneratedArtifactsMaterialized =
        managerA.ensureGeneratedArtifactsMaterialized.bind(managerA);
      const materializationSpy = vi
        .spyOn(managerA, 'ensureGeneratedArtifactsMaterialized')
        .mockImplementation(async () => {
          const receipt = await ensureGeneratedArtifactsMaterialized();
          isMaterializationCompleted = true;
          return receipt;
        });

      const result = await runBuild({
        config,
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        preflight: managerA,
        runner: passingRunner(calls),
      });
      const currentGraph = await managerA.ensureGeneratedGraph();
      const currentWorkspaceContext = workspaceReads.find(
        (read) => read.materializationCompleted,
      )?.context;
      expect(currentWorkspaceContext).toBeDefined();
      if (currentWorkspaceContext === undefined) {
        throw new Error(
          'Expected workspace validation after managed target materialization.',
        );
      }
      const outputAuthority =
        currentWorkspaceContext.outputMutationAuthorities?.get(
          sourceConfigPath,
        );

      expect(result.passed).toBe(true);
      expect(calls).toHaveLength(1);
      expect(currentGraph).not.toBe(staleGraph);
      expect(currentWorkspaceContext).not.toBe(staleWorkspaceContext);
      expect(outputAuthority?.outputRoot).toBe(
        fixturePath('packages', 'pkg', 'lib'),
      );
      expect(currentGraph.artifactPlan.generationToken).toBe(
        managerA.artifactNamespace.generationToken,
      );
      await expect(
        readFile(
          fixturePath('packages', 'pkg', 'lib', 'vite-env.d.ts'),
          'utf8',
        ),
      ).resolves.toBe('/// <reference types="vite/client" />\n');
      materializationSpy.mockRestore();
      workspaceSpy.mockRestore();
    } finally {
      managerB?.dispose();
      managerA.dispose();
      await fixture.cleanup();
    }
  });

  it('builds the nearest solution tsconfig from cwd', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        cwd: path.join(fixture.rootDir, 'packages/pkg/src'),
        runner: async (target) => {
          expect(existsSync(target.configPath)).toBe(true);
          calls.push(target);

          return {
            configPath: target.configPath,
            status: 0,
          };
        },
      });

      expect(result.passed).toBe(true);
      expect(toPortablePath(result.sourceConfigPath ?? '')).toBe(
        toPortablePath(
          path.join(fixture.rootDir, 'packages/pkg/tsconfig.json'),
        ),
      );
      expect(calls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          '.limina/tsconfig/checkers/tsc/outputs/solutions/packages/pkg/tsconfig.output.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('builds a selected source leaf from an explicit config path', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'packages/pkg/tsconfig.lib.json',
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          '.limina/tsconfig/checkers/tsc/outputs/projects/packages/pkg/tsconfig.lib.output.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  // Real Astro declaration graphs exceeded 30s on Windows CI (up to 93s).
  it('does not create a declaration build target for a framework-owned config', async () => {
    const calls: TypecheckTarget[] = [];
    const infoSpy = vi
      .spyOn(TypecheckLogger, 'info')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/a/src/App.astro':
        '---\nimport "../../b/src/index.ts";\nexport const app = true;\n---\n',
      'packages/a/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
      'packages/b/src/index.ts': 'export const dependency = 1;\n',
      'packages/b/tsconfig.json': tsconfig({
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

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              astro: {
                include: ['packages/a/tsconfig.json'],
              },
              tsc: {
                include: ['packages/b/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/a/tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result).toMatchObject({
        failureKind: 'target-selection',
        passed: false,
      });
      expect(result.problems?.join('\n')).toContain(
        'Unmanaged Limina output build config',
      );
      expect(calls).toEqual([]);
      expect(infoSpy.mock.calls.join('\n')).not.toContain(
        'TypeScript dependency solution',
      );
    } finally {
      infoSpy.mockRestore();
      await fixture.cleanup();
    }
  }, 120_000);

  it('proves safe TS, JS, JSON, source-map, and declaration-map outputs inside outDir', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/data.json': '{"value":1}\n',
      'packages/pkg/src/helper.js': 'export const helper = 1;\n',
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        compilerOptions: {
          allowJs: true,
          declaration: true,
          declarationMap: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          resolveJsonModule: true,
          sourceMap: true,
          strict: true,
          target: 'ES2023',
          types: [],
        },
        files: ['src/index.ts', 'src/helper.js', 'src/data.json'],
        liminaOptions: {
          outputs: { outDir: './dist', rootDir: './src' },
        },
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts bounded Vue emit proof for inputs inside configured rootDir', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/src/view.vue': '<script setup lang="ts"></script>\n',
      'packages/app/tsconfig.json': tsconfig({
        compilerOptions: {
          declaration: true,
          declarationMap: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          sourceMap: true,
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
        liminaOptions: {
          outputs: { outDir: './dist', rootDir: './src' },
        },
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              'vue-tsc': {
                include: ['packages/app/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/app/tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.command)).toEqual([process.execPath]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects a rootDir-external Vue input before managed runner invocation', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/outside.vue': '<script setup lang="ts"></script>\n',
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': tsconfig({
        compilerOptions: {
          declaration: true,
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        files: ['src/index.ts', 'outside.vue'],
        liminaOptions: {
          outputs: { outDir: './dist', rootDir: './src' },
        },
      }),
    });

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            'vue-tsc': {
              include: ['packages/app/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          config: fixtureConfig,
          configPath: 'packages/app/tsconfig.json',
          cwd: fixture.rootDir,
          runner: passingRunner(calls),
        }),
      ).resolves.toMatchObject({
        passed: false,
        failureKind: 'execution-admission',
        failedTargets: [
          expect.objectContaining({
            admission: expect.objectContaining({
              status: 'admission-rejected',
            }),
            message: expect.stringContaining(
              'cannot be proven inside the configured emit root',
            ),
          }),
        ],
      });
      expect(calls).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('copies local declaration inputs after managed output build', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.d.ts'],
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      await expect(
        readFile(
          path.join(fixture.rootDir, 'packages/pkg/dist/vite-env.d.ts'),
          'utf8',
        ),
      ).resolves.toBe('/// <reference types="vite/client" />\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('copies .d.mts and .d.cts declaration inputs after managed output build', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/runtime.d.mts': 'declare const esmValue: 1;\n',
      'packages/pkg/src/runtime.d.cts': 'declare const cjsValue: 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      await expect(
        readFile(
          path.join(fixture.rootDir, 'packages/pkg/dist/runtime.d.mts'),
          'utf8',
        ),
      ).resolves.toBe('declare const esmValue: 1;\n');
      await expect(
        readFile(
          path.join(fixture.rootDir, 'packages/pkg/dist/runtime.d.cts'),
          'utf8',
        ),
      ).resolves.toBe('declare const cjsValue: 1;\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('creates a validated missing external outDir for declaration copies', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'repo/package.json': tsconfig({ name: 'repo', private: true }),
      'repo/packages/a/package.json': tsconfig({
        name: '@fixture/a',
        private: true,
      }),
      'repo/packages/a/src/env.d.ts': 'declare const externalEnv: 1;\n',
      'repo/packages/a/src/index.ts': 'export const value = 1;\n',
      'repo/packages/a/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
        liminaOptions: {
          outputs: {
            outDir: '../../../artifacts/a',
            rootDir: './src',
          },
        },
      }),
      'repo/pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    });
    const repoRoot = path.join(fixture.rootDir, 'repo');

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(repoRoot, 'limina.config.mjs'),
          rootDir: repoRoot,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/a/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/a/tsconfig.json',
        cwd: repoRoot,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls).toHaveLength(1);
      await expect(
        readFile(path.join(fixture.rootDir, 'artifacts/a/env.d.ts'), 'utf8'),
      ).resolves.toBe('declare const externalEnv: 1;\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('surfaces warnings for outside-root local declaration inputs', async () => {
    const calls: TypecheckTarget[] = [];
    const warnSpy = vi
      .spyOn(TypecheckLogger, 'warn')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/types/client.d.ts': 'declare const clientValue: 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        files: ['src/index.ts', 'types/client.d.ts'],
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(warnSpy.mock.calls.join('\n')).toContain(
        'Output declaration inputs outside rootDir were not copied',
      );
      expect(warnSpy.mock.calls.join('\n')).toContain(
        'packages/pkg/types/client.d.ts',
      );
    } finally {
      warnSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('does not copy rootDir-external or node_modules declaration inputs', async () => {
    const warnSpy = vi
      .spyOn(TypecheckLogger, 'warn')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/pkg/src/index.ts':
        'export const value: typeof dependencyValue = 1;\n',
      'packages/pkg/types/client.d.ts': 'declare const clientValue: 1;\n',
      'packages/pkg/node_modules/pkg/package.json': JSON.stringify({
        name: 'pkg',
        types: './client.d.ts',
      }),
      'packages/pkg/node_modules/pkg/client.d.ts':
        'declare const dependencyValue: 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        files: ['src/index.ts', 'types/client.d.ts'],
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: ['pkg'],
        },
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(),
      });

      expect(result.passed).toBe(true);
      expect(
        existsSync(path.join(fixture.rootDir, 'packages/pkg/dist/client.d.ts')),
      ).toBe(false);
      expect(warnSpy.mock.calls.join('\n')).toContain(
        'packages/pkg/types/client.d.ts',
      );
      expect(warnSpy.mock.calls.join('\n')).not.toContain(
        'node_modules/pkg/client.d.ts',
      );
    } finally {
      warnSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('fails managed output build when declaration copy conflicts with existing output', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/pkg/src/foo.ts': 'export const value = 1;\n',
      'packages/pkg/src/foo.d.ts': 'declare const sourceValue: 1;\n',
      'packages/pkg/dist/foo.d.ts': 'declare const emittedValue: 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        files: ['src/foo.ts', 'src/foo.d.ts'],
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(false);
      expect(result.failureKind).toBe('execution-admission');
      expect(result.targetResults).toEqual([
        expect.objectContaining({ status: 0 }),
      ]);
      expect(result.targetOutcomes).toEqual([
        expect.objectContaining({ status: 'passed' }),
        expect.objectContaining({
          status: 'admission-rejected',
          stage: 'output-copy',
          decision: 'unavailable',
        }),
      ]);
      expect(result.problems?.join('\n')).toContain(
        'Output declaration copy conflict',
      );
      expect(
        await readFile(fixture.path('packages/pkg/dist/foo.d.ts'), 'utf8'),
      ).toBe('declare const emittedValue: 1;\n');
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Output declaration copy conflict',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('copies declaration inputs for all output leaves in a solution build', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/lib-env.d.ts': 'declare const libEnv: 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/test/test-env.d.ts': 'declare const testEnv: 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.test.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist/lib',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
      'packages/pkg/tsconfig.test.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist/test',
            rootDir: './test',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*'],
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      await expect(
        readFile(
          path.join(fixture.rootDir, 'packages/pkg/dist/lib/lib-env.d.ts'),
          'utf8',
        ),
      ).resolves.toBe('declare const libEnv: 1;\n');
      await expect(
        readFile(
          path.join(fixture.rootDir, 'packages/pkg/dist/test/test-env.d.ts'),
          'utf8',
        ),
      ).resolves.toBe('declare const testEnv: 1;\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('preflights every output leaf in a solution before any provider runner starts', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'external/marker.txt': 'external marker bytes\n',
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/test/index.ts': 'export const testValue = 1;\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          { path: './tsconfig.lib.json' },
          { path: './tsconfig.test.json' },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
        liminaOptions: {
          outputs: { outDir: './dist/lib', rootDir: './src' },
        },
      }),
      'packages/pkg/tsconfig.test.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['test/**/*'],
        liminaOptions: {
          outputs: { outDir: './dist/test', rootDir: './test' },
        },
      }),
    });
    await mkdir(path.join(fixture.rootDir, 'packages/pkg/dist/test'), {
      recursive: true,
    });
    await symlink(
      path.join(fixture.rootDir, 'external'),
      path.join(fixture.rootDir, 'packages/pkg/dist/test/nested-link'),
    );

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsc: {
              include: ['packages/pkg/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          config: fixtureConfig,
          configPath: 'packages/pkg/tsconfig.json',
          cwd: fixture.rootDir,
          runner: passingRunner(calls),
        }),
      ).resolves.toMatchObject({
        passed: false,
        failureKind: 'execution-admission',
        failedTargets: [
          expect.objectContaining({
            admission: expect.objectContaining({
              status: 'admission-rejected',
            }),
            message: expect.stringContaining('symbolic link or junction'),
          }),
        ],
      });
      expect(calls).toHaveLength(0);
      expect(
        existsSync(path.join(fixture.rootDir, 'packages/pkg/dist/lib')),
      ).toBe(false);
      await expect(
        readFile(path.join(fixture.rootDir, 'external/marker.txt'), 'utf8'),
      ).resolves.toBe('external marker bytes\n');
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips declaration input copying in watch mode', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/pkg/src/index.ts': 'export const value = 1;\n',
      'packages/pkg/src/vite-env.d.ts':
        '/// <reference types="vite/client" />\n',
      'packages/pkg/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
        ],
      }),
      'packages/pkg/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {
            outDir: './dist',
            rootDir: './src',
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*'],
      }),
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/pkg/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/pkg/tsconfig.lib.json',
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
        watch: true,
      });

      expect(result.passed).toBe(true);
      expect(
        existsSync(
          path.join(fixture.rootDir, 'packages/pkg/dist/vite-env.d.ts'),
        ),
      ).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('raw builds selected configs that are not governed by a checker', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/lib/src/index.ts': 'export const value = 1;\n',
      'packages/lib/tsconfig.json': tsconfig({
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

    try {
      const result = await runBuild({
        checker: 'tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/app/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'packages/lib/tsconfig.json',
        raw: true,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.command)).toEqual([process.execPath]);
      expect(calls.map((target) => target.args)).toEqual([
        [tscEntry, '-b', 'packages/lib/tsconfig.json', '--pretty', 'false'],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('passes watch mode to raw build targets', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.raw.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/managed/src/index.ts': 'export const value = 1;\n',
      'packages/managed/tsconfig.json': tsconfig({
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

    try {
      const result = await runBuild({
        checker: 'tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/managed/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'packages/app/tsconfig.raw.json',
        raw: true,
        runner: passingRunner(calls),
        watch: true,
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          'packages/app/tsconfig.raw.json',
          '--pretty',
          'false',
          '--watch',
          '--preserveWatchOutput',
        ],
      ]);
      expect(calls.map((target) => target.label)).toEqual([
        'tsc -b packages/app/tsconfig.raw.json --watch',
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('raw builds selected configs with the requested checker', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/src/index.vue': '<script setup lang="ts"></script>\n',
      'packages/app/tsconfig.raw.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.vue'],
      }),
      'packages/managed/src/index.ts': 'export const value = 1;\n',
      'packages/managed/tsconfig.json': tsconfig({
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

    try {
      const result = await runBuild({
        checker: 'vue-tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/managed/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'packages/app/tsconfig.raw.json',
        raw: true,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.command)).toEqual([process.execPath]);
      expect(calls.map((target) => target.args)).toEqual([
        [
          requireFromTest.resolve('vue-tsc/bin/vue-tsc.js'),
          '-b',
          'packages/app/tsconfig.raw.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects raw builds for generated .limina configs', async () => {
    const fixture = await createFixture({
      '.limina/tsconfig/generated.json': tsconfig({
        include: [],
      }),
      'packages/managed/src/index.ts': 'export const value = 1;\n',
      'packages/managed/tsconfig.json': tsconfig({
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsc: {
              include: ['packages/managed/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          checker: 'tsc',
          config: fixtureConfig,
          configPath: '.limina/tsconfig/generated.json',
          cwd: fixture.rootDir,
          raw: true,
          runner: passingRunner(),
        }),
      ).rejects.toThrow('.limina generated configs');
    } finally {
      await fixture.cleanup();
    }
  });

  it('raw build ignores liminaOptions.outputs validation', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.raw.json': tsconfig({
        liminaOptions: {
          outputs: {
            unknownFutureField: true,
          },
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/managed/src/index.ts': 'export const value = 1;\n',
      'packages/managed/tsconfig.json': tsconfig({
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

    try {
      const result = await runBuild({
        checker: 'tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/managed/tsconfig.json'],
              },
            },
          },
        }),
        configPath: 'packages/app/tsconfig.raw.json',
        cwd: fixture.rootDir,
        raw: true,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.args)).toEqual([
        [tscEntry, '-b', 'packages/app/tsconfig.raw.json', '--pretty', 'false'],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('accepts framework-only checker configs without creating build targets', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'svelte/src/index.ts': 'export const value = 1;\n',
    });

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              'svelte-check': {
                include: ['svelte/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'svelte/tsconfig.json',
        runner: passingRunner(calls),
      });
      expect(result).toMatchObject({
        failureKind: 'target-selection',
        passed: false,
      });
      expect(calls).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects ambiguous inherited ownership before output selection', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/native/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/ts/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsgo: {
              include: ['packages/native/tsconfig.json'],
            },
            tsc: {
              include: ['packages/ts/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          configPath: 'packages/shared/tsconfig.lib.json',
          runner: passingRunner(calls),
        }),
      ).rejects.toThrow('Checker ownership conflict');
      expect(calls).toHaveLength(0);
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Checker ownership conflict',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('builds only the requested managed checker preset when it covers the config', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'packages/native/src/index.ts': 'export const nativeValue = 1;\n',
      'packages/native/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/ts/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const result = await runBuild({
        checker: 'tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsgo: {
                include: ['packages/native/tsconfig.json'],
              },
              tsc: {
                include: ['packages/ts/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        project: 'packages/shared/tsconfig.lib.json',
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(calls.map((target) => target.command)).toEqual([process.execPath]);
      expect(calls.map((target) => target.args)).toEqual([
        [
          tscEntry,
          '-b',
          '.limina/tsconfig/checkers/tsc/outputs/projects/packages/shared/tsconfig.lib.output.json',
          '--pretty',
          'false',
        ],
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('reports requested managed checker presets that do not cover the config', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/app/src/index.ts': 'export const value = 1;\n',
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const result = await runBuild({
        checker: 'vue-tsc',
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['packages/app/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        configPath: 'packages/app/tsconfig.json',
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(false);
      expect(calls).toHaveLength(0);
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Invalid Limina build preset',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects tsc and vue-tsc inherited owners for the same source config', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/tsconfig.lib.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/ts/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
      'packages/vue/tsconfig.json': tsconfig({
        files: [],
        references: [
          {
            path: '../shared/tsconfig.lib.json',
          },
        ],
      }),
    });

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsc: {
              include: ['packages/ts/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/vue/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          project: 'packages/shared/tsconfig.lib.json',
          runner: passingRunner(calls),
        }),
      ).rejects.toThrow('Checker ownership conflict');
      expect(calls).toHaveLength(0);
      expect(errorSpy.mock.calls.join('\n')).toContain(
        'Checker ownership conflict',
      );
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects incompatible traversal before failed checker runners start', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const warnSpy = vi
      .spyOn(TypecheckLogger, 'warn')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/shared/src/index.ts': 'export const sharedValue = 1;\n',
      'packages/shared/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/index.ts':
        "import { sharedValue } from '../../shared/src/index';\nexport const themeValue = sharedValue;\n",
      'packages/theme/tsconfig.json': tsconfig({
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsgo: {
              include: ['packages/shared/tsconfig.json'],
            },
            'vue-tsc': {
              include: ['packages/theme/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runCheckerBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          runner: failingRunner(calls),
        }),
      ).rejects.toThrow('Build checker ownership conflict');
      expect(calls).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects cross-engine providers before running builds', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/Theme.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': tsconfig({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.vue'],
      }),
    });

    try {
      let thrown: unknown;

      try {
        await runBuild({
          config: withFixtureGovernanceRoot({
            configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
            rootDir: fixture.rootDir,
            scope: {
              checkers: {
                tsc: {
                  include: ['packages/app/tsconfig.json'],
                },
                'vue-tsc': {
                  include: ['packages/theme/tsconfig.json'],
                },
              },
            },
          }),
          cwd: fixture.rootDir,
          project: 'packages/app',
          runner: passingRunner(calls),
        });
      } catch (error) {
        thrown = error;
      }

      expect(String(thrown)).toContain('Build checker ownership conflict');
      expect(String(thrown)).toContain('checker: tsc');
      expect(String(thrown)).toContain('checker: vue-tsc');
      expect(calls).toEqual([]);
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects cross-engine cyclic provider candidates before closure checks', async () => {
    const calls: TypecheckTarget[] = [];
    const errorSpy = vi
      .spyOn(TypecheckLogger, 'error')
      .mockImplementation(() => {});
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': tsconfig({
        liminaOptions: {
          implicitRefs: [
            {
              path: '../widgets/tsconfig.json',
              reason: 'Widgets are loaded by a generated theme manifest.',
            },
          ],
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/widgets/src/Widget.vue':
        '<script setup lang="ts">const value = 1;</script>\n',
      'packages/widgets/src/widget.ts': 'export const widgetValue = 1;\n',
      'packages/widgets/tsconfig.json': tsconfig({
        liminaOptions: {
          implicitRefs: [
            {
              path: '../theme/tsconfig.json',
              reason: 'Theme metadata is loaded by generated widgets.',
            },
          ],
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts', 'src/**/*.vue'],
      }),
    });

    try {
      let thrown: unknown;

      try {
        await runBuild({
          config: withFixtureGovernanceRoot({
            configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
            rootDir: fixture.rootDir,
            scope: {
              checkers: {
                tsc: {
                  include: ['packages/app/tsconfig.json'],
                },
                'vue-tsc': {
                  include: [
                    'packages/theme/tsconfig.json',
                    'packages/widgets/tsconfig.json',
                  ],
                },
              },
            },
          }),
          cwd: fixture.rootDir,
          project: 'packages/app',
          runner: passingRunner(calls),
        });
      } catch (error) {
        thrown = error;
      }

      expect(String(thrown)).toContain('Build checker ownership conflict');
      expect(String(thrown)).toContain('checker: vue-tsc');
      expect(calls).toEqual([]);
    } finally {
      errorSpy.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects cross-checker providers before selected builds start', async () => {
    const calls: TypecheckTarget[] = [];
    const delayed = delayedRunner({
      calls,
      delayMs: (target) =>
        target.configPath.includes('packages/theme') ? 30 : 10,
    });
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const fixtureConfig = withFixtureGovernanceRoot({
        configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
        rootDir: fixture.rootDir,
        scope: {
          checkers: {
            tsc: {
              include: ['packages/app/tsconfig.json'],
            },
            tsgo: {
              include: ['packages/theme/tsconfig.json'],
            },
          },
        },
      });
      await expect(
        runBuild({
          config: fixtureConfig,
          cwd: fixture.rootDir,
          project: 'packages/app',
          runner: delayed.runner,
        }),
      ).rejects.toThrow('Build checker ownership conflict');
      expect(calls).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('keeps a selected watch entry responsible for its referenced projects', async () => {
    const calls: TypecheckTarget[] = [];
    const delayed = delayedRunner({
      calls,
      delayMs: () => 10,
    });
    const fixture = await createFixture({
      'packages/app/src/index.ts':
        "import { themeValue } from '../../theme/src/theme';\nexport const value = themeValue;\n",
      'packages/app/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          target: 'ES2023',
          types: [],
        },
        include: ['src/**/*.ts'],
      }),
      'packages/theme/src/theme.ts': 'export const themeValue = 1;\n',
      'packages/theme/tsconfig.json': tsconfig({
        liminaOptions: {
          outputs: {},
        },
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

    try {
      const result = await runBuild({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: [
                  'packages/app/tsconfig.json',
                  'packages/theme/tsconfig.json',
                ],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        project: 'packages/app',
        runner: delayed.runner,
        watch: true,
      });

      expect(result.passed).toBe(true);
      expect(
        calls
          .map((target) => target.command)
          .sort((left, right) => Number(left > right) - Number(left < right)),
      ).toEqual([process.execPath]);
      expect(delayed.getMaxActive()).toBe(1);
      expect(calls.map((target) => target.args)).toEqual(
        expect.arrayContaining([
          [
            tscEntry,
            '-b',
            '.limina/tsconfig/checkers/tsc/outputs/projects/packages/app/tsconfig.output.json',
            '--pretty',
            'false',
            '--watch',
            '--preserveWatchOutput',
          ],
        ]),
      );
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('runCheckerTypecheck', () => {
  const frameworkCompilerOptions = {
    lib: ['ES2022', 'DOM'],
    module: 'ESNext',
    moduleResolution: 'bundler',
    strict: true,
    target: 'ES2022',
    types: [],
  };
  const promotedSources = {
    'packages/consumer/src/index.ts':
      'import { value } from "../../provider/src/value"; export const answer: number = value;\n',
    'packages/consumer/tsconfig.json': tsconfig({
      compilerOptions: frameworkCompilerOptions,
      include: ['src/**/*.ts'],
    }),
    'packages/provider/src/value.ts': 'export const value = 1;\n',
    'packages/provider/tsconfig.json': tsconfig({
      compilerOptions: frameworkCompilerOptions,
      include: ['src/**/*'],
    }),
  };
  const promotedManifests = (dependencies: Record<string, string>) => ({
    'packages/consumer/package.json': tsconfig({
      name: 'consumer',
      private: true,
      dependencies,
    }),
    'packages/provider/package.json': tsconfig({
      name: 'provider',
      private: true,
      dependencies,
    }),
  });

  it('proves promoted Astro roots and checks their types with the leaf compiler', async () => {
    const fixture = await createFixture({
      ...promotedSources,
      ...promotedManifests(
        readAstroTestToolchain(requireFromTest).dependencies,
      ),
      'packages/consumer/.astro/types.d.ts': 'export {};\n',
      'packages/provider/.astro/types.d.ts': 'export {};\n',
      'packages/provider/src/Widget.astro': '<p>provider</p>\n',
    });
    const config = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          astro: { include: ['packages/provider/tsconfig.json'] },
          auto: {},
        },
        source: { include: ['...', '**/*.astro'], exclude: ['**/.astro/**'] },
      },
    });
    const consumer = fixture.path('packages/consumer/tsconfig.json');
    const check = () =>
      runCheckerTypecheckCommand({
        config,
        report: { defer: true },
        runner: (target) => runFrameworkBin(target, 'astro/bin/astro.mjs'),
      });
    try {
      await Promise.all([
        linkAstroToolchain(fixture.path('packages/consumer')),
        linkAstroToolchain(fixture.path('packages/provider')),
      ]);
      await expect(isRunProofCheck(config)).resolves.toBe(true);
      const valid = await check();
      expect(valid.passed).toBe(true);
      expect(valid.targetResults).toContainEqual(
        expect.objectContaining({ configPath: consumer, status: 0 }),
      );
      await writeFile(
        fixture.path('packages/consumer/src/index.ts'),
        promotedSources['packages/consumer/src/index.ts'].replace(
          ': number',
          ': string',
        ),
      );
      const invalid = await check();
      expect(invalid.passed).toBe(false);
      const failedConsumer = invalid.targetResults.find(
        (result) => result.configPath === consumer,
      );
      expect(failedConsumer?.status).toBe(1);
      expect(failedConsumer?.error?.message).toContain('2322');
      await writeFile(
        fixture.path('packages/consumer/uncovered.ts'),
        'export const uncovered = 1;\n',
      );
      const issues: LiminaCheckIssue[] = [];
      await expect(
        isRunProofCheck(config, {
          deferSnapshot: true,
          issues,
          report: { defer: true },
        }),
      ).resolves.toBe(false);
      expect(issues).toContainEqual(
        expect.objectContaining({
          code: 'LIMINA_PROOF_UNCOVERED_SOURCE_FILE',
          filePath: 'packages/consumer/uncovered.ts',
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it('runs promoted Svelte on the raw tsconfig while handing off genuine Svelte projects', async () => {
    const fixture = await createFixture({
      ...promotedSources,
      ...promotedManifests({
        '@types/estree': '1.0.9',
        svelte: '4.0.0',
        'svelte-check': '4.0.0',
        svelte2tsx: '0.7.61',
        typescript: '6.0.3',
      }),
      'packages/provider/src/Widget.svelte': '<p>provider</p>\n',
      'packages/provider/tsconfig.json': tsconfig({
        compilerOptions: {
          ...frameworkCompilerOptions,
          typeRoots: ['./node_modules/@types'],
        },
        include: ['src/**/*'],
      }),
    });
    const config = withFixtureGovernanceRoot({
      configPath: fixture.path('limina.config.mjs'),
      rootDir: fixture.rootDir,
      scope: {
        checkers: {
          auto: {},
          'svelte-check': { include: ['packages/provider/tsconfig.json'] },
        },
      },
    });
    try {
      const svelteManifest = requireFromTest.resolve(
        'svelte-v4-min/package.json',
      );
      const walker = import.meta.resolve(
        'estree-walker',
        pathToFileURL(svelteManifest).href,
      );
      const estree = createRequire(walker).resolve(
        '@types/estree/package.json',
      );
      await Promise.all(
        ['packages/consumer', 'packages/provider'].flatMap((leaf) =>
          (
            [
              ['svelte', 'svelte-v4-min'],
              ['svelte-check', 'svelte-check-v4-min'],
              ['svelte2tsx', 'svelte2tsx'],
              ['typescript', 'typescript'],
              ['@types/estree', estree],
            ] as const
          ).map(([packageName, installedName]) =>
            linkInstalledPackage({
              installedName,
              packageName,
              rootDir: fixture.path(leaf),
            }),
          ),
        ),
      );
      const result = await runCheckerTypecheckCommand({
        config,
        report: { defer: true },
        runner: (target) =>
          runFrameworkBin(target, 'svelte-check/bin/svelte-check'),
      });
      expect(result.passed).toBe(false);
      const consumer = fixture.path('packages/consumer/tsconfig.json');
      const provider = fixture.path('packages/provider/tsconfig.json');
      const failedConsumer = result.targetResults.find(
        (item) => item.configPath === consumer,
      );
      const checkedProvider = result.targetResults.find(
        (item) => item.sourceConfigPath === provider,
      );
      expect(failedConsumer?.status).toBe(1);
      expect(failedConsumer?.error?.message).toContain('No svelte input files');
      expect(checkedProvider?.status, checkedProvider?.error?.message).toBe(0);
      expect(checkedProvider?.configPath).toContain('.limina');
      expect(existsSync(fixture.path('packages/consumer/.limina'))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);

  it('recovers an interrupted scoped Svelte check configuration in fresh preflight', async () => {
    const fixture = await createFixture({
      'svelte/src/App.svelte': '<p>ok</p>',
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: { noLib: true, types: [] },
        include: ['src/**/*.svelte'],
      }),
    });
    const config = createLiminaConfig(fixture.rootDir);
    const initial = new LiminaPreflightManager({ config });
    const retry = new LiminaPreflightManager({ config });
    const check = (preflight: LiminaPreflightManager) =>
      runCheckerTypecheck({
        config,
        cwd: fixture.rootDir,
        preflight,
        runner: passingRunner(),
      });
    const scopedRoot = fixture.path('svelte/.limina');
    const marker = fixture.path(
      'svelte/.limina',
      materializationMarkerRelativePath,
    );
    const materialize = materializer.materializeGeneratedArtifactPlan;
    const writer = vi
      .spyOn(materializer, 'materializeGeneratedArtifactPlan')
      .mockImplementation((namespace, plan, options) =>
        materialize(
          namespace,
          plan,
          namespace.rootDir === scopedRoot
            ? {
                ...options,
                removeMarker: async () => {
                  throw new Error('interrupted finalization');
                },
              }
            : options,
        ),
      );
    try {
      await expect(check(initial)).rejects.toThrow('interrupted finalization');
      writer.mockRestore();
      expect(existsSync(marker)).toBe(true);
      expect((await check(retry)).passed).toBe(true);
      expect(existsSync(marker)).toBe(false);
      expect(
        existsSync(fixture.path('svelte/.limina/check/tsconfig.check.json')),
      ).toBe(true);
    } finally {
      writer.mockRestore();
      initial.dispose();
      retry.dispose();
      await fixture.cleanup();
    }
  });

  it.each([0, 1])(
    'runs framework-owned checker entries with exit status %s and original diagnostic identity',
    async (status) => {
      const calls: TypecheckTarget[] = [];
      const fixture = await createFixture({
        'svelte/src/App.svelte':
          '<script lang="ts">const value = 1;</script>\n',
        'svelte/tsconfig.json': tsconfig({ include: ['src/**/*'] }),
        'tsconfig.build.json': tsconfig({ files: [] }),
        'tsconfig.svelte.build.json': tsconfig({ files: [] }),
        'tsconfig.vue.build.json': tsconfig({ files: [] }),
      });

      try {
        const result = await runCheckerTypecheck({
          config: createLiminaConfig(fixture.rootDir),
          cwd: fixture.rootDir,
          runner: async (target) => {
            calls.push(target);
            return { configPath: target.configPath, status };
          },
        });

        expect(result.passed).toBe(status === 0);
        if (status !== 0)
          expect(
            result.failedTargets?.map((target) => target.configPath),
          ).toEqual([fixture.path('svelte/tsconfig.json')]);
        expect(calls.map((target) => target.command)).toEqual(['svelte-check']);
        expect(calls.map((target) => target.args)).toEqual([
          [
            '--workspace',
            toPortablePath(fixture.rootDir),
            '--tsconfig',
            fixture.path('svelte/.limina/check/tsconfig.check.json'),
          ],
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it('checks Svelte peers with mutual source dependencies without creating project references', async () => {
    const calls: TypecheckTarget[] = [];
    const peerConfig = tsconfig({
      compilerOptions: {
        composite: true,
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noEmit: true,
        noLib: true,
        types: [],
      },
      include: ['*.svelte', '*.ts'],
    });
    const fixture = await createFixture({
      'tsconfig.json': tsconfig({
        files: [],
        references: [{ path: './a' }, { path: './b' }],
      }),
      'a/tsconfig.json': peerConfig,
      'a/types.ts': 'export interface Item { value: number }',
      'a/View.svelte':
        '<script lang="ts">import type { Item } from "../b/types"; const item: Item = { value: 1 };</script><p>{item.value}</p>',
      'b/tsconfig.json': peerConfig,
      'b/types.ts': 'export interface Item { value: number }',
      'b/View.svelte':
        '<script lang="ts">import type { Item } from "../a/types"; const item: Item = { value: 2 };</script><p>{item.value}</p>',
    });

    try {
      const result = await runCheckerTypecheck({
        config: withFixtureGovernanceRoot({
          configPath: fixture.path('limina.config.mjs'),
          rootDir: fixture.path(),
          scope: {
            checkers: {
              'svelte-check': {
                include: ['a/tsconfig.json', 'b/tsconfig.json'],
              },
            },
          },
        }),
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      const checkPaths = ['a', 'b'].map((peer) =>
        fixture.path(peer, '.limina/check/tsconfig.check.json'),
      );
      expect(calls).toHaveLength(checkPaths.length);
      expect(calls.map((target) => target.args.at(-1))).toEqual(
        expect.arrayContaining(checkPaths),
      );
      for (const checkPath of checkPaths) {
        expect(JSON.parse(await readFile(checkPath, 'utf8'))).toMatchObject({
          compilerOptions: {
            composite: false,
            rootDir: fixture.path(),
          },
          references: [],
        });
      }
      const manifest: unknown = JSON.parse(
        await readFile(fixture.path('.limina/manifest.json'), 'utf8'),
      );
      expect(manifest).toHaveProperty(
        'dependencyEdges',
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'framework-schedule',
            fromConfig: 'a/tsconfig.json',
            toConfig: 'b/tsconfig.json',
          }),
          expect.objectContaining({
            kind: 'framework-schedule',
            fromConfig: 'b/tsconfig.json',
            toConfig: 'a/tsconfig.json',
          }),
        ]),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('discovers framework targets without checking build-only peers', async () => {
    const calls: TypecheckTarget[] = [];
    const fixture = await createFixture({
      'tsconfig.build.json': tsconfig({ files: [] }),
      'tsconfig.vue.build.json': tsconfig({ files: [] }),
    });

    try {
      const result = await runCheckerTypecheck({
        config: withFixtureGovernanceRoot({
          configPath: path.join(fixture.rootDir, 'limina.config.mjs'),
          rootDir: fixture.rootDir,
          scope: {
            checkers: {
              tsc: {
                include: ['tsconfig.json'],
              },
              'vue-tsc': {
                include: ['vue/tsconfig.json'],
              },
            },
          },
        }),
        checkerPackageResolver: (): string | undefined => undefined,
        cwd: fixture.rootDir,
        runner: passingRunner(calls),
      });

      expect(result.passed).toBe(true);
      expect(result.disabled).toBe(true);
      expect(calls).toHaveLength(0);
      expect(existsSync(fixture.path('.limina/manifest.json'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe('checker targets after materialization', () => {
  it('removes an excluded consumer check configuration through its local managed namespace', async () => {
    const fixture = await createFixture({
      'packages/a/src/App.svelte': '<p>a</p>',
      'packages/a/tsconfig.json': tsconfig({
        compilerOptions: { noLib: true, types: [] },
        include: ['src/**/*'],
      }),
      'packages/b/src/App.svelte': '<p>b</p>',
      'packages/b/tsconfig.json': tsconfig({
        compilerOptions: { noLib: true, types: [] },
        include: ['src/**/*'],
      }),
    });
    const createConfig = (include: string[], exclude: string[] = []) =>
      withFixtureGovernanceRoot({
        rootDir: fixture.rootDir,
        configPath: fixture.path('limina.config.mjs'),
        scope: { checkers: { auto: { exclude }, 'svelte-check': { include } } },
      });
    try {
      const first = await runCheckerTypecheck({
        config: createConfig(['packages/*/tsconfig.json']),
        cwd: fixture.rootDir,
        runner: passingRunner(),
      });
      expect(first.passed).toBe(true);
      expect(
        existsSync(
          fixture.path('packages/b/.limina/check/tsconfig.check.json'),
        ),
      ).toBe(true);
      // The source remains on disk; only its selected execution target leaves.
      const second = await runCheckerTypecheck({
        config: createConfig(['packages/a/tsconfig.json'], ['packages/b/**']),
        cwd: fixture.rootDir,
        runner: passingRunner(),
      });
      expect(second.passed).toBe(true);
      expect(
        existsSync(
          fixture.path('packages/a/.limina/check/tsconfig.check.json'),
        ),
      ).toBe(true);
      expect(
        existsSync(
          fixture.path('packages/b/.limina/check/tsconfig.check.json'),
        ),
      ).toBe(false);
      expect(existsSync(fixture.path('packages/b/src/App.svelte'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(['checker', 'selected-checker', 'output'] as const)(
    'rejects changed artifact revisions before a %s build starts',
    async (entry) => {
      const fixture = await createFixture({
        'packages/app/package.json': tsconfig({
          name: '@fixture/app',
          private: true,
        }),
        'packages/app/src/index.ts': 'export const value = 1;',
        'packages/app/tsconfig.json': tsconfig({
          compilerOptions: { types: [] },
          include: ['src'],
          liminaOptions: { outputs: { outDir: 'dist', rootDir: 'src' } },
        }),
      });
      const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
        rootDir: fixture.rootDir,
        configPath: fixture.path('limina.config.mjs'),
        scope: { checkers: { tsc: { include: ['packages/*/tsconfig.json'] } } },
      });
      const first = new LiminaPreflightManager({ config });
      const second = new LiminaPreflightManager({ config });
      try {
        const receipt = await first.ensureGeneratedArtifactsMaterialized();
        await writeText(
          fixture.path('packages/lib/package.json'),
          tsconfig({ name: '@fixture/lib', private: true }),
        );
        await writeText(
          fixture.path('packages/lib/src/index.ts'),
          'export const value = 2;',
        );
        await writeText(
          fixture.path('packages/lib/tsconfig.json'),
          tsconfig({
            compilerOptions: { types: [] },
            include: ['src'],
            liminaOptions: { outputs: { outDir: 'dist', rootDir: 'src' } },
          }),
        );
        if (entry !== 'checker') {
          await writeText(
            fixture.path('packages/app/src/index.ts'),
            'export { value } from "../../lib/src/index";',
          );
          await writeText(
            fixture.path('packages/app/package.json'),
            tsconfig({
              name: '@fixture/app',
              private: true,
              dependencies: { '@fixture/lib': 'workspace:*' },
            }),
          );
        }
        const replacement = await second.ensureGeneratedArtifactsMaterialized();
        expect(replacement.graph.artifactPlan.desiredRevision).not.toBe(
          receipt.graph.artifactPlan.desiredRevision,
        );
        vi.spyOn(
          first,
          'ensureGeneratedArtifactsMaterialized',
        ).mockResolvedValue(receipt);
        const calls: TypecheckTarget[] = [];
        const options = {
          config,
          preflight: first,
          runner: passingRunner(calls),
          report: { defer: true },
        };
        const pending =
          entry === 'output'
            ? runBuild({ ...options, cwd: fixture.path('packages/app') })
            : runCheckerBuild({
                ...options,
                ...(entry === 'selected-checker' && {
                  configPath: fixture.path('packages/app/tsconfig.json'),
                }),
              });
        const rejected = await pending;
        expect(rejected).toMatchObject({
          passed: false,
          failureKind: 'execution-admission',
          failedTargets: expect.any(Array),
        });
        expect(rejected.targetResults).toEqual([]);
        expect(rejected.targetOutcomes).toEqual([
          expect.objectContaining({
            status: 'admission-rejected',
            stage: 'mutation',
            decision: 'unavailable',
            diagnostics: [
              expect.objectContaining({
                code: 'LIMINA_EXECUTION_INPUT_UNAVAILABLE',
              }),
            ],
          }),
        ]);
        expect(calls).toHaveLength(0);
        expect(existsSync(fixture.path('packages/app/dist'))).toBe(false);
      } finally {
        first.dispose();
        second.dispose();
        await fixture.cleanup();
      }
    },
  );

  it.each(['add', 'remove', 'package-root', 'empty'] as const)(
    'uses the materialized receipt after a %s replan',
    async (change) => {
      const fixture = await createFixture({
        'packages/a/src/App.svelte': '<p>hello</p>',
        'packages/a/tsconfig.json': tsconfig({
          compilerOptions: { noLib: true, types: [] },
          include: ['src/**/*'],
        }),
        ...(change === 'remove' && {
          'packages/b/src/App.svelte': '<p>second</p>',
          'packages/b/tsconfig.json': tsconfig({
            compilerOptions: { noLib: true, types: [] },
            include: ['src/**/*'],
          }),
        }),
      });
      const config: ResolvedLiminaConfig = withFixtureGovernanceRoot({
        rootDir: fixture.rootDir,
        configPath: fixture.path('limina.config.mjs'),
        scope: {
          checkers: {
            'svelte-check': { include: ['packages/*/tsconfig.json'] },
          },
        },
      });
      const first = new LiminaPreflightManager({ config });
      const second = new LiminaPreflightManager({ config });
      try {
        await first.ensureGeneratedGraph();
        if (change === 'add') {
          await writeText(
            fixture.path('packages/b/src/App.svelte'),
            '<p>added</p>',
          );
          await writeText(
            fixture.path('packages/b/tsconfig.json'),
            tsconfig({
              compilerOptions: { noLib: true, types: [] },
              include: ['src/**/*'],
            }),
          );
        } else if (change === 'package-root') {
          await writeText(
            fixture.path('packages/a/package.json'),
            tsconfig({
              name: '@fixture/a',
              private: true,
              devDependencies: { svelte: '4.0.0' },
            }),
          );
          for (const [packageName, installedName] of [
            ['svelte', 'svelte-v4-min'],
            ['svelte2tsx', 'svelte2tsx'],
            ['typescript', 'typescript'],
          ] as const) {
            await linkInstalledPackage({
              packageName,
              installedName,
              rootDir: fixture.path('packages/a'),
            });
          }
        } else {
          await rm(fixture.path(`packages/${change === 'empty' ? 'a' : 'b'}`), {
            recursive: true,
          });
        }
        await second.ensureGeneratedArtifactsMaterialized();
        const calls: TypecheckTarget[] = [];
        const result = await runCheckerTypecheck({
          config,
          preflight: first,
          runner: passingRunner(calls),
        });
        expect(result.passed).toBe(true);
        expect(result.disabled).toBe(change === 'empty');
        const expected =
          change === 'empty' ? [] : change === 'add' ? ['a', 'b'] : ['a'];
        expect(
          calls
            .map((target) => target.sourceConfigPath)
            .toSorted((a, b) => String(a).localeCompare(String(b))),
        ).toEqual(
          expected.map((name) =>
            fixture.path(`packages/${name}/tsconfig.json`),
          ),
        );
        expect(result.rootConfigPaths).toEqual(
          expected.map((name) =>
            fixture.path(`packages/${name}/tsconfig.json`),
          ),
        );
        for (const target of calls) {
          expect(target.cwd).toBe(
            change === 'package-root'
              ? fixture.path('packages/a')
              : fixture.path(),
          );
        }
      } finally {
        first.dispose();
        second.dispose();
        await fixture.cleanup();
      }
    },
  );

  const svelteLaunchRejection = (configPath: string, message: string) => ({
    passed: false,
    failureKind: 'execution-admission',
    targetResults: [],
    failedTargets: [
      {
        checkerName: 'svelte-check',
        configPath,
        message: expect.stringContaining(message),
        admission: {
          status: 'admission-rejected',
          stage: 'launch',
          decision: 'unavailable',
          diagnostics: [{ code: 'LIMINA_EXECUTION_INPUT_UNAVAILABLE' }],
        },
      },
    ],
  });

  it('rejects a consumer receipt from before Svelte handoff without launching Svelte', async () => {
    const fixture = await createFixture({
      'svelte/src/App.svelte': '<p>hello</p>',
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: { noLib: true, types: [] },
        include: ['src/**/*'],
      }),
    });
    const config = createLiminaConfig(fixture.rootDir);
    const preflight = new LiminaPreflightManager({ config });
    try {
      const receipt = await preflight.ensureGeneratedArtifactsMaterialized();
      const namespace = preflight.artifactNamespace;
      vi.spyOn(
        preflight,
        'ensureGeneratedArtifactsMaterialized',
      ).mockResolvedValueOnce(receipt);
      const calls: TypecheckTarget[] = [];
      await expect(
        runCheckerTypecheck({
          config,
          preflight,
          runner: passingRunner(calls),
        }),
      ).resolves.toMatchObject({
        passed: false,
        failureKind: 'execution-admission',
        targetResults: [],
        failedTargets: [
          expect.objectContaining({
            admission: expect.objectContaining({
              status: 'admission-rejected',
              stage: 'launch',
            }),
            message:
              'Artifact plan belongs to a different preflight generation.',
          }),
        ],
      });
      expect(preflight.artifactNamespace).not.toBe(namespace);
      expect(calls).toHaveLength(0);
    } finally {
      preflight.dispose();
      await fixture.cleanup();
    }
  });

  it.each([
    { file: 'Added.svelte', launch: false },
    { file: 'App.svelte', launch: false },
    { file: 'Excluded.svelte', launch: true },
  ])(
    'checks launch admission after changing Svelte input $file',
    async ({ file, launch }) => {
      const fixture = await createFixture({
        'svelte/src/App.svelte': '<p>hello</p>',
        'svelte/tsconfig.json': tsconfig({
          compilerOptions: { noLib: true, types: [] },
          include: ['src/**/*'],
          exclude: ['src/Excluded.svelte'],
        }),
      });
      const config = createLiminaConfig(fixture.rootDir);
      const preflight = new LiminaPreflightManager({ config });
      const configPath = fixture.path('svelte/tsconfig.json');
      const input = fixture.path('svelte/src', file);
      const contents = '<p>after materialization</p>';
      const planItem = (name: string) => ({
        fail: vi.fn(),
        pass: () => {
          if (name === 'materialize complete reference graph')
            writeFileSync(input, contents);
        },
        skip: vi.fn(),
        start: vi.fn(),
      });
      try {
        const calls: TypecheckTarget[] = [];
        const result = await runCheckerTypecheck({
          config,
          preflight,
          progress: {
            planItem,
            planItems: (names) => names.map(planItem),
            startItem: planItem,
          },
          runner: passingRunner(calls),
        });
        expect(await readFile(input, 'utf8')).toBe(contents);
        if (launch) {
          expect(result).toMatchObject({
            passed: true,
            targetResults: [{ status: 0 }],
          });
          expect(calls).toMatchObject([
            { checkerName: 'svelte-check', sourceConfigPath: configPath },
          ]);
        } else {
          expect(result).toMatchObject(
            svelteLaunchRejection(
              configPath,
              'Analysis input changed during analysis',
            ),
          );
          expect(calls).toHaveLength(0);
        }
      } finally {
        preflight.dispose();
        await fixture.cleanup();
      }
    },
  );

  it('rejects changed source inputs in the current Svelte consumer generation without launching again', async () => {
    const fixture = await createFixture({
      'svelte/src/App.svelte': '<p>hello</p>',
      'svelte/tsconfig.json': tsconfig({
        compilerOptions: { noLib: true, types: [] },
        include: ['src/**/*'],
      }),
    });
    const config = createLiminaConfig(fixture.rootDir);
    const preflight = new LiminaPreflightManager({ config });
    const calls: TypecheckTarget[] = [];
    const check = () =>
      runCheckerTypecheck({ config, preflight, runner: passingRunner(calls) });
    try {
      const initialNamespace = preflight.artifactNamespace;
      await expect(check()).resolves.toMatchObject({ passed: true });
      const consumerNamespace = preflight.artifactNamespace;
      expect(consumerNamespace).not.toBe(initialNamespace);
      expect(calls.map((target) => target.sourceConfigPath)).toEqual([
        fixture.path('svelte/tsconfig.json'),
      ]);

      calls.length = 0;
      await writeText(fixture.path('svelte/src/Added.svelte'), '<p>added</p>');

      await expect(check()).resolves.toMatchObject({
        passed: false,
        failureKind: 'execution-admission',
        targetResults: [],
        failedTargets: [
          expect.objectContaining({
            admission: expect.objectContaining({
              status: 'admission-rejected',
              stage: 'launch',
            }),
            message: expect.stringMatching(
              /Analysis input changed during analysis/u,
            ),
          }),
        ],
      });
      expect(preflight.artifactNamespace).toBe(consumerNamespace);
      expect(calls).toHaveLength(0);
    } finally {
      preflight.dispose();
      await fixture.cleanup();
    }
  });
});
