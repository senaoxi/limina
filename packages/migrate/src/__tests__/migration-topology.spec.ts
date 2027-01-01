import { parse } from 'jsonc-parser';
import type { LiminaConfig } from 'limina';
import { loadConfig } from 'limina/internal/config/runner';
import * as inputTopology from 'limina/internal/core/build-graph/input-topology';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import {
  link,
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
import { promisify } from 'node:util';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runMigration } from '../migration/command';
import { missingTopologyMembers } from '../migration/output-adoption';
import type { RunMigrationOptions } from '../migration/types';
import { useBundledVerifyProcess } from './helpers/bundled-verify-process';
import { createFixturePathResolver } from './helpers/path';

const bundledMigrate = useBundledVerifyProcess('migration-topology-spec');

interface MigrationReport {
  records: {
    configPath: string;
    details?: any;
    kind: string;
    message: string;
  }[];
  verification: {
    diagnostics: string[];
    topologies: {
      command: string;
      reachableSources: Record<string, string[]>;
      sources: string[];
    }[];
  };
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const execFileAsync = promisify(execFile);
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const configModule = (value: unknown): string =>
  `export default ${json(value)};`;
const source = (options: Record<string, unknown> = {}): string =>
  json({ compilerOptions: options, files: ['./src/index.ts'] });
const solution = (...references: string[]): string =>
  json({
    files: [],
    references: references.map((reference) => ({ path: reference })),
  });
const appFile = (relativePath: string): string =>
  `packages/app/${relativePath}`;
const appConfig = (name: string): string => appFile(`${name}/tsconfig.json`);

function sourceLeaf(
  name: string,
  code: string,
  options: Record<string, unknown> = {},
  configName = 'tsconfig.json',
): Record<string, string> {
  return {
    [appFile(`${name}/${configName}`)]: source(options),
    [appFile(`${name}/src/index.ts`)]: code,
  };
}

function rootLeaf(
  name: string,
  config: Record<string, unknown> = {},
  code = 'export {};',
): Record<string, string> {
  return {
    [appConfig(name)]: json({ files: ['index.ts'], ...config }),
    [appFile(`${name}/index.ts`)]: code,
  };
}

async function commitAll(
  rootDirectory: string,
  message: string,
): Promise<void> {
  await execFileAsync('git', ['add', '.'], { cwd: rootDirectory });
  await execFileAsync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--no-gpg-sign',
      '-m',
      message,
    ],
    { cwd: rootDirectory },
  );
}

async function createFixture(
  extra: Record<string, string>,
  configFile = 'limina.config.mjs',
) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), 'limina-adoption-'),
  );
  const rootDirectory = await realpath(temporaryDirectory);
  cleanups.push(() => rm(rootDirectory, { force: true, recursive: true }));

  const locate = createFixturePathResolver(rootDirectory);
  const files: Record<string, string> = {
    'limina.config.mjs': 'export default {};\n',
    'package.json': json({ name: 'root', private: true, type: 'module' }),
    [appFile('good/src/index.ts')]: 'export const good = 1;\n',
    [appConfig('good')]: source({ noEmit: true }),
    [appFile('package.json')]: json({ name: '@fixture/app', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    ...extra,
  };
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(locate(file)), { recursive: true });
    await writeFile(locate(file), content);
  }
  await execFileAsync('git', ['init'], { cwd: rootDirectory });
  await commitAll(rootDirectory, 'fixture');

  const readText = (file: string): Promise<string> =>
    readFile(locate(file), 'utf8');
  const report = async (): Promise<MigrationReport> =>
    JSON.parse(
      await readText('.limina/migration/latest.json'),
    ) as MigrationReport;
  const run = async (options: RunMigrationOptions = {}) =>
    runMigration(
      await loadConfig({
        command: 'migration',
        configLoader: options.configLoader,
        configPath: locate(configFile),
      }),
      { confirmDirtyWorkspace: async () => true, ...options },
    );
  const rerunFresh = async () => {
    await commitAll(rootDirectory, 'after adoption');
    await execFileAsync(
      process.execPath,
      [bundledMigrate.getCliPath(), '--yes'],
      {
        cwd: rootDirectory,
      },
    );
    return JSON.parse(await readText('.limina/migration/latest.json'));
  };

  return {
    expectFreshIdempotent: async () => {
      expect((await rerunFresh()).result.modifiedFiles).toEqual([]);
    },
    expectNoChanges: async () => {
      expect((await run()).modifiedFiles).toEqual([]);
    },
    expectReachable: async (
      entryRelativePath: string,
      expectedRelativePaths: string[],
      existingReport?: MigrationReport,
    ) => {
      const currentReport = existingReport ?? (await report());
      const entryPath = locate(entryRelativePath);
      const expected = expectedRelativePaths.map((relativePath) =>
        locate(relativePath),
      );
      for (const topology of currentReport.verification.topologies) {
        expect(topology.reachableSources[entryPath]).toEqual(expected);
      }
    },
    expectSources: async (
      expectedRelativePaths: string[],
      existingReport?: MigrationReport,
    ) => {
      const currentReport = existingReport ?? (await report());
      const expected = expectedRelativePaths.map((relativePath) =>
        locate(relativePath),
      );
      for (const topology of currentReport.verification.topologies) {
        expect(topology.sources).toEqual(expected);
      }
    },
    path: locate,
    read: async (file: string) =>
      parse(await readText(file)) as Record<string, any>,
    readBytes: (file: string) => readFile(locate(file)),
    readText,
    report,
    run,
    runConsumable: async (options?: RunMigrationOptions) => {
      const result = await run(options);
      expect(result.inputConsumable).toBe(true);
      return result;
    },
  };
}

function recordsByKind(report: MigrationReport, kind: string) {
  return report.records.filter((record) => record.kind === kind);
}

function findRecord(report: MigrationReport, kind: string) {
  return report.records.find((record) => record.kind === kind);
}

