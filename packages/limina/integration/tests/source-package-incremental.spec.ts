import {
  mkdir,
  readFile,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  expectLiminaSuccess,
  readJson,
  runFixtureLimina,
} from '../helpers/assertions';
import { type PreparedFixture, prepareFixture } from '../helpers/fixture';
import { runLimina } from '../helpers/run-limina';
import { withTscWatch } from '../helpers/tsc-watch';

async function fixture() {
  const prepared = await prepareFixture('source-package-incremental');
  await mkdir(prepared.path('repo/packages/app/node_modules/@audit'), {
    recursive: true,
  });
  await symlink(
    prepared.path('repo/packages/lib'),
    prepared.path('repo/packages/app/node_modules/@audit/lib'),
    'junction',
  );
  return prepared;
}

async function expectTypeFailure(
  prepared: PreparedFixture,
  arguments_: string[],
) {
  const result = await runFixtureLimina(prepared, arguments_);
  expect(result.cancelled).toBe(false);
  expect(result.code, result.stdout + result.stderr).toBe(1);
  return result;
}

async function directCompilerFailure(prepared: PreparedFixture) {
  const require = createRequire(import.meta.url);
  const result = await runLimina({
    cwd: prepared.cwd,
    fixtureName: prepared.fixtureName,
    entry: {
      executable: process.execPath,
      args: [require.resolve('typescript/bin/tsc')],
    },
    args: [
      '-b',
      '.limina/tsconfig/checkers/tsc/tsconfig.build.json',
      '--force',
      '--pretty',
      'false',
    ],
  });
  expect(result.code, result.stdout + result.stderr).toBe(2);
  expect(result.stdout).toContain('TS2322');
}

