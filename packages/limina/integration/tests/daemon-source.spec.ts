import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { analysisBlockPath } from '../../src/__tests__/helpers/analysis-snapshot';
import type { AnalysisSnapshotIndex } from '../../src/core/analysis-cache/snapshot-shards';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import {
  environment,
  fixture,
  governanceRun,
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { runLimina } from '../helpers/run-limina';

it('rechecks the TS interpretation of an edited TSX root through its unimported alias', async () => {
  const workspace = fixture();
  const { file, status } = workspace;
  const run = governanceRun(workspace, true);
  const target = file('src', 'view.tsx');
  const alias = file('src', 'index.ts');
  rmSync(alias);
  symlinkSync(target, alias, 'file');
  writeFileSync(file('limina.config.mjs'), 'export default {};');
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.view.json' },
        { path: './tsconfig.alias.json' },
      ],
    }),
  );
  for (const [name, input] of [
    ['view', 'src/view.tsx'],
    ['alias', 'src/index.ts'],
  ] as const) {
    writeFileSync(
      file(`tsconfig.${name}.json`),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          jsx: 'preserve',
          types: [],
          lib: ['es2015'],
          composite: true,
          outDir: `./.tsbuild/${name}`,
        },
        files: [input],
      }),
    );
  }
  // The call is text inside a JSX element, but an expression following a
  // type assertion in the .ts project. Both projects read the same bytes.
  const write = (body: string) =>
    writeFileSync(
      target,
      [
        'type span = unknown;',
        'declare global { namespace JSX { interface IntrinsicElements { span: unknown } } }',
        `export const view = <span>${body} /*</span> // */`,
      ].join('\n'),
    );
  write('42');
  await run('seed', 'source');
  const edit = async (body: string) => {
    const before = await status();
    expect(before.prewarm.enabled).toBe(false);
    write(body);
    await vi.waitFor(
      async () =>
        expect((await status()).journal.version).toBeGreaterThan(
          before.journal.version,
        ),
      { timeout: 10_000, interval: 100 },
    );
  };
  await edit("import('fixture-runtime')");
  const issue = {
    code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    evidence: [
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.stringContaining('src/index.ts:3 (kind: dynamic)'),
        ]),
      }),
    ],
  };
  await run('added', 'source', issue);
  await edit('42');
  await run('removed', 'source');
});

