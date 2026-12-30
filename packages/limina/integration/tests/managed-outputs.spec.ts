import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  toPortablePath,
  toPortableRelativePath,
} from '../../src/__tests__/helpers/path';
import {
  expectLiminaSuccess,
  formatLiminaResult,
  isExists,
  readJson,
  resolveGeneratedPath,
  runFixtureLimina,
} from '../helpers/assertions';
import { type PreparedFixture, prepareFixture } from '../helpers/fixture';
import { withInterruptedEmit } from '../helpers/interrupted-emit';
import { withTscWatch } from '../helpers/tsc-watch';

interface DeclarationMap {
  file: string;
  sources: string[];
  version: number;
}

interface GeneratedOutputConfig {
  compilerOptions: {
    declaration: boolean;
    declarationMap: boolean;
    noEmit: boolean;
    outDir: string;
    rootDir: string;
    target: string;
    tsBuildInfoFile: string;
  };
  extends: string[];
  files: string[];
  include: unknown[];
}

const checkedInSourcePath = fileURLToPath(
  new URL(
    '../../fixtures/managed-outputs/repo/packages/library/src/index.ts',
    import.meta.url,
  ),
);

const fixtureState: { current: PreparedFixture | undefined } = {
  current: undefined,
};

async function collectNamedEntries(
  rootDirectory: string,
  isPredicate: (entryName: string) => boolean,
): Promise<string[]> {
  const matches: string[] = [];

  const entryNames = await readdir(rootDirectory);
  for (const entryName of entryNames) {
    const entryPath = path.join(rootDirectory, entryName);
    const entryStat = await lstat(entryPath);

    if (isPredicate(entryName)) {
      matches.push(toPortablePath(entryPath));
      continue;
    }

    if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
      matches.push(...(await collectNamedEntries(entryPath, isPredicate)));
    }
  }

  return matches.sort(
    (left, right) => Number(left > right) - Number(left < right),
  );
}

async function scopedOutputConfig(fixture: PreparedFixture): Promise<string> {
  const configs = await collectNamedEntries(
    fixture.path('repo/.limina/tsconfig/checkers/tsc/outputs/targets'),
    (name) => name === 'tsconfig.output.json',
  );
  const match = configs.filter((file) =>
    file.endsWith('/projects/packages/library/tsconfig.output.json'),
  );
  expect(match).toHaveLength(1);
  return match[0];
}

function expectValidDeclarationMap(map: DeclarationMap): void {
  expect(map.version).toBe(3);
  expect(map.file).toBe('index.d.ts');
  expect(map.sources).toHaveLength(1);
  expect(map.sources[0]).toMatch(/src\/index\.ts$/u);
}

beforeEach(async () => {
  fixtureState.current = await prepareFixture('managed-outputs');
});

afterEach(async () => {
  await fixtureState.current?.cleanup();
  fixtureState.current = undefined;
});