describe('source package incremental checking', () => {
  it('rechecks a consumer when only an imported output declaration changes', async () => {
    const prepared = await fixture();
    try {
      const { path: locate } = prepared;
      const manifest = locate('repo/packages/lib/package.json');
      const library = await readJson<Record<string, unknown>>(manifest);
      await writeFile(
        manifest,
        JSON.stringify({
          ...library,
          exports: { '.': './product/index.d.ts' },
        }),
      );
      for (const name of ['app', 'lib']) {
        const config = locate(`repo/packages/${name}/tsconfig.json`);
        const text = await readFile(config, 'utf8');
        const parsed = ts.parseConfigFileTextToJson(config, text).config;
        await writeFile(
          config,
          JSON.stringify({
            ...parsed,
            liminaOptions: {
              outputs: { rootDir: './src', outDir: './product' },
            },
          }),
        );
      }
      await mkdir(locate('repo/packages/lib/product'));
      const declaration = locate('repo/packages/lib/product/index.d.ts');
      const valid = 'export declare const label: string;\n';
      await writeFile(declaration, valid);
      await withTscWatch(
        prepared,
        ['build', 'packages/app/tsconfig.json'],
        async (waitForCycle) => {
          await waitForCycle(/Found 0 errors/u);
          await writeFile(declaration, 'export declare const label: number;\n');
          const failure = await waitForCycle(/error TS2322/u);
          expect(failure).toContain('Found 1 error.');
          await writeFile(declaration, valid);
          await waitForCycle(/Found 0 errors/u);
        },
      );
    } finally {
      await prepared.cleanup();
    }
  });

  it('adds and drops a watched declaration reference when the app changes its imports', async () => {
    const prepared = await fixture();
    try {
      const entry = prepared.path('repo/packages/app/src/index.ts');
      const importing = await readFile(entry, 'utf8');
      const standalone = "export const observed: string = 'local';\n";
      const config = prepared.path(
        'repo/.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json',
      );
      const references = async () =>
        (await readJson<{ references?: { path: string }[] }>(config))
          .references ?? [];
      await writeFile(entry, standalone);
      await writeFile(
        prepared.path('repo/packages/lib/src/private.ts'),
        "export const internal: number = 'bad';\n",
      );
      await withTscWatch(
        prepared,
        ['checker', 'build', 'packages/app/tsconfig.json'],
        async (waitForCycle) => {
          await waitForCycle(/Found 0 errors/u);
          expect(await references()).toEqual([]);

          await writeFile(entry, importing);
          const failure = await waitForCycle(
            /private\.ts\(\d+,\d+\): error TS2322/u,
          );
          expect(failure).toContain('Found 1 error.');
          expect(await references()).toEqual([
            { path: '../lib/tsconfig.dts.json' },
          ]);

          await writeFile(entry, standalone);
          await waitForCycle(/Found 0 errors/u);
          expect(await references()).toEqual([]);
        },
      );
    } finally {
      await prepared.cleanup();
    }
  });

  it('generates a reference edge for a governed workspace source package and catches type changes incrementally', async () => {
    const prepared = await fixture();
    try {
      expectLiminaSuccess(await runFixtureLimina(prepared, ['check']));
      const libraryInfo = prepared.path(
        'repo/.limina/tsbuildinfo/checkers/tsc/packages/lib/tsconfig.json.tsbuildinfo',
      );
      const appInfo = prepared.path(
        'repo/.limina/tsbuildinfo/checkers/tsc/packages/app/tsconfig.json.tsbuildinfo',
      );
      const unchangedLibraryInfo = await stat(libraryInfo);
      const unchangedAppInfo = await stat(appInfo);
      expectLiminaSuccess(await runFixtureLimina(prepared, ['check']));
      expect((await stat(libraryInfo)).mtimeMs).toBe(
        unchangedLibraryInfo.mtimeMs,
      );
      expect((await stat(appInfo)).mtimeMs).toBe(unchangedAppInfo.mtimeMs);
      const generatedPath = prepared.path(
        'repo/.limina/tsconfig/checkers/tsc/projects/packages/app/tsconfig.dts.json',
      );
      const config = JSON.parse(await readFile(generatedPath, 'utf8')) as {
        references: { path: string }[];
      };
      expect(config.references).toEqual([{ path: '../lib/tsconfig.dts.json' }]);
      await writeFile(
        prepared.path('repo/packages/lib/src/index.ts'),
        'export const label: number = 42;\n',
      );
      await expectTypeFailure(prepared, ['check']);
      const report = JSON.parse(
        await readFile(
          prepared.path('repo/.limina/check/last-run.json'),
          'utf8',
        ),
      ) as { issues: { code: string }[] };
      expect(
        report.issues.some(
          (issue) => issue.code === 'LIMINA_CHECKER_BUILD_FAILED',
        ),
      ).toBe(true);
      await directCompilerFailure(prepared);
      await writeFile(
        prepared.path('repo/packages/lib/src/index.ts'),
        "export const label: string = 'ready';\n",
      );
      expectLiminaSuccess(await runFixtureLimina(prepared, ['check']));
    } finally {
      await prepared.cleanup();
    }
  });

  it('catches transitive source changes inside a governed workspace source package incrementally', async () => {
    const prepared = await fixture();
    try {
      const leaf = prepared.path('repo/packages/lib/src/value.ts');
      await writeFile(leaf, "export const label: string = 'ready';\n");
      await writeFile(
        prepared.path('repo/packages/lib/src/index.ts'),
        "export { label } from './value.js';\n",
      );
      expectLiminaSuccess(await runFixtureLimina(prepared, ['check']));
      await writeFile(leaf, 'export const label: number = 42;\n');
      await expectTypeFailure(prepared, ['check']);
      await directCompilerFailure(prepared);
    } finally {
      await prepared.cleanup();
    }
  });

  it('preserves build-info on warm runs with unmanaged node_modules declarations and invalidates when managed outputs are missing', async () => {
    const prepared = await fixture();
    try {
      const directory = prepared.path(
        'repo/packages/app/node_modules/@audit/types',
      );
      await mkdir(directory, { recursive: true });
      await writeFile(
        prepared.path(
          'repo/packages/app/node_modules/@audit/types/package.json',
        ),
        JSON.stringify({
          name: '@audit/types',
          type: 'module',
          exports: { '.': { types: './index.d.ts' } },
        }),
      );
      const declaration = prepared.path(
        'repo/packages/app/node_modules/@audit/types/index.d.ts',
      );
      await writeFile(declaration, 'export declare const label: string;');
      await writeFile(
        prepared.path('repo/packages/app/src/index.ts'),
        "import {label} from '@audit/types'; export const result: string = label;",
      );
      expectLiminaSuccess(
        await runFixtureLimina(prepared, ['checker', 'build']),
      );
      const appInfo = prepared.path(
        'repo/.limina/tsbuildinfo/checkers/tsc/packages/app/tsconfig.json.tsbuildinfo',
      );
      const appOutput = prepared.path(
        'repo/.limina/dts/checkers/tsc/packages/app/tsconfig.json/index.d.ts',
      );
      const beforeWarm = await stat(appInfo);
      expectLiminaSuccess(
        await runFixtureLimina(prepared, ['checker', 'build']),
      );
      expect((await stat(appInfo)).mtimeMs).toBe(beforeWarm.mtimeMs);
      await writeFile(declaration, 'export declare const label: number;');
      await unlink(appOutput);
      const changed = await expectTypeFailure(prepared, ['checker', 'build']);
      expect(changed.stdout + changed.stderr).toContain('TS2322');
      await writeFile(declaration, 'export declare const label: string;');
      expectLiminaSuccess(
        await runFixtureLimina(prepared, ['checker', 'build']),
      );
      await unlink(declaration);
      await unlink(appOutput);
      const missing = await expectTypeFailure(prepared, ['checker', 'build']);
      expect(missing.stdout + missing.stderr).toContain('TS2307');
    } finally {
      await prepared.cleanup();
    }
  });

  it('rechecks governed workspace source references for managed user-output builds too', async () => {
    const prepared = await fixture();
    try {
      const appConfigPath = prepared.path('repo/packages/app/tsconfig.json');
      const libraryConfigPath = prepared.path(
        'repo/packages/lib/tsconfig.json',
      );
      for (const configPath of [appConfigPath, libraryConfigPath]) {
        const parsed = ts.readConfigFile(configPath, ts.sys.readFile);
        expect(parsed.error).toBeUndefined();
        const config = parsed.config as object;
        await writeFile(
          configPath,
          JSON.stringify({
            ...config,
            liminaOptions: { outputs: { rootDir: './src', outDir: './dist' } },
          }),
        );
      }
      const arguments_ = ['build', 'packages/app/tsconfig.json'];
      expectLiminaSuccess(await runFixtureLimina(prepared, arguments_));
      await writeFile(
        prepared.path('repo/packages/lib/src/index.ts'),
        'export const label: number = 42;\n',
      );
      const result = await expectTypeFailure(prepared, arguments_);
      expect(result.stdout + result.stderr).toContain('2322');
    } finally {
      await prepared.cleanup();
    }
  });
});