it.each([false, true])(
  'keeps current import locations through body edits and expands a changed request (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    writeFileSync(file('limina.config.mjs'), 'export default {};');
    const run = governanceRun(workspace, isDaemonEnabled);
    const check = async (
      label: string,
      body: string,
      line: number,
      name = 'fixture-runtime',
    ) => {
      writeFileSync(
        file('src', 'index.ts'),
        `${body}\nexport const load = () => import('${name}');\n`,
      );
      const diagnostic = expect.arrayContaining([
        expect.stringContaining(`src/index.ts:${line} (kind: dynamic)`),
        expect.stringContaining(`imported specifier: ${name}`),
      ]);
      const issue = {
        code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
        evidence: expect.arrayContaining([
          expect.objectContaining({ lines: diagnostic }),
        ]),
      };
      await run(label, 'source', issue);
      return readAnalysisProfile(file('.limina', 'profiles', label));
    };
    const first = await check('first', 'const n = 1;', 2);
    expect(
      profileMetric(first, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    const longer = await check('longer', 'const n = 123;', 2);
    const moved = await check('moved', 'const n = 4;\n\n', 4);
    const back = await check('restored', 'const n = 1;', 2);
    for (const profile of [longer, moved, back]) {
      expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(0);
      expect(profileMetric(profile, 'program-roots')).toBe(1);
      if (!isDaemonEnabled) continue;
      expect(profileMetric(profile, 'snapshot.source-projects-observed')).toBe(
        1,
      );
      expect(profileMetric(profile, 'snapshot.source-expanded')).toBe(0);
    }
    const other = await check('other', 'const n = 0;\n', 3, 'new-runtime');
    expect(
      profileMetric(other, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    if (isDaemonEnabled)
      expect(profileMetric(other, 'snapshot.source-expanded')).toBe(1);
  },
);

it('retires the changed output context when Source advances a published build', async () => {
  const workspace = verdictWorkspace();
  const { file, root } = workspace;
  for (const packageName of ['pkg-a', 'pkg-b']) {
    const config = file('packages', packageName, 'tsconfig.json');
    const parsed = JSON.parse(readFileSync(config, 'utf8'));
    parsed.compilerOptions.noEmit = false;
    parsed.liminaOptions = { outputs: { rootDir: './src', outDir: './lib' } };
    writeFileSync(config, JSON.stringify(parsed));
  }
  const build = async (label: string) => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: root,
      args: ['check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false' },
      fixtureName: 'daemon-output',
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return readAnalysisProfile(output);
  };
  const initial = await build('initial');
  const run = governanceRun(workspace, true);
  await run('unchanged', 'source');
  const local = file('packages', 'pkg-a', 'src', 'local.ts');
  writeFileSync(local, 'export const local = 2;\n');
  await run('body', 'source');
  const body = await readAnalysisProfile(file('.limina', 'profiles', 'body'));
  expect(profileMetric(body, 'snapshot.source-projects-observed')).toBe(1);
  const next = await build('build');
  expect(profileMetric(next, 'snapshot.session-candidate')).toBe(1);
  expect(next.decisions).not.toContainEqual(
    expect.objectContaining({ layer: 'analysis-snapshot', outcome: 'corrupt' }),
  );
  expect(profileMetric(next, 'program-roots')).toBeLessThan(
    profileMetric(initial, 'program-roots'),
  );
  const declarations = file('.limina', 'dts');
  const outputs = readdirSync(declarations, {
    encoding: 'utf8',
    recursive: true,
  })
    .filter((entry) => path.basename(entry) === 'local.d.ts')
    .map((entry) => readFileSync(path.join(declarations, entry), 'utf8'));
  expect(outputs).toContainEqual(expect.stringContaining('local = 2'));
});

it('rejects a backdated rewrite of an unselected parent block after a bounded Source edit', async () => {
  const workspace = verdictWorkspace();
  const { file, root } = workspace;
  const writer = await runLimina({
    cwd: root,
    args: ['check', '--force'],
    env: { ...environment, LIMINA_DAEMON: 'false' },
    fixtureName: 'daemon-parent',
  });
  expect(writer.code, writer.stdout + writer.stderr).toBe(0);
  const directory = file('.limina', 'cache', 'analysis-v2');
  const [name] = readdirSync(directory);
  const index = path.join(directory, name!, 'index.liminainfo');
  const original = readFileSync(index, 'utf8');
  const { storage } = JSON.parse(original) as AnalysisSnapshotIndex;
  const unrelated = storage.blocks.find(
    (block) =>
      block.kind === 'src' &&
      block.scope === file('packages', 'pkg-b', 'tsconfig.json'),
  );
  expect(unrelated).toBeDefined();
  const run = governanceRun(workspace, true);
  await run('open', 'source');
  const local = file('packages', 'pkg-a', 'src', 'local.ts');
  const edit = async (label: string, value: number) => {
    writeFileSync(local, `export const local = ${value};\n`);
    await run(label, 'source');
    return readAnalysisProfile(file('.limina', 'profiles', label));
  };
  const advanced = await edit('healthy', 2);
  expect(profileMetric(advanced, 'snapshot.source-projects-reused')).toBe(1);
  const block = analysisBlockPath(index, unrelated!);
  const stamp = statSync(block);
  const bytes = readFileSync(block);
  bytes[0] = bytes[0]! ^ 1;
  writeFileSync(block, bytes);
  utimesSync(block, stamp.atime, stamp.mtime);
  const repaired = await edit('corrupt', 3);
  expect(profileMetric(repaired, 'snapshot.source-projects-reused')).toBe(0);
  expect(profileMetric(repaired, 'program-roots')).toBeGreaterThan(1);
  expect(readFileSync(index, 'utf8')).toBe(original);
});

it.each([false, true])(
  'advances successive Source edits without replaying earlier roots and still checks new requests (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const source = (name: string) => file('packages', 'pkg-a', 'src', name);
    const profile = (label: string) =>
      readAnalysisProfile(file('.limina', 'profiles', label));
    await run('initial', 'source');
    const initial = await profile('initial');
    expect(profileMetric(initial, 'governance.source.projects')).toBe(2);
    expect(
      profileMetric(initial, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    // Both edits survive. After A then B, observing A a second time would
    // reveal a stale candidate, even if the verdict happened to be correct.
    for (const name of ['local.ts', 'index.ts']) {
      const input = source(name);
      const text = readFileSync(input, 'utf8');
      writeFileSync(input, text.replace('= 1;', '= 7;'));
      const metric = await run(name, 'source');
      const after = await profile(name);
      expect(profileMetric(after, 'program-roots')).toBe(1);
      expect(profileMetric(after, 'native.module-resolution.calls')).toBe(0);
      expect(metric('dirty-import-files')).toBe(0);
      if (!isDaemonEnabled) continue;
      expect(profileMetric(after, 'snapshot.source-projects-observed')).toBe(1);
      expect(profileMetric(after, 'snapshot.source-projects-reused')).toBe(1);
      expect(profileMetric(after, 'graph.locked-projects.prepared')).toBe(0);
      expect(profileMetric(after, 'source-config.live-parse.calls')).toBe(0);
    }
    const reader = source('reader.ts');
    const original = readFileSync(reader, 'utf8');
    writeFileSync(reader, `${original}import 'unlisted-package';\n`);
    const changed = await run('unauthorized', 'source', {
      code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
      locations: expect.arrayContaining([
        expect.objectContaining({ filePath: 'packages/pkg-a/src/reader.ts' }),
      ]),
    });
    expect(changed('authority.checked')).toBe(1);
    const expanded = await profile('unauthorized');
    expect(profileMetric(expanded, 'program-roots')).toBe(1);
    expect(
      profileMetric(expanded, 'native.module-resolution.calls'),
    ).toBeGreaterThan(0);
    // Equal-size bytes at an earlier mtime can also change birthtime on
    // some filesystems. The new decision must hold across either path.
    const old = statSync(reader);
    const replacement = `${original}/* clean import */\n`.padEnd(old.size, ' ');
    expect(Buffer.byteLength(replacement)).toBe(old.size);
    writeFileSync(reader, replacement);
    utimesSync(reader, old.atime, old.mtimeMs / 1000 - 1);
    await run('repaired', 'source');
  },
);

function linkedVerdictWorkspace() {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const manifest = file('packages', 'pkg-a', 'package.json');
  const consumer = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(
    manifest,
    JSON.stringify({
      ...consumer,
      dependencies: { '@verdict/pkg-b': '*' },
    }),
  );
  mkdirSync(file('node_modules', '@verdict'));
  symlinkSync(
    file('packages', 'pkg-b'),
    file('node_modules', '@verdict', 'pkg-b'),
    'junction',
  );
  return workspace;
}

it.each([false, true])(
  'reports linked private subpaths at the import and rejects malformed exports (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = linkedVerdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export * from './reader.js';\nexport { local as other } from '@verdict/pkg-b/helper';",
    );
    const manifest = file('packages', 'pkg-b', 'package.json');
    const provider = JSON.parse(readFileSync(manifest, 'utf8'));
    const expose = (target: string | null) =>
      writeFileSync(
        manifest,
        JSON.stringify({
          ...provider,
          exports: { './helper': target, './*': './src/*.ts' },
        }),
      );
    expose('./src/local.ts');
    expect((await run('public', 'source'))('exports.checked')).toBe(1);
    expose(null);
    const blocked = await run('private', 'source', {
      code: 'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED',
      locations: expect.arrayContaining([
        expect.objectContaining({
          filePath: 'packages/pkg-a/src/index.ts',
          label: 'import',
          line: 2,
        }),
        expect.objectContaining({
          filePath: 'packages/pkg-b/package.json',
          label: 'exports',
        }),
      ]),
    });
    expect(blocked('exports.checked')).toBe(1);
    expose('../invalid.ts');
    await run('invalid', 'source', { code: 'LIMINA_GRAPH_PREPARE_FAILED' });
    expose('./src/reader.ts');
    await run('restored', 'source');
  },
);

it.each([false, true])(
  'rechecks a runtime-only package export without resolving unchanged ES imports (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = linkedVerdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export * from './reader.js';\nconst helper = require('@verdict/pkg-b/helper');\n",
    );
    const manifest = file('packages', 'pkg-b', 'package.json');
    const provider = JSON.parse(readFileSync(manifest, 'utf8'));
    const observe = async (label: string, target: string | null) => {
      writeFileSync(
        manifest,
        JSON.stringify({ ...provider, exports: { './helper': target } }),
      );
      await run(
        label,
        'source',
        target === null
          ? 'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED'
          : undefined,
      );
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    // The provider's own reader depends on its package format. Only
    // that import and the consumer's require read the changed manifest.
    expect(await observe('initial', './src/index.ts')).toBe(4);
    expect(await observe('retargeted', './src/local.ts')).toBe(2);
    expect(await observe('private', null)).toBe(2);
    expect(await observe('restored', './src/index.ts')).toBe(2);
  },
);