describe('migration input topology', () => {
  it.each(['auto', 'tsc'])(
    'preserves solution membership under %s when its include finds only a framework sidecar',
    async (checker) => {
      const entry = appFile('tsconfig.json');
      const member = appFile('tsconfig.lib.json');
      const references = [{ path: './tsconfig.lib.json' }];
      const fixture = await createFixture({
        'limina.config.mjs': `export default ${JSON.stringify({
          regions: {
            checkers: {
              [checker]: checker === 'auto' ? {} : { include: [entry] },
            },
          },
        })};`,
        [entry]: json({ include: ['src/**/*'], references }),
        [member]: json({ files: ['./good/src/index.ts'] }),
        [appFile('src/Loose.vue')]: '<template>sidecar</template>',
      });

      await fixture.runConsumable();
      const migrated = await fixture.read(entry);
      expect(migrated.references).toEqual(references);
      expect(migrated.liminaOptions?.implicitRefs).toBeUndefined();
      const report = await fixture.report();
      expect(
        report.verification.topologies.map((topology) => topology.command),
      ).toEqual(['check', 'graph']);
      await fixture.expectReachable(entry, [member], report);
    },
  );

  it.each(['native', 'tsx'] as const)(
    'finishes check before loading CommonJS configuration in a fresh graph process with %s',
    async (configLoader) => {
      const fixture = await createFixture(
        {
          'limina.config.cjs': `module.exports=(environment)=>{
const completed = require('node:path').join(__dirname, 'check-complete');
if (environment.command === 'check') {
  process.once('exit', () => require('node:fs').writeFileSync(completed, 'ready'));
}
if (environment.command === 'graph') require('node:fs').readFileSync(completed);
require('node:fs').appendFileSync(require('node:path').join(__dirname,'evaluations.jsonl'),JSON.stringify({command:environment.command,pid:process.pid})+'\\n');
return {};};`,
        },
        'limina.config.cjs',
      );

      await fixture.runConsumable({ configLoader });
      const report = await fixture.report();
      expect(
        report.verification.topologies.map((value) => value.command),
      ).toEqual(['check', 'graph']);
      const evaluations = (await fixture.readText('evaluations.jsonl'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { command: string; pid: number });
      const verification = evaluations.filter((value) =>
        ['check', 'graph'].includes(value.command),
      );
      expect(verification.map((value) => value.command)).toEqual([
        'check',
        'graph',
      ]);
      expect(new Set(verification.map((value) => value.pid)).size).toBe(2);
    },
  );

  it('does not execute graph configuration after a failed check process', async () => {
    const fixture = await createFixture({
      'limina.config.mjs': `import { writeFileSync } from 'node:fs';
export default ({ command }) => {
  if (command === 'check') throw new Error('check configuration failed');
  if (command === 'graph') writeFileSync(new URL('./graph-ran', import.meta.url), '');
  return {};
};`,
    });
    const result = await fixture.run();
    expect(result.inputConsumable).toBe(false);
    expect((await fixture.report()).verification).toMatchObject({
      diagnostics: [expect.stringContaining('check configuration failed')],
      topologies: [],
    });
    expect(fs.existsSync(fixture.path('graph-ran'))).toBe(false);
  });

  it('keeps broken default and named solution members and the references that require them', async () => {
    const parent = solution('./good', './empty', './named/tsconfig.lib.json');
    const fixture = await createFixture({
      [appConfig('empty')]: '',
      [appFile('named/tsconfig.lib.json')]: '',
      [appFile('tsconfig.json')]: parent,
    });
    const result = await fixture.run();

    expect(result.inputConsumable).toBe(false);
    expect(result.isolatedFiles).toEqual([]);
    expect(await fixture.readText(appFile('tsconfig.json'))).toBe(parent);
    for (const file of ['empty/tsconfig.json', 'named/tsconfig.lib.json']) {
      expect(await fixture.readText(appFile(file))).toBe('');
      expect(result.incompleteFiles).toContain(fixture.path(appFile(file)));
    }
    expect(await fixture.readText('limina.config.mjs')).toBe(
      'export default {};\n',
    );
    expect(result.modifiedFiles).toContain(fixture.path(appConfig('good')));
  });

  it('reports unresolved observations separately from fresh input consumption', async () => {
    const fixture = await createFixture({
      [appConfig('good')]: source({ noEmit: true, noLib: true, types: [] }),
      [appFile('good/src/index.ts')]:
        "import type { Missing } from 'not-installed'; export type Result = Missing;",
    });
    const result = await fixture.runConsumable();
    const diagnostics = result.analysisDiagnostics.join('\n');

    expect(result.comparisonComplete).toBe(false);
    expect(diagnostics).toContain('not-installed');
    expect(diagnostics).toContain('good/src/index.ts:1');
    expect(diagnostics).toContain('declaration-reference-inference');
  });

  it('rejects manifest drift after confirmation and publishes the failed attempt without writing configs', async () => {
    const fixture = await createFixture({ 'README.md': 'original' });
    const before = await fixture.readText(appConfig('good'));
    await writeFile(fixture.path('README.md'), 'dirty');

    await expect(
      fixture.run({
        confirmDirtyWorkspace: async () => {
          await writeFile(
            fixture.path(appFile('package.json')),
            json({ name: '@fixture/changed', private: true }),
          );
          return true;
        },
      }),
    ).rejects.toThrow('Migration planning input changed before writing');
    expect(await fixture.readText(appConfig('good'))).toBe(before);
    const report = await fixture.report();
    expect(findRecord(report, 'migration-failed')?.message).toContain(
      'package.json',
    );
    expect(report.verification.topologies).toEqual([]);
  });

  it('retains missing-file sources and native declarations while migrating healthy siblings', async () => {
    const fixture = await createFixture({
      [appConfig('missing')]: json({
        files: ['generated.ts'],
        references: [{ path: '../good' }],
      }),
    });

    await fixture.runConsumable();
    const migrated = await fixture.read(appConfig('missing'));
    expect(migrated.references).toBeUndefined();
    expect(migrated.files).toEqual(['generated.ts']);
    expect(migrated.liminaOptions.implicitRefs).toEqual([
      expect.objectContaining({ path: '../good/tsconfig.json' }),
    ]);
    expect((await fixture.read(appConfig('good'))).$schema).toBeDefined();
    const report = await fixture.report();
    expect(recordsByKind(report, 'isolated')).toEqual([]);
    const analysis = findRecord(report, 'dependency-analysis')!.details;
    expect(analysis.complete).toBe(false);
    expect(analysis.diagnostics.join('\n')).toContain('generated.ts');
    await fixture.expectNoChanges();
  });

  it('removes source references targeting solutions without synthesizing implicitRefs while keeping the solution governed', async () => {
    const fixture = await createFixture({
      ...rootLeaf('client', {
        references: [
          { path: '../wrapper' },
          { path: '../standalone/tsconfig.lib.json' },
        ],
      }),
      [appFile('standalone/tsconfig.lib.json')]: json({
        files: ['generated.ts'],
      }),
      [appFile('wrapper/index.ts')]: 'export {};',
      [appFile('wrapper/tsconfig.group.json')]: solution('./tsconfig.lib.json'),
      [appConfig('wrapper')]: solution('./tsconfig.group.json'),
      [appFile('wrapper/tsconfig.lib.json')]: json({ files: ['index.ts'] }),
    });
    await fixture.runConsumable();
    const client = await fixture.read(appConfig('client'));

    expect(client.references).toBeUndefined();
    expect(client.liminaOptions.implicitRefs).toEqual([
      expect.objectContaining({ path: '../standalone/tsconfig.lib.json' }),
    ]);
    expect(
      (await fixture.read(appFile('standalone/tsconfig.lib.json'))).$schema,
    ).toBeDefined();
    const report = await fixture.report();
    expect(
      findRecord(report, 'removed-source-to-solution-reference')?.details,
    ).toMatchObject({
      target: fixture.path(appConfig('wrapper')),
    });
    await fixture.expectReachable(
      appConfig('wrapper'),
      [appFile('wrapper/tsconfig.lib.json')],
      report,
    );
    await fixture.expectNoChanges();
  });

  it('rejects self-hiding output while adopting the source and accepting an independent safe output', async () => {
    const fixture = await createFixture({
      ...sourceLeaf('tools', 'export const tool = 1;', {
        outDir: '.',
        rootDir: './src',
      }),
      ...sourceLeaf('safe', 'export const safe = 1;', {
        outDir: './dist',
        rootDir: './src',
      }),
    });

    await fixture.runConsumable();
    expect(
      (await fixture.read(appConfig('tools'))).liminaOptions,
    ).toBeUndefined();
    expect(
      (await fixture.read(appConfig('safe'))).liminaOptions.outputs,
    ).toEqual({ outDir: './dist', rootDir: './src' });
    const report = await fixture.report();
    expect(recordsByKind(report, 'isolated')).toEqual([]);
    expect(recordsByKind(report, 'output-rejected')).toHaveLength(1);
    expect(
      findRecord(report, 'output-rejected')?.details.restoredCheck,
    ).toEqual({ complete: true, diagnostics: [], missing: [] });
    await fixture.expectSources(
      [appConfig('good'), appConfig('safe'), appConfig('tools')],
      report,
    );
    const before = await fixture.readBytes(appConfig('tools'));
    await fixture.expectNoChanges();
    expect(await fixture.readBytes(appConfig('tools'))).toEqual(before);
  });

  it('rejects a stable output which hides default and solution-owned named sources', async () => {
    const fixture = await createFixture({
      ...sourceLeaf('producer', 'export const producer = 1;', {
        outDir: '../generated',
      }),
      ...sourceLeaf(
        'generated',
        'export const generated = 1;',
        {},
        'tsconfig.lib.json',
      ),
      [appConfig('generated')]: solution('./tsconfig.lib.json'),
    });

    await fixture.runConsumable();
    expect(
      (await fixture.read(appConfig('producer'))).liminaOptions,
    ).toBeUndefined();
    await fixture.expectReachable(appConfig('generated'), [
      appFile('generated/tsconfig.lib.json'),
    ]);
  });

  it.runIf(process.platform !== 'win32')(
    'retains preceding output decisions when a later output parent is a regular file',
    async () => {
      const fixture = await createFixture({
        ...sourceLeaf('a', 'export const first = 1;', { outDir: './dist' }),
        ...sourceLeaf('b', 'export const next = 1;', {
          outDir: './block/dist',
        }),
        [appFile('b/block')]: 'regular file',
      });

      await expect(fixture.run()).rejects.toThrow('ENOTDIR');
      const report = await fixture.report();
      expect(
        recordsByKind(report, 'output-adopted').map(
          (record) => record.configPath,
        ),
      ).toEqual([fixture.path(appConfig('a'))]);
      expect(
        (await fixture.read(appConfig('a'))).liminaOptions,
      ).toBeUndefined();
    },
  );

  it('rejects mutually hiding proposals once in stable path order without isolating either source', async () => {
    const fixture = await createFixture({
      ...sourceLeaf('a-independent', 'export const first = 1;', {
        outDir: './dist',
      }),
      ...sourceLeaf('c', 'export const last = 1;', { outDir: './dist' }),
      ...sourceLeaf('b', 'export const b = 1;', { outDir: '../a' }),
      ...sourceLeaf('a', 'export const a = 1;', { outDir: '../b' }),
    });

    await fixture.runConsumable();
    const report = await fixture.report();
    expect(
      report.records
        .filter((record) =>
          ['output-adopted', 'output-rejected'].includes(record.kind),
        )
        .map((record) => [record.configPath, record.kind]),
    ).toEqual([
      [fixture.path(appConfig('a-independent')), 'output-adopted'],
      [fixture.path(appConfig('a')), 'output-rejected'],
      [fixture.path(appConfig('b')), 'output-rejected'],
      [fixture.path(appConfig('c')), 'output-adopted'],
    ]);
    expect(recordsByKind(report, 'isolated')).toEqual([]);
    for (const name of ['a', 'b']) {
      expect(
        (await fixture.read(appConfig(name))).liminaOptions,
      ).toBeUndefined();
    }
    await fixture.expectNoChanges();
  });

  it.each<{
    base: Record<string, unknown>;
    name: string;
    own: Record<string, unknown>;
  }>([
    {
      base: {},
      name: 'direct noEmit',
      own: { noEmit: true, outDir: './dist' },
    },
    {
      base: { noEmit: true },
      name: 'inherited noEmit',
      own: { outDir: './dist' },
    },
    { base: {}, name: 'rootDir only', own: { rootDir: './src' } },
    {
      base: {},
      name: 'declaration only',
      own: { declaration: true, emitDeclarationOnly: true, outDir: './dist' },
    },
    {
      base: {},
      name: 'split directories',
      own: { declarationDir: './types', outDir: './dist' },
    },
    {
      base: {},
      name: 'outFile',
      own: { module: 'amd', outDir: './dist', outFile: './bundle.js' },
    },
  ])('does not create output intent for $name', async ({ base, own }) => {
    const fixture = await createFixture({
      [appFile('tool/src/index.ts')]: 'export const tool = 1;',
      [appConfig('tool')]: json({
        compilerOptions: own,
        extends: '../tsconfig.base.json',
        files: ['./src/index.ts'],
      }),
      [appFile('tsconfig.base.json')]: json({ compilerOptions: base }),
    });

    await fixture.runConsumable();
    const migrated = await fixture.read(appConfig('tool'));
    expect(migrated).toMatchObject({
      compilerOptions: own,
      extends: '../tsconfig.base.json',
    });
    expect(migrated.liminaOptions).toBeUndefined();
  });

  it('persists exact bad-entry isolation without deactivating its package', async () => {
    const fixture = await createFixture({
      [appFile('tsconfig.json')]: '{ invalid',
    });

    await fixture.runConsumable();
    expect(await fixture.readText(appFile('tsconfig.json'))).toBe('{ invalid');
    const configText = await fixture.readText('limina.config.mjs');
    expect(configText).toContain('checkers');
    expect(configText).toContain('packages/app/tsconfig.json');
    await fixture.expectSources([appConfig('good')]);
    await fixture.expectFreshIdempotent();
    expect(await fixture.readText('limina.config.mjs')).toBe(configText);
  });

  it('preserves all incoming declarations when a referenced config cannot be isolated', async () => {
    const parents = {
      [appConfig('a')]: solution('../shared/tsconfig.lib.json'),
      [appConfig('b')]: solution('../shared/tsconfig.lib.json'),
      [appConfig('c')]: solution('./tsconfig.wrap.json'),
      [appFile('c/tsconfig.wrap.json')]: solution(
        '../shared/tsconfig.lib.json',
        '../good/tsconfig.json',
      ),
      [appConfig('d')]: json({
        files: ['index.ts'],
        references: [{ path: '../shared/tsconfig.lib.json' }],
      }),
      [appConfig('e')]: json({
        files: ['index.ts'],
        liminaOptions: {
          implicitRefs: [
            { path: '../shared/tsconfig.lib.json', reason: 'required' },
          ],
        },
      }),
    };
    const fixture = await createFixture({
      ...parents,
      [appFile('d/index.ts')]: 'export {};',
      [appFile('e/index.ts')]: 'export {};',
      [appFile('shared/tsconfig.lib.json')]: '{ invalid',
    });
    const result = await fixture.run();
    expect(result.inputConsumable).toBe(false);
    expect(result.isolatedFiles).toEqual([]);
    for (const [file, original] of Object.entries(parents))
      expect(await fixture.readText(file)).toBe(original);
  });

  it('escapes literal paths, retains user exclusions and limits the rule to the selected package', async () => {
    const fixture = await createFixture({
      'limina.config.mjs': configModule({
        regions: { checkers: { auto: { exclude: ['scratch/**'] } } },
      }),
      '[tools]/tsconfig.json': '{ root',
      [appConfig('[tools]')]: '{ broken',
      [appConfig('other')]: '',
      ...sourceLeaf('t', 'export {};'),
      'packages/lib/package.json': json({ name: '@fixture/lib' }),
      'packages/lib/[tools]/tsconfig.json': source(),
      'packages/lib/[tools]/src/index.ts': 'export {};',
    });
    const result = await fixture.runConsumable();
    expect(result.isolatedFiles).toHaveLength(3);
    const edited = await fixture.readText('limina.config.mjs');
    const config = (
      await import(`data:text/javascript,${encodeURIComponent(edited)}`)
    ).default as LiminaConfig;
    expect(config.regions?.checkers?.auto?.exclude).toEqual([
      'scratch/**',
      String.raw`./\[tools\]/tsconfig.json`,
      String.raw`packages/app/\[tools\]/tsconfig.json`,
      appConfig('other'),
    ]);
    await fixture.expectSources([
      appConfig('good'),
      appConfig('t'),
      'packages/lib/[tools]/tsconfig.json',
    ]);
    await fixture.expectFreshIdempotent();
  });

  it('retains references through a directory link to a malformed automatic entry', async () => {
    const original = solution('./linked', './good');
    const fixture = await createFixture({
      [appFile('tsconfig.json')]: original,
      [appConfig('bad')]: '{ broken',
    });
    await symlink(
      fixture.path(appFile('bad')),
      fixture.path(appFile('linked')),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const result = await fixture.run();
    expect(result.inputConsumable).toBe(false);
    expect(result.isolatedFiles).toEqual([]);
    expect(await fixture.readText(appFile('tsconfig.json'))).toBe(original);
    expect(await fixture.readText('limina.config.mjs')).toBe(
      'export default {};\n',
    );
  });

  it('rejects an excluded entry selected again by graph on disk', async () => {
    const fixture = await createFixture({
      'limina.config.mjs': `export default { regions: { checkers: { tsc: {
        include: process.argv.at(-1) === 'graph'
          ? ['packages/app/bad/tsconfig.json']
          : ['packages/app/good/tsconfig.json']
      } } } };`,
      [appConfig('bad')]: '{ broken',
    });
    const result = await fixture.run();
    expect(result.isolatedFiles).toEqual([fixture.path(appConfig('bad'))]);
    expect(result.inputConsumable).toBe(false);
    expect((await fixture.report()).verification.diagnostics).toContainEqual(
      expect.stringContaining('graph: Excluded config'),
    );
  });

  it('expands a shared named wrapper for all parents with rebased deduplicated paths', async () => {
    const fixture = await createFixture({
      [appConfig('a')]: solution(
        '../shared/tsconfig.wrap.json',
        '../shared/tsconfig.lib.json',
      ),
      [appConfig('b')]: solution('../shared/tsconfig.wrap.json'),
      ...sourceLeaf(
        'shared',
        'export const value = 1;',
        {},
        'tsconfig.lib.json',
      ),
      [appFile('shared/tsconfig.wrap.json')]: solution('./tsconfig.lib.json'),
    });
    const wrapper = await fixture.readBytes(
      appFile('shared/tsconfig.wrap.json'),
    );

    await fixture.runConsumable();
    for (const parent of ['a', 'b']) {
      expect((await fixture.read(appConfig(parent))).references).toEqual([
        { path: '../shared/tsconfig.lib.json' },
      ]);
    }
    expect(
      await fixture.readBytes(appFile('shared/tsconfig.wrap.json')),
    ).toEqual(wrapper);
  });

  it('expands cyclic named wrappers without losing either source member', async () => {
    // This fixture tests solution membership, not standard-library discovery.
    // Keep both fresh verification processes and the CLI idempotence rerun.
    const options = { noLib: true, types: [] };
    const fixture = await createFixture({
      [appConfig('good')]: source({ ...options, noEmit: true }),
      [appFile('tsconfig.json')]: solution('./a/tsconfig.wrap.json'),
      [appFile('a/tsconfig.wrap.json')]: solution(
        '../b/tsconfig.wrap.json',
        '../x/tsconfig.lib.json',
      ),
      [appFile('b/tsconfig.wrap.json')]: solution(
        '../a/tsconfig.wrap.json',
        '../y/tsconfig.lib.json',
      ),
      ...sourceLeaf('x', 'export const x = 1;', options, 'tsconfig.lib.json'),
      ...sourceLeaf('y', 'export const y = 1;', options, 'tsconfig.lib.json'),
    });

    await fixture.runConsumable();
    await fixture.expectReachable(appFile('tsconfig.json'), [
      appFile('x/tsconfig.lib.json'),
      appFile('y/tsconfig.lib.json'),
    ]);
    await fixture.expectFreshIdempotent();
  });

  it('compensates solution cycle removal for each retained entry', async () => {
    const fixture = await createFixture({
      [appConfig('a')]: solution(
        '../b/tsconfig.json',
        '../x/tsconfig.lib.json',
      ),
      [appConfig('b')]: solution(
        '../a/tsconfig.json',
        '../y/tsconfig.lib.json',
      ),
      ...sourceLeaf('x', 'export const x = 1;', {}, 'tsconfig.lib.json'),
      ...sourceLeaf('y', 'export const y = 1;', {}, 'tsconfig.lib.json'),
    });

    await fixture.runConsumable();
    expect((await fixture.read(appConfig('b'))).references).toEqual([
      { path: '../y/tsconfig.lib.json' },
      { path: '../x/tsconfig.lib.json' },
    ]);
    const report = await fixture.report();
    for (const parent of ['a', 'b']) {
      await fixture.expectReachable(
        appConfig(parent),
        [appFile('x/tsconfig.lib.json'), appFile('y/tsconfig.lib.json')],
        report,
      );
    }
  });

  it('reports dynamic configuration isolation as incomplete while processing independent sources', async () => {
    const dynamicConfig = 'export default async () => ({});\n';
    const fixture = await createFixture({
      'limina.config.mjs': dynamicConfig,
      [appConfig('bad')]: '{ invalid',
    });
    const result = await fixture.run();

    expect(result.processingComplete).toBe(true);
    expect(result.inputConsumable).toBe(false);
    expect(result.modifiedFiles).toContain(fixture.path(appConfig('good')));
    expect(await fixture.readText('limina.config.mjs')).toBe(dynamicConfig);
    expect(
      recordsByKind(await fixture.report(), 'exclusions-not-persisted').length >
        0,
    ).toBe(true);
  });

  it('keeps committed adoption when report publication fails', async () => {
    const fixture = await createFixture({
      '.limina/migration': 'blocked report directory',
    });
    const result = await fixture.runConsumable();

    expect(result.reportWarning).toContain('publication failed');
    expect((await fixture.read(appConfig('good'))).$schema).toBeDefined();
  });

  it.each([
    { complete: true, denied: false },
    { complete: true, denied: true },
    { complete: false, denied: false },
    { complete: false, denied: true },
  ])(
    'compares proved relations or preserves declarations at Coverage boundaries (deny=$denied, complete=$complete)',
    async ({ complete, denied }) => {
      // Ordinary libraries are retained. A declaration that reaches an
      // implementation outside every source config leaves a real Coverage
      // gap; migration must preserve the original explicit references.
      const compilerOptions = { types: [] };
      const governanceConfig = denied
        ? {
            graph: {
              rules: [
                {
                  from: appConfig('a'),
                  deny: {
                    refs: [
                      {
                        path: appConfig('b'),
                        reason: 'Fixture governance restriction',
                      },
                    ],
                  },
                },
              ],
            },
          }
        : {};
      const fixture = await createFixture({
        'limina.config.mjs': configModule(governanceConfig),
        [appConfig('good')]: source({ ...compilerOptions, noEmit: true }),
        [appFile('a/index.ts')]:
          `import type { B } from '../b/index'; import type { D } from '../d/index'; export type A = B & D;${complete ? '' : "import type { Marker } from '../b/entry'; export type Boundary = Marker;"}`,
        [appConfig('a')]: json({
          compilerOptions,
          files: ['./index.ts'],
          liminaOptions: {
            implicitRefs: [{ path: '../c', reason: 'user contract' }],
          },
          references: [{ path: '../b' }, { path: '../c' }],
        }),
        [appFile('b/entry.d.ts')]:
          'export type { Marker } from "../outside/model";',
        ...rootLeaf(
          'b',
          { compilerOptions },
          'export interface B { b: string }',
        ),
        ...rootLeaf(
          'c',
          { compilerOptions },
          'export interface C { c: string }',
        ),
        ...rootLeaf(
          'd',
          { compilerOptions },
          'export interface D { d: string }',
        ),
        [appFile('outside/model.ts')]: 'export interface Marker {}',
      });

      await fixture.runConsumable();
      const config = await fixture.read(appConfig('a'));
      expect(config.references).toBeUndefined();
      expect(config.liminaOptions.implicitRefs).toEqual([
        { path: '../c', reason: 'user contract' },
        ...(complete
          ? []
          : [
              {
                path: '../b/tsconfig.json',
                reason:
                  'Preserved native TypeScript reference ../b during Limina migration.',
              },
            ]),
      ]);
      const report = await fixture.report();
      expect(findRecord(report, 'dependency-analysis')?.message).toBe(
        complete
          ? 'complete'
          : 'incomplete; no definitive difference is inferred',
      );
      expect(
        recordsByKind(report, 'native-comparison').map(
          (record) => record.message,
        ),
      ).toEqual(
        complete
          ? ['N ∩ G', 'N - G']
          : [
              'comparison unavailable; preserving explicit declaration',
              'comparison unavailable; preserving explicit declaration',
            ],
      );
      expect(
        recordsByKind(report, 'inferred-only').map(
          (record) => record.details.toConfigPath,
        ),
      ).toEqual(complete ? [fixture.path(appConfig('d'))] : []);
    },
  );

  it('reports independent relations when conflicting checker authority blocks comparison', async () => {
    const fixture = await createFixture({
      'limina.config.mjs': configModule({
        regions: {
          checkers: {
            tsc: {
              include: [appConfig('a'), appConfig('b'), appConfig('good')],
            },
            'vue-tsc': { include: [appConfig('good')] },
          },
        },
      }),
      ...rootLeaf(
        'a',
        { compilerOptions: { types: [] } },
        'import type { B } from "../b/index"; export type A = B;',
      ),
      ...rootLeaf(
        'b',
        { compilerOptions: { types: [] } },
        'export interface B {}',
      ),
    });

    await fixture.run();
    const analysis = findRecord(
      await fixture.report(),
      'dependency-analysis',
    )!.details;
    expect(analysis.complete).toBe(false);
    expect(analysis.outcome.governance.state).toBe('violations');
    expect(analysis.facts).toContainEqual({
      file: fixture.path(appFile('a/index.ts')),
      fromConfigPath: fixture.path(appConfig('a')),
      specifier: '../b/index',
      toConfigPath: fixture.path(appConfig('b')),
    });
  });

  it('reports incomplete comparison for illegal named checker entries without fabricating an empty graph', async () => {
    const fixture = await createFixture({
      'limina.config.mjs':
        'export default {regions: {checkers:{tsc:{include:["packages/app/named/tsconfig.lib.json"]}}}};',
      ...rootLeaf('a', { references: [{ path: '../good' }] }),
      [appFile('named/index.ts')]: 'export {};',
      [appFile('named/tsconfig.lib.json')]: json({ files: ['index.ts'] }),
    });
    const result = await fixture.run();

    expect(result.processingComplete).toBe(true);
    expect(result.inputConsumable).toBe(false);
    const report = await fixture.report();
    expect(findRecord(report, 'dependency-analysis')?.message).toContain(
      'incomplete',
    );
    expect(
      recordsByKind(report, 'native-comparison').map(
        (record) => record.message,
      ),
    ).toEqual(['comparison unavailable; preserving explicit declaration']);
    expect(
      (await fixture.read(appConfig('a'))).liminaOptions.implicitRefs,
    ).toHaveLength(1);
  });

  it('normalizes a single implicit declaration and isolates invalid shapes without losing healthy siblings', async () => {
    const fixture = await createFixture({
      ...rootLeaf('a', {
        liminaOptions: {
          implicitRefs: { path: '../good', reason: '  ' },
          outputs: {},
        },
      }),
      ...rootLeaf('b', {
        liminaOptions: { implicitRefs: [{ path: 123, reason: 'invalid' }] },
      }),
      ...rootLeaf('c', { liminaOptions: { outputs: { outDir: 123 } } }),
      ...rootLeaf('d', { liminaOptions: [] }),
    });

    await fixture.runConsumable();
    const normalized = await fixture.read(appConfig('a'));
    expect(normalized.liminaOptions.outputs).toEqual({});
    expect(normalized.liminaOptions.implicitRefs).toEqual([
      {
        path: '../good',
        reason: '保留迁移前已有的显式 implicitRef；原声明未提供 reason',
      },
    ]);
    const report = await fixture.report();
    expect(
      recordsByKind(report, 'isolated').map((record) => record.configPath),
    ).toEqual(['b', 'c', 'd'].map((name) => fixture.path(appConfig(name))));
    await fixture.expectSources([appConfig('a'), appConfig('good')], report);
  });

  it('isolates every consumer of a malformed shared base without rewriting extends or the base', async () => {
    const consumer = json({
      extends: '../tsconfig.base.json',
      files: ['index.ts'],
    });
    const fixture = await createFixture({
      [appFile('a/index.ts')]: 'export {};',
      [appConfig('a')]: consumer,
      [appFile('b/index.ts')]: 'export {};',
      [appConfig('b')]: consumer,
      [appFile('tsconfig.base.json')]: '{ broken',
    });

    await fixture.runConsumable();
    expect(await fixture.readText(appFile('tsconfig.base.json'))).toBe(
      '{ broken',
    );
    for (const name of ['a', 'b']) {
      expect(await fixture.readText(appConfig(name))).toBe(consumer);
    }
    await fixture.expectSources([appConfig('good')]);
  });

  it('does not relabel an existing visibility cycle as a rejected optional adoption', async () => {
    const original = json({
      compilerOptions: { outDir: '.' },
      files: ['index.ts'],
      liminaOptions: { outputs: { outDir: '.' } },
    });
    const fixture = await createFixture({
      [appFile('tool/index.ts')]: 'export {};',
      [appConfig('tool')]: original,
    });
    const result = await fixture.run();

    expect(result.inputConsumable).toBe(false);
    expect(await fixture.readText(appConfig('tool'))).toBe(original);
    expect(recordsByKind(await fixture.report(), 'output-rejected')).toEqual(
      [],
    );
  });

  it('does not read or adopt an outside native reference', async () => {
    const fixture = await createFixture({
      'limina.config.mjs':
        "export default {regions: {scope: { exclude: [{ kind: 'nested-package', include: ['outside'], reason: 'Independent external fixture' }] }}};",
      'outside/package.json': json({ name: 'outside', private: true }),
      'outside/tsconfig.json': '{ invalid external target',
      ...rootLeaf('a', {
        references: [{ path: '../../../outside/tsconfig.json' }],
      }),
    });
    const originalRead = ts.sys.readFile;
    const originalRealpath = fs.realpathSync.native;
    const outsideReads: string[] = [];
    const outsideConfigPath = fixture.path('outside/tsconfig.json');
    const readSpy = vi
      .spyOn(ts.sys, 'readFile')
      .mockImplementation((file, encoding) => {
        if (file === outsideConfigPath) {
          outsideReads.push(new Error('Outside config read').stack!);
        }
        return originalRead(file, encoding);
      });
    const realpathSpy = vi
      .spyOn(fs.realpathSync, 'native')
      .mockImplementation((file, options) => {
        if (file === outsideConfigPath) {
          outsideReads.push('Outside config physical-path probe');
        }
        return originalRealpath(file, options);
      });

    try {
      const result = await fixture.runConsumable();
      expect(result.outsideReferenceCount).toBe(1);
      expect(outsideReads).toEqual([]);
      const target = await fixture.read(appConfig('a'));
      expect(target.references).toBeUndefined();
      expect(target.liminaOptions).toBeUndefined();
      expect(
        findRecord(await fixture.report(), 'removed-native-reference')?.message,
      ).toBe('outside activated config topology');
      expect(await fixture.readText('outside/tsconfig.json')).toBe(
        '{ invalid external target',
      );
    } finally {
      readSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });

  it('does not claim consumption when required config isolation is skipped, while independent source writes survive', async () => {
    const fixture = await createFixture({
      [appFile('tsconfig.json')]: '{ invalid',
    });
    await link(
      fixture.path('limina.config.mjs'),
      fixture.path('linked-config.mjs'),
    );
    const result = await fixture.run({
      selectHardlinkStrategy: async () => 'skip',
    });

    expect(result.processingComplete).toBe(true);
    expect(result.inputConsumable).toBe(false);
    expect(result.incompleteFiles).toContain(fixture.path('limina.config.mjs'));
    expect(result.modifiedFiles).toContain(fixture.path(appConfig('good')));
    expect(await fixture.readText('limina.config.mjs')).toBe(
      'export default {};\n',
    );
    expect(await fixture.readText(appFile('tsconfig.json'))).toBe('{ invalid');
  });

  it('splits a mixed default tsconfig.json with downward references into pure solution and tsconfig.source.json', async () => {
    const fixture = await createFixture({
      [appFile('mixed/entry.ts')]: 'export const entry = 1;\n',
      [appFile('mixed/build.ts')]: 'export const built = 1;\n',
      [appFile('mixed/test.ts')]: 'export const tested = 1;\n',
      [appConfig('mixed')]: json({
        files: ['./entry.ts'],
        references: [
          { path: './tsconfig.build.json' },
          { path: './tsconfig.test.json' },
        ],
      }),
      [appFile('mixed/tsconfig.build.json')]: json({ files: ['./build.ts'] }),
      [appFile('mixed/tsconfig.test.json')]: json({ files: ['./test.ts'] }),
    });

    await fixture.runConsumable();
    const solutionConfig = await fixture.read(appConfig('mixed'));
    const sourceConfig = await fixture.read(
      appFile('mixed/tsconfig.source.json'),
    );

    expect(solutionConfig.files).toEqual([]);
    expect(solutionConfig.references).toEqual([
      { path: './tsconfig.source.json' },
      { path: './tsconfig.build.json' },
      { path: './tsconfig.test.json' },
    ]);
    expect(sourceConfig.files).toEqual(['./entry.ts']);
    expect(sourceConfig.references).toBeUndefined();
    expect(sourceConfig.liminaOptions).toBeUndefined();
    const report = await fixture.report();
    expect(findRecord(report, 'split-mixed-source')?.details).toMatchObject({
      sourceConfigPath: fixture.path(appFile('mixed/tsconfig.source.json')),
    });
    await fixture.expectReachable(
      appConfig('mixed'),
      [
        appFile('mixed/tsconfig.build.json'),
        appFile('mixed/tsconfig.source.json'),
        appFile('mixed/tsconfig.test.json'),
      ],
      report,
    );
    await fixture.expectNoChanges();
  });

  it('increments tsconfig.sourceN.json on naming collisions when splitting a mixed default tsconfig.json', async () => {
    const fixture = await createFixture({
      [appFile('collide/entry.ts')]: 'export const entry = 1;\n',
      [appFile('collide/a.ts')]: 'export const a = 1;\n',
      [appFile('collide/b.ts')]: 'export const b = 1;\n',
      [appConfig('collide')]: json({
        files: ['./entry.ts'],
        references: [
          { path: './tsconfig.source.json' },
          { path: './tsconfig.source1.json' },
        ],
      }),
      [appFile('collide/tsconfig.source.json')]: json({ files: ['./a.ts'] }),
      [appFile('collide/tsconfig.source1.json')]: json({ files: ['./b.ts'] }),
    });

    await fixture.runConsumable();
    const solutionConfig = await fixture.read(appConfig('collide'));
    const generatedSource = await fixture.read(
      appFile('collide/tsconfig.source2.json'),
    );
    const existingSource = await fixture.read(
      appFile('collide/tsconfig.source.json'),
    );
    const existingSource1 = await fixture.read(
      appFile('collide/tsconfig.source1.json'),
    );

    expect(solutionConfig.files).toEqual([]);
    expect(solutionConfig.references).toEqual([
      { path: './tsconfig.source2.json' },
      { path: './tsconfig.source.json' },
      { path: './tsconfig.source1.json' },
    ]);
    expect(generatedSource.files).toEqual(['./entry.ts']);
    expect(existingSource.files).toEqual(['./a.ts']);
    expect(existingSource1.files).toEqual(['./b.ts']);
    await fixture.expectNoChanges();
  });

  it('does not split a default source tsconfig.json that only references outside directories', async () => {
    const fixture = await createFixture({
      ...rootLeaf('shared'),
      ...rootLeaf('consumer', {
        files: ['missing.ts'],
        references: [{ path: '../shared/tsconfig.json' }],
      }),
    });

    await fixture.runConsumable();
    const consumer = await fixture.read(appConfig('consumer'));

    const generatedSourcePath = fixture.path(
      appFile('consumer/tsconfig.source.json'),
    );
    expect(fs.existsSync(generatedSourcePath)).toBe(false);
    expect(consumer.files).toEqual(['missing.ts']);
    expect(consumer.references).toBeUndefined();
    expect(consumer.liminaOptions.implicitRefs).toEqual([
      expect.objectContaining({ path: '../shared/tsconfig.json' }),
    ]);
    await fixture.expectNoChanges();
  });

  it('sees post-split mixed configs as solutions so callers drop references without creating invalid implicitRefs', async () => {
    const fixture = await createFixture({
      [appFile('mixed/entry.ts')]: 'export const entry = 1;\n',
      [appFile('mixed/build.ts')]: 'export const built = 1;\n',
      [appConfig('mixed')]: json({
        files: ['./entry.ts'],
        references: [{ path: './tsconfig.build.json' }],
      }),
      [appFile('mixed/tsconfig.build.json')]: json({ files: ['./build.ts'] }),
      ...rootLeaf('caller', {
        references: [{ path: '../mixed/tsconfig.json' }],
      }),
    });

    await fixture.runConsumable();
    const caller = await fixture.read(appConfig('caller'));
    const report = await fixture.report();

    expect(caller.references).toBeUndefined();
    expect(caller.liminaOptions).toBeUndefined();
    expect(
      findRecord(report, 'removed-source-to-solution-reference')?.details,
    ).toMatchObject({
      target: fixture.path(appConfig('mixed')),
    });
    await fixture.expectNoChanges();
  });

  it('flattens downward named wrappers into the split solution while preserving external source references on tsconfig.source.json', async () => {
    const fixture = await createFixture({
      ...rootLeaf('ext'),
      [appFile('pkg/extra.ts')]: 'export const extra = 1;\n',
      [appFile('pkg/tsconfig.extra.json')]: json({ files: ['./extra.ts'] }),
      [appFile('pkg/tsconfig.group.json')]: solution('./tsconfig.extra.json'),
      [appConfig('pkg')]: json({
        files: ['./missing-entry.ts'],
        references: [
          { path: './tsconfig.group.json' },
          { path: '../ext/tsconfig.json' },
        ],
      }),
    });

    await fixture.runConsumable();
    const solutionConfig = await fixture.read(appConfig('pkg'));
    const sourceConfig = await fixture.read(
      appFile('pkg/tsconfig.source.json'),
    );

    expect(solutionConfig.files).toEqual([]);
    expect(solutionConfig.references).toEqual([
      { path: './tsconfig.source.json' },
      { path: './tsconfig.extra.json' },
    ]);
    expect(sourceConfig.references).toBeUndefined();
    expect(sourceConfig.liminaOptions.implicitRefs).toEqual([
      expect.objectContaining({ path: '../ext/tsconfig.json' }),
    ]);
    await fixture.expectNoChanges();
  });

  it('batches alternating adoptable and unadoptable outputs in one topology read while preserving record order', async () => {
    const fixture = await createFixture({
      ...sourceLeaf('a0-noemit', 'export const a0 = 0;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
      ...sourceLeaf('a1-adopt', 'export const a1 = 1;', {
        noLib: true,
        outDir: './dist',
        rootDir: './src',
        types: [],
      }),
      ...sourceLeaf('a2-noemit', 'export const a2 = 2;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
      ...sourceLeaf('a3-adopt', 'export const a3 = 3;', {
        noLib: true,
        outDir: './dist',
        rootDir: './src',
        types: [],
      }),
      [appFile('a4-existing/src/index.ts')]: 'export const a4 = 4;',
      [appConfig('a4-existing')]: json({
        compilerOptions: {
          noLib: true,
          outDir: './dist',
          rootDir: './src',
          types: [],
        },
        files: ['./src/index.ts'],
        liminaOptions: { outputs: { outDir: './dist', rootDir: './src' } },
      }),
      ...sourceLeaf('a5-adopt', 'export const a5 = 5;', {
        noLib: true,
        outDir: './dist',
        rootDir: './src',
        types: [],
      }),
      ...sourceLeaf('a6-noemit', 'export const a6 = 6;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
    });

    let readerReadCalls = 0;
    const originalCreateReader = inputTopology.createInputTopologyReader;
    const spy = vi
      .spyOn(inputTopology, 'createInputTopologyReader')
      .mockImplementation(async (config) => {
        const reader = await originalCreateReader(config);
        return {
          ...reader,
          read: (virtualFiles) => {
            readerReadCalls += 1;
            return reader.read(virtualFiles);
          },
        };
      });

    try {
      await fixture.runConsumable();
    } finally {
      spy.mockRestore();
    }

    expect(readerReadCalls).toBe(1);
    const report = await fixture.report();
    expect(
      report.records
        .filter((record) =>
          ['output-adopted', 'output-not-adopted', 'output-rejected'].includes(
            record.kind,
          ),
        )
        .map((record) => [record.configPath, record.kind]),
    ).toEqual([
      [fixture.path(appConfig('a0-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('a1-adopt')), 'output-adopted'],
      [fixture.path(appConfig('a2-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('a3-adopt')), 'output-adopted'],
      [fixture.path(appConfig('a4-existing')), 'output-not-adopted'],
      [fixture.path(appConfig('a5-adopt')), 'output-adopted'],
      [fixture.path(appConfig('a6-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('good')), 'output-not-adopted'],
    ]);
    for (const adopted of ['a1-adopt', 'a3-adopt', 'a5-adopt']) {
      expect(
        (await fixture.read(appConfig(adopted))).liminaOptions.outputs,
      ).toEqual({ outDir: './dist', rootDir: './src' });
    }
    expect(
      (await fixture.read(appConfig('a4-existing'))).liminaOptions.outputs,
    ).toEqual({ outDir: './dist', rootDir: './src' });
  });

  it('bisects a topology-breaking candidate across interleaved unadoptable configs in exact path order', async () => {
    const fixture = await createFixture({
      ...sourceLeaf('a0-adopt', 'export const a0 = 0;', {
        noLib: true,
        outDir: './dist',
        rootDir: './src',
        types: [],
      }),
      ...sourceLeaf('a1-noemit', 'export const a1 = 1;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
      ...sourceLeaf('a2-selfhide', 'export const a2 = 2;', {
        noLib: true,
        outDir: '.',
        rootDir: './src',
        types: [],
      }),
      ...sourceLeaf('a3-noemit', 'export const a3 = 3;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
      ...sourceLeaf('a4-adopt', 'export const a4 = 4;', {
        noLib: true,
        outDir: './dist',
        rootDir: './src',
        types: [],
      }),
      ...sourceLeaf('a5-noemit', 'export const a5 = 5;', {
        noEmit: true,
        noLib: true,
        types: [],
      }),
    });

    await fixture.runConsumable();
    const report = await fixture.report();
    expect(
      report.records
        .filter((record) =>
          ['output-adopted', 'output-not-adopted', 'output-rejected'].includes(
            record.kind,
          ),
        )
        .map((record) => [record.configPath, record.kind]),
    ).toEqual([
      [fixture.path(appConfig('a0-adopt')), 'output-adopted'],
      [fixture.path(appConfig('a1-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('a2-selfhide')), 'output-rejected'],
      [fixture.path(appConfig('a3-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('a4-adopt')), 'output-adopted'],
      [fixture.path(appConfig('a5-noemit')), 'output-not-adopted'],
      [fixture.path(appConfig('good')), 'output-not-adopted'],
    ]);
    expect(
      (await fixture.read(appConfig('a2-selfhide'))).liminaOptions,
    ).toBeUndefined();
    for (const adopted of ['a0-adopt', 'a4-adopt']) {
      expect(
        (await fixture.read(appConfig(adopted))).liminaOptions.outputs,
      ).toEqual({ outDir: './dist', rootDir: './src' });
    }
  });

  it.runIf(process.platform !== 'win32')(
    'retains interleaved unadoptable decisions only before a fatal output trial error',
    async () => {
      const fixture = await createFixture({
        ...sourceLeaf('a', 'export const a = 1;', {
          noLib: true,
          outDir: './dist',
          types: [],
        }),
        ...sourceLeaf('b-noemit', 'export const b = 1;', {
          noEmit: true,
          noLib: true,
          types: [],
        }),
        ...sourceLeaf('c-blocked', 'export const c = 1;', {
          noLib: true,
          outDir: './block/dist',
          types: [],
        }),
        [appFile('c-blocked/block')]: 'regular file',
        ...sourceLeaf('d-noemit', 'export const d = 1;', {
          noEmit: true,
          noLib: true,
          types: [],
        }),
      });

      await expect(fixture.run()).rejects.toThrow('ENOTDIR');
      const report = await fixture.report();
      expect(
        report.records
          .filter((record) =>
            [
              'output-adopted',
              'output-not-adopted',
              'output-rejected',
            ].includes(record.kind),
          )
          .map((record) => [record.configPath, record.kind]),
      ).toEqual([
        [fixture.path(appConfig('a')), 'output-adopted'],
        [fixture.path(appConfig('b-noemit')), 'output-not-adopted'],
      ]);
    },
  );

  it('missingTopologyMembers detects missing configs, entries, sources, and per-entry reachability', () => {
    const baseline: inputTopology.InputTopologyResult = {
      complete: true,
      configPaths: ['/ws/a.json', '/ws/b.json', '/ws/c.json'],
      diagnostics: [],
      entries: ['/ws/a.json', '/ws/b.json'],
      reachableSources: {
        '/ws/a.json': ['/ws/a.json', '/ws/c.json'],
        '/ws/b.json': ['/ws/b.json'],
      },
      solutions: [],
      sources: ['/ws/a.json', '/ws/b.json', '/ws/c.json'],
    };
    const candidate: inputTopology.InputTopologyResult = {
      complete: true,
      configPaths: ['/ws/a.json'],
      diagnostics: [],
      entries: ['/ws/a.json'],
      reachableSources: {
        '/ws/a.json': ['/ws/a.json'],
      },
      solutions: [],
      sources: ['/ws/a.json'],
    };

    expect(missingTopologyMembers(baseline, candidate)).toEqual([
      '/ws/a.json -> /ws/c.json',
      '/ws/b.json',
      '/ws/b.json -> /ws/b.json',
      '/ws/c.json',
    ]);
  });
});