describe('managed outputs public CLI integration', () => {
  it.each(['watch', 'direct'] as const)(
    'refuses a competing build after the %s CLI is killed and recovers from late emit',
    async (mode) => {
      const fixture = fixtureState.current!;
      const build =
        mode === 'watch'
          ? ['checker', 'build', 'packages/library/tsconfig.json']
          : ['build', 'packages/library/tsconfig.json'];
      const source = fixture.path('repo/packages/library/src/index.ts');
      const js = fixture.path('repo/packages/library/dist/index.js');
      const declaration = fixture.path('repo/packages/library/dist/index.d.ts');
      const buildInfo = fixture.path(
        mode === 'watch'
          ? 'repo/.limina/tsbuildinfo/checkers/tsc/packages/library/tsconfig.json.tsbuildinfo'
          : 'repo/.limina/tsbuildinfo/build/packages/library/tsconfig.json.tsbuildinfo',
      );

      await withInterruptedEmit(fixture, build, mode, async () => {
        await writeFile(
          source,
          "export const managedValue = 'updated' as const;\n",
        );
        const competing = await runFixtureLimina(fixture, build);
        const failure = formatLiminaResult(competing);
        expect.soft(competing.code, failure).toBe(1);
        expect.soft(failure).toContain('A Checker writer is still using');
        for (const output of [js, declaration, buildInfo]) {
          expect.soft(await isExists(output), output).toBe(false);
        }
      });

      expect(await isExists(buildInfo)).toBe(true);
      expectLiminaSuccess(await runFixtureLimina(fixture, build));
      if (mode === 'watch') {
        const declarations = await collectNamedEntries(
          fixture.path('repo/.limina/dts'),
          (name) => name === 'index.d.ts',
        );
        expect(declarations).toHaveLength(1);
        expect(await readFile(declarations[0], 'utf8')).toContain(
          'export declare const managedValue: "updated";',
        );
        expect(await isExists(js)).toBe(false);
        return;
      }
      expect({
        js: await readFile(js, 'utf8'),
        declaration: await readFile(declaration, 'utf8'),
      }).toEqual({
        js: expect.stringMatching(/managedValue = ['"]updated['"]/u),
        declaration: expect.stringContaining(
          'export declare const managedValue: "updated";',
        ),
      });
    },
  );

  it('allows disjoint writes but keeps an interrupted build bound to its original config', async () => {
    const fixture = fixtureState.current!;
    const build = ['build', 'packages/library/tsconfig.json'];
    const config = fixture.path('repo/packages/library/tsconfig.json');
    await mkdir(fixture.path('repo/second/src'), { recursive: true });
    await copyFile(config, fixture.path('repo/second/tsconfig.json'));
    await writeFile(
      fixture.path('repo/second/src/index.ts'),
      'export const other = 42;\n',
    );
    await writeFile(
      fixture.configPath,
      `export default { regions: { checkers: { tsc: {
        include: ['packages/library/tsconfig.json', 'second/tsconfig.json'],
      } } } };`,
    );
    const other = fixture.path('repo/second/dist/index.js');
    await withInterruptedEmit(fixture, build, 'direct', async () => {
      const generated = await scopedOutputConfig(fixture);
      const before = await readFile(generated, 'utf8');
      expectLiminaSuccess(
        await runFixtureLimina(fixture, ['build', 'second/tsconfig.json']),
      );
      expect(await readFile(other, 'utf8')).toContain('other = 42');
      await writeFile(
        config,
        (await readFile(config, 'utf8')).replace('"./dist"', '"./redirected"'),
      );
      const redirect = await runFixtureLimina(fixture, build);
      expect.soft(redirect.code, formatLiminaResult(redirect)).toBe(1);
      expect.soft(await readFile(generated, 'utf8')).toBe(before);
    });
    expect(await readFile(other, 'utf8')).toContain('other = 42');
    expectLiminaSuccess(await runFixtureLimina(fixture, build));
    expect(
      await readFile(
        fixture.path('repo/packages/library/redirected/index.js'),
        'utf8',
      ),
    ).toContain('initial');
  });

  it('protects an external output across workspaces and rebuilds after ownership changes', async () => {
    const first = fixtureState.current!;
    const second = await prepareFixture('managed-outputs');
    try {
      const build = ['build', 'packages/library/tsconfig.json'];
      const config = second.path('repo/packages/library/tsconfig.json');
      const shared = first.path('repo/packages/library/dist');
      const js = path.join(shared, 'index.js');
      const destination = toPortableRelativePath(path.dirname(config), shared);
      await writeFile(
        config,
        (await readFile(config, 'utf8')).replace('"./dist"', () =>
          JSON.stringify(destination),
        ),
      );
      await writeFile(
        second.path('repo/packages/library/src/index.ts'),
        "export const managedValue = 'other' as const;\n",
      );
      expectLiminaSuccess(await runFixtureLimina(second, build));
      expect(await readFile(js, 'utf8')).toContain('other');

      await withInterruptedEmit(first, build, 'direct', async () => {
        const competing = await runFixtureLimina(second, build);
        const failure = formatLiminaResult(competing);
        expect.soft(competing.code, failure).toBe(1);
        expect.soft(failure).toContain('A Checker writer is still using');
      });

      expect(await readFile(js, 'utf8')).toContain('initial');
      expectLiminaSuccess(await runFixtureLimina(second, build));
      expect(await readFile(js, 'utf8')).toContain('other');
      const afterRecovery = await lstat(js, { bigint: true });
      expectLiminaSuccess(await runFixtureLimina(second, build));
      expect((await lstat(js, { bigint: true })).mtimeNs).toBe(
        afterRecovery.mtimeNs,
      );
    } finally {
      await second.cleanup();
    }
  });

  it('recovers an implementation edit between tsc reading the file and starting its watchers', async () => {
    const fixture = fixtureState.current!;
    const source = fixture.path('repo/packages/library/src/index.ts');
    await writeFile(
      fixture.path('repo/edit-on-emit.cjs'),
      `const fs = require('node:fs');
const open = fs.openSync;
fs.openSync = (file, flags, ...args) => {
  if (flags === 'w' && String(file).endsWith('.tsbuildinfo')) {
    fs.openSync = open;
    const source = 'packages/library/src/index.ts';
    if (fs.readFileSync(source, 'utf8').includes("'initial'"))
      fs.writeFileSync(source, 'export const managedValue: number = false;');
  }
  return open(file, flags, ...args);
};`,
    );
    await appendFile(
      fixture.configPath,
      "\nprocess.env.NODE_OPTIONS = '--require=./edit-on-emit.cjs';\n",
    );
    await withTscWatch(
      fixture,
      ['checker', 'build', 'packages/library/tsconfig.json'],
      async (waitForCycle) => {
        await waitForCycle(/Found 0 errors/u);
        const failure = await waitForCycle(
          /index\.ts\(\d+,\d+\): error TS2322/u,
        );
        expect(failure).toContain('Found 1 error.');
        await writeFile(source, 'export const managedValue: number = 1;\n');
        await waitForCycle(/Found 0 errors/u);
      },
    );
  });

  it('updates watched checker membership when an unimported source is added and removed', async () => {
    const fixture = fixtureState.current!;
    const extra = fixture.path('repo/packages/library/src/extra.ts');
    const config = fixture.path(
      'repo/.limina/tsconfig/checkers/tsc/projects/packages/library/tsconfig.dts.json',
    );
    const members = async () =>
      (await readJson<GeneratedOutputConfig>(config)).files.map((file) =>
        resolveGeneratedPath(config, file),
      );
    await withTscWatch(
      fixture,
      ['checker', 'build', 'packages/library/tsconfig.json'],
      async (waitForCycle) => {
        await waitForCycle(/Found 0 errors/u);
        expect(await members()).not.toContain(extra);

        await writeFile(extra, "export const extra: number = 'bad';\n");
        const failure = await waitForCycle(
          /extra\.ts\(\d+,\d+\): error TS2322/u,
        );
        expect(failure).toContain('Found 1 error.');
        expect(await members()).toContain(extra);

        await rm(extra);
        await waitForCycle(/Found 0 errors/u);
        expect(await members()).not.toContain(extra);
      },
    );
  });

  it('builds and rebuilds the user artifact lifecycle', async () => {
    const preparedFixture = fixtureState.current!;
    const sourceConfigPath = preparedFixture.path(
      'repo/packages/library/tsconfig.json',
    );
    const runtimeSourcePath = preparedFixture.path(
      'repo/packages/library/src/index.ts',
    );
    const environmentSourcePath = preparedFixture.path(
      'repo/packages/library/src/environment.d.ts',
    );
    const outputRoot = preparedFixture.path('repo/packages/library/dist');
    const jsPath = preparedFixture.path('repo/packages/library/dist/index.js');
    const declarationPath = preparedFixture.path(
      'repo/packages/library/dist/index.d.ts',
    );
    const declarationMapPath = preparedFixture.path(
      'repo/packages/library/dist/index.d.ts.map',
    );
    const environmentOutputPath = preparedFixture.path(
      'repo/packages/library/dist/environment.d.ts',
    );
    const tsBuildInfoPath = preparedFixture.path(
      'repo/.limina/tsbuildinfo/build/packages/library/tsconfig.json.tsbuildinfo',
    );
    const checkedInSource = await readFile(checkedInSourcePath, 'utf8');
    const environmentSource = await readFile(environmentSourcePath, 'utf8');

    const firstBuild = await runFixtureLimina(preparedFixture, [
      'build',
      'packages/library/tsconfig.json',
    ]);
    expectLiminaSuccess(firstBuild);
    const outputConfigPath = await scopedOutputConfig(preparedFixture);

    for (const generatedPath of [
      outputConfigPath,
      jsPath,
      declarationPath,
      declarationMapPath,
      environmentOutputPath,
      tsBuildInfoPath,
    ]) {
      expect(await isExists(generatedPath)).toBe(true);
    }

    const firstOutputConfigText = await readFile(outputConfigPath, 'utf8');
    const outputConfig = JSON.parse(
      firstOutputConfigText,
    ) as GeneratedOutputConfig;
    expect(outputConfig.extends).toHaveLength(1);
    expect(
      resolveGeneratedPath(outputConfigPath, outputConfig.extends[0]!),
    ).toBe(sourceConfigPath);
    expect(
      new Set(
        outputConfig.files.map((filePath) =>
          resolveGeneratedPath(outputConfigPath, filePath),
        ),
      ),
    ).toEqual(new Set([runtimeSourcePath, environmentSourcePath]));
    expect(outputConfig.include).toEqual([]);
    expect(outputConfig.compilerOptions).toMatchObject({
      declaration: true,
      declarationMap: true,
      noEmit: false,
      target: 'ES2023',
    });
    expect(
      resolveGeneratedPath(
        outputConfigPath,
        outputConfig.compilerOptions.rootDir,
      ),
    ).toBe(preparedFixture.path('repo/packages/library/src'));
    expect(
      resolveGeneratedPath(
        outputConfigPath,
        outputConfig.compilerOptions.outDir,
      ),
    ).toBe(outputRoot);
    expect(
      resolveGeneratedPath(
        outputConfigPath,
        outputConfig.compilerOptions.tsBuildInfoFile,
      ),
    ).toBe(tsBuildInfoPath);

    const firstJs = await readFile(jsPath, 'utf8');
    const firstDeclaration = await readFile(declarationPath, 'utf8');
    expect(firstJs).toMatch(/managedValue = ['"]initial['"]/u);
    expect(firstDeclaration).toContain(
      'export declare const managedValue: "initial";',
    );
    expectValidDeclarationMap(
      await readJson<DeclarationMap>(declarationMapPath),
    );
    expect(await readFile(environmentOutputPath, 'utf8')).toBe(
      environmentSource,
    );

    await rm(outputRoot, { force: true, recursive: true });
    expect(await isExists(outputRoot)).toBe(false);
    expect(await isExists(tsBuildInfoPath)).toBe(true);

    const recoveredBuild = await runFixtureLimina(preparedFixture, [
      'build',
      'packages/library/tsconfig.json',
    ]);
    expectLiminaSuccess(recoveredBuild);
    const recoveredPaths = [
      jsPath,
      declarationPath,
      declarationMapPath,
      environmentOutputPath,
    ];
    const recoveredEntries = await Promise.all(
      recoveredPaths.map(async (recoveredPath) => [
        toPortablePath(path.relative(outputRoot, recoveredPath)),
        await isExists(recoveredPath),
      ]),
    );
    expect(Object.fromEntries(recoveredEntries)).toEqual({
      'environment.d.ts': true,
      'index.d.ts': true,
      'index.d.ts.map': true,
      'index.js': true,
    });
    expect(await readFile(jsPath, 'utf8')).toBe(firstJs);
    expect(await readFile(declarationPath, 'utf8')).toBe(firstDeclaration);
    expect(await readFile(environmentOutputPath, 'utf8')).toBe(
      environmentSource,
    );

    await writeFile(
      runtimeSourcePath,
      "export const managedValue = 'updated' as const;\n",
    );

    const rebuild = await runFixtureLimina(preparedFixture, [
      'build',
      'packages/library/tsconfig.json',
    ]);
    expectLiminaSuccess(rebuild);

    const rebuiltJs = await readFile(jsPath, 'utf8');
    const rebuiltDeclaration = await readFile(declarationPath, 'utf8');
    expect(rebuiltJs).not.toBe(firstJs);
    expect(rebuiltJs).toMatch(/managedValue = ['"]updated['"]/u);
    expect(rebuiltDeclaration).not.toBe(firstDeclaration);
    expect(rebuiltDeclaration).toContain(
      'export declare const managedValue: "updated";',
    );
    expectValidDeclarationMap(
      await readJson<DeclarationMap>(declarationMapPath),
    );
    expect(await readFile(environmentOutputPath, 'utf8')).toBe(
      environmentSource,
    );
    expect(await readFile(outputConfigPath, 'utf8')).toBe(
      firstOutputConfigText,
    );
    expect(await isExists(tsBuildInfoPath)).toBe(true);
    expect(
      await collectNamedEntries(
        preparedFixture.path(
          'repo/.limina/tsconfig/checkers/tsc/outputs/targets',
        ),
        (entryName) => entryName.endsWith('.output.json'),
      ),
    ).toEqual([outputConfigPath]);
    expect(
      await collectNamedEntries(
        preparedFixture.path('repo/.limina/tsbuildinfo/build'),
        (entryName) => entryName.endsWith('.tsbuildinfo'),
      ),
    ).toEqual([tsBuildInfoPath]);
    expect(
      await collectNamedEntries(
        preparedFixture.path('repo/packages/library'),
        (entryName) =>
          entryName === '.limina' || entryName.endsWith('.tsbuildinfo'),
      ),
    ).toEqual([]);
    expect(await readFile(checkedInSourcePath, 'utf8')).toBe(checkedInSource);
  });
});