it('keeps cross-package resolutions hot immediately after the first Knip run', async () => {
  const workspace = linkedVerdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export * from './reader.js'; export { local as other } from '@verdict/pkg-b';",
  );
  writeFileSync(
    file('packages', 'pkg-b', 'src', 'index.ts'),
    "export * from './reader.js';",
  );
  const cold = await run('initial', 'source');
  expect(cold('knip.processes')).toBe(2);
  expect(cold('phase.knip-source-usage')).toBeGreaterThan(0);
  expect(cold('phase.prepare-source-check-inputs')).toBeGreaterThan(0);
  const read = (label: string) =>
    readAnalysisProfile(file('.limina', 'profiles', label));
  expect(
    profileMetric(await read('initial'), 'native.module-resolution.calls'),
  ).toBe(5);
  const warm = await run('unchanged', 'source');
  expect(warm('knip.reused')).toBe(2);
  const profile = await read('unchanged');
  expect(profileMetric(profile, 'source-config.live-parse.calls')).toBe(0);
  expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(0);
});

it.each([false, true])(
  'keeps standalone Source on source inputs and reserves output work for a later build (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file, root } = workspace;
    writeFileSync(
      file('limina.config.mjs'),
      "export default {pipelines:{only:['source:check']}};",
    );
    const write = (target: string) =>
      writeFileSync(
        file('src', 'index.ts'),
        `export { value } from "./local.js";\nconst util = require("${target}");\n`,
      );
    const config = {
      compilerOptions: {
        types: [],
        lib: ['es5'],
        module: 'NodeNext',
        rootDir: 'src',
        outDir: 'lib',
      },
      include: ['src/**/*.ts'],
      liminaOptions: { outputs: { rootDir: 'src', outDir: 'lib' } },
    };
    writeFileSync(file('tsconfig.json'), JSON.stringify(config));
    writeFileSync(file('src', 'local.ts'), 'export const value = 1;');
    writeFileSync(file('src', 'util.ts'), 'export const util = 2;');
    write('./util.js');
    const run = governanceRun(workspace, isDaemonEnabled);
    const inspect = async (label: string, calls: number, issue?: string) => {
      const result = await run(label, 'source', issue);
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(
        profileMetric(profile, 'native.module-resolution.calls'),
        label,
      ).toBe(calls);
      if (label === 'warm' || label === 'body')
        expect(
          profileMetric(profile, 'source-config.live-parse.calls'),
          label,
        ).toBe(0);
      expect(profile.graphs.some((graph) => graph.purpose === 'complete')).toBe(
        false,
      );
      expect(
        profile.work.some(
          (work) => work.op === 'graph.validate.declaration-contexts',
        ),
      ).toBe(false);
      return result;
    };
    await inspect('initial', 2);
    await inspect('warm', 0);
    writeFileSync(file('src', 'local.ts'), 'export const value = 3;');
    expect((await inspect('body', 0))('region.checked')).toBe(0);
    write('missing-runtime');
    await inspect('denied', 1, 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED');
    await inspect(
      'still-denied',
      0,
      'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED',
    );
    write('./util.js');
    await inspect('restored', 1);
    const cache = file('.limina', 'cache', 'analysis-v2');
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(file('.limina', 'manifest.json'))).toBe(false);
    const output = file('.limina', 'profiles', 'build');
    const build = await runLimina({
      cwd: root,
      fixtureName: 'governance-output',
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      args: ['graph', 'prepare', '--profile-output', output],
    });
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const prepared = await readAnalysisProfile(output);
    expect(prepared.graphs.some((graph) => graph.purpose === 'complete')).toBe(
      true,
    );
    expect(existsSync(file('.limina', 'manifest.json'))).toBe(true);

    const [name] = readdirSync(cache);
    const index = path.join(cache, name!, 'index.liminainfo');
    const original = readFileSync(index);
    // The build can restore a compiler context with no runtime queries.
    // Keep its baseline, then reuse new Source reads beside it.
    await run('after-build', 'source');
    await inspect('after-build-warm', 0);
    writeFileSync(file('src', 'local.ts'), 'export const value = 4;');
    await inspect('after-build-body', 0);
    const location = file('.limina', 'profiles', 'only');
    const only = await runLimina({
      cwd: root,
      fixtureName: 'source-only',
      env: {
        ...environment,
        LIMINA_DAEMON: String(isDaemonEnabled),
        LIMINA_DAEMON_PREWARM: 'false',
      },
      args: ['check', 'only', '--profile-output', location],
    });
    expect(only.code, only.stdout + only.stderr).toBe(0);
    const named = await readAnalysisProfile(location);
    expect(named.graphs.some((graph) => graph.purpose === 'complete')).toBe(
      false,
    );
    expect(readFileSync(index)).toEqual(original);
  },
);

it.each(['true', 'false'])(
  'rechecks resource disappearance and recovery with daemon=%s even if the importer is unchanged',
  async (mode) => {
    const { root, file } = fixture();
    writeFileSync(
      file('limina.config.mjs'),
      'export default {source:{knip:false}};',
    );
    writeFileSync(
      file('src', 'index.ts'),
      "import './theme.css';\nexport const value = 1;\n",
    );
    writeFileSync(file('src', 'assets.d.ts'), "declare module '*.css';\n");
    const asset = file('src', 'theme.css');
    const check = () =>
      runLimina({
        cwd: root,
        fixtureName: 'asset-verdict',
        args: ['source', 'check'],
        env: { ...environment, LIMINA_DAEMON: mode },
      });
    writeFileSync(asset, '.app {}');
    expect((await check()).code).toBe(0);
    rmSync(asset);
    const missing = await check();
    expect(missing.code).toBe(1);
    expect(missing.stdout + missing.stderr).toContain(
      'Resource module was not found',
    );
    writeFileSync(asset, '.app {}');
    expect((await check()).code).toBe(0);
  },
);
