import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import {
  environment,
  execute,
  fixture,
  governanceRun,
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { runLimina } from '../helpers/run-limina';

it('keeps Knip aliases scoped to the importing Source Config, including missing mappings', async () => {
  const workspace = verdictWorkspace(['pkg-a']);
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  const project = (...parts: string[]) => file('packages', 'pkg-a', ...parts);
  const put = (name: string, content: string) =>
    writeFileSync(project('src', name), content);
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:true,runtimeModules:['...','local-x','local-x/*']}};",
  );
  writeFileSync(
    project('package.json'),
    JSON.stringify({
      name: '@verdict/pkg-a',
      type: 'module',
      exports: { './a': './src/index.ts', './b': './src/reader.ts' },
    }),
  );
  const route = (names: string[]) =>
    writeFileSync(
      project('tsconfig.json'),
      JSON.stringify({
        files: [],
        references: names.map((name) => ({ path: `./tsconfig.${name}.json` })),
      }),
    );
  const configure = (
    name: string,
    entry: string,
    target: string,
    key: string,
  ) =>
    writeFileSync(
      project(`tsconfig.${name}.json`),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          types: [],
          lib: ['es5'],
          paths: { [key]: [`./src/${target}`] },
        },
        files: [`src/${entry}`, `src/${target}`],
      }),
    );
  const denied = 'LIMINA_SOURCE_UNUSED_MODULE';
  const unused = () => {
    const snapshot = JSON.parse(
      readFileSync(file('.limina', 'source-check', 'last-run.json'), 'utf8'),
    );
    return snapshot.issues
      .map((item: { filePath: string }) => item.filePath)
      .sort((a: string, b: string) => a.localeCompare(b));
  };
  const source = "export { local } from 'local-x/foo';";
  put('another.ts', 'export const local=2;');
  route(['a', 'b']);
  configure('a', 'index.ts', 'local.ts', 'local-x/*');
  configure('b', 'reader.ts', 'another.ts', 'local-x/foo');
  put('index.ts', source);
  put('reader.ts', source);
  expect((await run('both', 'source'))('knip.processes')).toBe(1);
  put('reader.ts', 'export const local=1;');
  await run('single', 'source', denied);
  expect(unused()).toEqual(['packages/pkg-a/src/another.ts']);
  configure('a', 'index.ts', 'local.ts', 'local-x/foo');
  put('reader.ts', source);
  await run('same-key', 'source');
  route(['b', 'a']);
  await run('reversed', 'source');
  configure('b', 'reader.ts', 'another.ts', 'other');
  put('index.ts', 'export const local=1;');
  await run('unmapped', 'source', denied);
  expect(unused()).toEqual([
    'packages/pkg-a/src/another.ts',
    'packages/pkg-a/src/local.ts',
  ]);
});

it.each([false, true])(
  'retries only failed import rules after a first-run policy violation (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = fixture();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    function configure(isAllowed: boolean, reason?: string) {
      const source = {
        forbidCrossPackageRelativeImports: true,
        runtimeModules: isAllowed ? ['fixture-runtime'] : [],
        rules: reason
          ? [
              {
                from: 'tsconfig.json',
                deny: [{ dep: 'fixture-runtime', reason }],
              },
            ]
          : [],
      };
      writeFileSync(
        file('limina.config.mjs'),
        `export default ${JSON.stringify({ source })};`,
      );
    }
    async function resolutions(label: string) {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    }
    writeFileSync(
      file('src', 'index.ts'),
      "import './local.js';\nimport 'fixture-runtime';",
    );
    writeFileSync(file('src', 'local.ts'), 'export {};');
    configure(false);
    const missing = 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED';
    const first = await run('first', 'source', missing);
    expect(first('relative.checked')).toBe(1);
    expect(first('authority.checked')).toBe(1);
    expect(await resolutions('first')).toBeGreaterThan(0);
    const repeat = await run('repeat', 'source', missing);
    expect(await resolutions('repeat')).toBe(0);
    expect(repeat('relative.checked')).toBe(0);
    expect(repeat('region.checked')).toBe(0);
    expect(repeat('authority.checked')).toBe(1);
    expect(repeat('checks')).toBe(first('checks'));
    configure(true);
    const allowed = await run('allowed', 'source');
    expect(await resolutions('allowed')).toBe(0);
    expect(allowed('relative.checked')).toBe(0);
    expect(allowed('authority.checked')).toBe(1);
    configure(true, 'policy rule');
    const denied = 'LIMINA_SOURCE_DEPENDENCY_DENIED';
    const deny = await run('denied', 'source', denied);
    expect(deny('rules.checked')).toBe(2);
    configure(true, 'new reason');
    const renamed = await run('renamed', 'source', denied);
    expect(renamed('rules.checked')).toBe(1);
    expect(renamed('authority.checked')).toBe(0);
    expect(renamed('relative.checked')).toBe(0);
    expect(await resolutions('renamed')).toBe(0);
    configure(false);
    const revoked = await run('revoked', 'source', missing);
    expect(revoked('authority.checked')).toBe(1);
    expect(revoked('rules.checked')).toBe(0);
    expect(revoked('relative.checked')).toBe(0);
    expect(await resolutions('revoked')).toBe(0);
  },
);

it.each([false, true])(
  'checks only affected exports and deny selections with unchanged importers (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace(['pkg-a', 'pkg-b', 'pkg-c']);
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const manifest = (name: string, fields: object) =>
      writeFileSync(
        file('packages', name, 'package.json'),
        JSON.stringify({
          name: `@verdict/${name}`,
          type: 'module',
          private: true,
          ...fields,
        }),
      );
    const provider = (local: string | null, other: string | null) =>
      manifest('pkg-b', {
        exports: { './*': './src/*.ts', './local': local, './other': other },
      });
    const entry = './src/local.ts';
    provider(entry, null);
    manifest('pkg-a', { dependencies: { '@verdict/pkg-b': 'workspace:*' } });
    writeFileSync(
      file('packages', 'pkg-a', 'src', 'index.ts'),
      "export { local } from '@verdict/pkg-b/local';",
    );
    writeFileSync(
      file('packages', 'pkg-a', 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          types: [],
          lib: ['es5'],
          module: 'NodeNext',
          paths: { '@verdict/pkg-b/*': ['../pkg-b/src/*.ts'] },
        },
        include: ['src/**/*.ts'],
      }),
    );
    const cold = await run('cold', 'source');
    expect(cold('exports.checked')).toBe(1);
    provider(entry, './src/index.ts');
    const unrelated = await run('unrelated', 'source');
    expect(unrelated('exports.checked')).toBe(0);
    expect(unrelated('ipc-projects')).toBe(0);
    provider(null, './src/index.ts');
    const blocked = await run(
      'blocked',
      'source',
      'LIMINA_SOURCE_PACKAGE_SUBPATH_NOT_EXPORTED',
    );
    expect(blocked('exports.checked')).toBe(1);
    expect(blocked('scope.checked')).toBe(0);
    if (isDaemonEnabled) expect(blocked('ipc-projects')).toBe(1);
    provider(entry, './src/index.ts');
    await run('restored', 'source');
    const restrict = (name: string) =>
      writeFileSync(
        file('limina.config.mjs'),
        `export default {source:{rules:[{from:'packages/${name}/tsconfig.json',deny:[{dep:'@verdict/pkg-b',reason:'no package imports'}]}]}};`,
      );
    restrict('pkg-c');
    const allowed = await run('allowed', 'source');
    expect(allowed('rules.checked')).toBe(1);
    if (isDaemonEnabled) expect(allowed('ipc-projects')).toBe(1);
    const resolutions = async (label: string) => {
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    expect(await resolutions('allowed')).toBe(0);
    restrict('pkg-a');
    const denied = await run(
      'denied',
      'source',
      'LIMINA_SOURCE_DEPENDENCY_DENIED',
    );
    expect(await resolutions('denied')).toBe(0);
    if (isDaemonEnabled) expect(denied('ipc-projects')).toBe(2);
    expect(denied('rules.checked')).toBe(2);
    expect(denied('exports.checked')).toBe(0);
    expect(denied('ownership.checked')).toBe(0);
  },
);

it.each([false, true])(
  'shares TypeScript classification under tsgo and still rechecks physical resources (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace(['pkg-a']);
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    mkdirSync(file('node_modules', '@typescript'));
    symlinkSync(
      path.dirname(
        createRequire(import.meta.url).resolve(
          '@typescript/native-preview/package.json',
        ),
      ),
      file('node_modules', '@typescript', 'native-preview'),
      'junction',
    );
    writeFileSync(
      file('limina.config.mjs'),
      'export default {regions:{checkers:{auto:{useTsgo:true}}}};',
    );
    const sourcePath = (name: string) => file('packages', 'pkg-a', 'src', name);
    const entry = "import './theme.css';\nexport * from './reader.js';\n";
    writeFileSync(sourcePath('index.ts'), entry);
    writeFileSync(sourcePath('theme.d.ts'), "declare module '*.css';\n");
    writeFileSync(sourcePath('theme.css'), 'body {}');
    const observe = async (label: string, issue?: string) => {
      await run(label, 'source', issue);
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(profileMetric(profile, 'typescript-resolution.calls'), label).toBe(
        0,
      );
      return profileMetric(profile, 'native.module-resolution.calls');
    };
    expect(await observe('initial')).toBeGreaterThan(0);
    expect(await observe('warm')).toBe(0);
    writeFileSync(sourcePath('index.ts'), `${entry}export const n = 1;\n`);
    expect(await observe('body')).toBe(0);
    rmSync(sourcePath('theme.css'));
    await observe('missing', 'LIMINA_SOURCE_RESOURCE_MODULE_NOT_FOUND');
    writeFileSync(sourcePath('theme.css'), 'body {}');
    await observe('restored');
  },
);

it.each([false, true])(
  'uses current Source Config observations for unchanged requests and resolves a retargeted import once (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const initial = await run('initial', 'source');
    const reader = file('packages', 'pkg-a', 'src', 'reader.ts');
    const observe = async (label: string, calls: number, programs = 0) => {
      const outcome = await run(label, 'source');
      const profile = await readAnalysisProfile(
        file('.limina', 'profiles', label),
      );
      expect(profileMetric(profile, 'source-config.live-parse.calls')).toBe(0);
      expect(profileMetric(profile, 'native.module-resolution.calls')).toBe(
        calls,
      );
      if (!isDaemonEnabled) {
        const creations = profile.work.filter(
          (work) => work.op === 'native-program-create',
        );
        expect(creations, label).toHaveLength(programs);
      }
      expect(outcome('region.checked')).toBe(calls);
      expect(outcome('checks')).toBe(initial('checks'));
    };
    await run('primed', 'source');
    await observe('noop', 0);
    writeFileSync(
      reader,
      "export { local } from './local.js'; export const n = 5;",
    );
    await observe('body', 0, 1);
    writeFileSync(
      reader,
      "export { value_pkg_a } from './index.js'; export const n = 5;",
    );
    await observe('retargeted', 1, 1);
    await observe('retargeted-warm', 0);
    if (!isDaemonEnabled) {
      const cache = file('.limina', 'cache', 'source-analysis-v1');
      const [bucket] = readdirSync(cache);
      const index = path.join(cache, bucket!, 'index.liminainfo');
      writeFileSync(index, 'broken');
      await observe('corrupt-index', 0, 2);
      await observe('repaired', 0);
    }
    expect(existsSync(file('.limina', 'cache', 'analysis-v2'))).toBe(false);
  },
);

it('keeps the invalid output field visible when Source repeats a Proof preparation failure', async () => {
  const workspace = fixture();
  const config = workspace.file('tsconfig.json');
  const input = JSON.parse(readFileSync(config, 'utf8'));
  input.liminaOptions = { outputs: { rootDir: 9 } };
  writeFileSync(config, JSON.stringify(input));
  const run = governanceRun(workspace, true);
  await run('invalid-proof', 'proof', 'liminaOptions.outputs.rootDir');
  await run('invalid-source', 'source', 'liminaOptions.outputs.rootDir');
  input.liminaOptions.outputs.rootDir = 'src';
  writeFileSync(config, JSON.stringify(input));
  await run('fixed-source', 'source');
});

it('still checks Source policy when there are no project nodes', async () => {
  const { root, file } = fixture();
  rmSync(file('tsconfig.json'));
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:false,rules:[{from:'missing/tsconfig.json',deny:[]}]}};\n",
  );
  await execute(root, ['source', 'check'], 1);
  const output = file('.limina', 'profiles', 'policy');
  await execute(root, ['source', 'check', '--profile-output', output], 1);
  const snapshot = JSON.parse(
    readFileSync(file('.limina', 'source-check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toMatchObject([
    { code: 'LIMINA_SOURCE_RULE_INVALID' },
  ]);
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    1,
  );
  expect(profileMetric(profile, 'governance.source.facts.visited')).toBe(0);
});

it('replays unmatched Source warnings exactly once on policy hits and matcher reloads', async () => {
  const { root, file } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    "export default {source:{knip:false,rules:[{from:'tsconfig.missing-*.json',deny:[{dep:'node:fs',reason:'unused'}]}]}};\n",
  );
  const check = async (name: string) => {
    const output = file('.limina', 'profiles', name);
    const result = await runLimina({
      cwd: root,
      args: ['source', 'check', '--profile-output', output],
      env: environment,
      fixtureName: 'daemon',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(
      (result.stdout + result.stderr).match(
        /matched 0 active source configs\./g,
      ),
    ).toHaveLength(1);
    return readAnalysisProfile(output);
  };
  expect(
    profileMetric(await check('cold'), 'governance.source.import-policy.hit'),
  ).toBe(0);
  expect(
    profileMetric(await check('warm'), 'governance.source.import-policy.hit'),
  ).toBe(1);
  writeFileSync(
    file('src', 'index.ts'),
    "import './index.js';\nexport const value = 1;\n",
  );
  const edit = await check('edit');
  expect(profileMetric(edit, 'governance.source.import-policy.hit')).toBe(1);
  expect(profileMetric(edit, 'governance.source.import-authority.hit')).toBe(0);
});

it('rejects conflicting direct implementations in Core before executing Source rules', async () => {
  const { root, file } = verdictWorkspace(['pkg-a']);
  const config = file('packages', 'pkg-a', 'tsconfig.json');
  const ordinary = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.lib.json'),
    JSON.stringify(ordinary),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.test.json'),
    JSON.stringify({
      compilerOptions: ordinary.compilerOptions,
      files: ['src/index.ts'],
    }),
  );
  writeFileSync(
    config,
    JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.lib.json' },
        { path: './tsconfig.test.json' },
      ],
    }),
  );
  await execute(root, ['source', 'check'], 1);
  const output = file('.limina', 'profiles', 'overlap');
  await execute(root, ['source', 'check', '--profile-output', output], 1);
  const latest = await execute(root, [
    'check',
    '--issues',
    '--format',
    'json',
    '--invocation',
    readdirSync(file('.limina', 'check', 'invocations'))[0]!.replace(
      /\.json$/u,
      '',
    ),
  ]);
  expect(JSON.parse(latest).issues).toContainEqual(
    expect.objectContaining({
      code: 'LIMINA_GRAPH_DUPLICATE_SOURCE_OWNER',
      filePath: 'packages/pkg-a/src/index.ts',
    }),
  );
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'governance.source.import-authority.checked'),
  ).toBe(0);
  expect(profileMetric(profile, 'governance.source.ipc-projects')).toBe(0);
});

it('accepts multiple leaves without imposing a separate default configuration role', async () => {
  const { root, file } = verdictWorkspace(['pkg-a']);
  writeFileSync(
    file('limina.config.mjs'),
    "export default {regions:{checkers:{tsc:{include:['tsconfig.json']}}}};\n",
  );
  writeFileSync(
    file('tsconfig.json'),
    JSON.stringify({
      files: [],
      references: [
        { path: './packages/pkg-a/tsconfig.json' },
        { path: './packages/pkg-a/tsconfig.extra.json' },
      ],
    }),
  );
  const ordinary = JSON.parse(
    readFileSync(file('packages', 'pkg-a', 'tsconfig.json'), 'utf8'),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.extra.json'),
    JSON.stringify({
      compilerOptions: ordinary.compilerOptions,
      files: ['extra.ts'],
    }),
  );
  writeFileSync(
    file('packages', 'pkg-a', 'extra.ts'),
    'export const extra=1;\n',
  );
  const output = file('.limina', 'profiles', 'invalid');
  const result = await runLimina({
    cwd: root,
    args: ['proof', 'check', '--profile-output', output],
    env: environment,
    fixtureName: 'daemon-proof',
  });
  expect(result.code, result.stderr + result.stdout).toBe(0);
  const profile = await readAnalysisProfile(output);
  expect(
    profileMetric(profile, 'daemon.ipc.governance-task-execute.frames'),
  ).toBe(1);
  expect(profileMetric(profile, 'daemon.ipc.governance-task-skip.frames')).toBe(
    0,
  );
});

it('keeps fact reads local across import edits and rechecks policy when a dependency declaration disappears', async () => {
  const { root, file } = verdictWorkspace(['pkg-b', 'pkg-a', 'pkg-c']);
  mkdirSync(file('node_modules', '@verdict'));
  for (const [consumer, provider] of [
    ['pkg-a', 'pkg-b'],
    ['pkg-b', 'pkg-c'],
  ] as const) {
    const manifest = file('packages', consumer, 'package.json');
    const current = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(
      manifest,
      JSON.stringify({
        ...current,
        dependencies: { [`@verdict/${provider}`]: '*' },
      }),
    );
    symlinkSync(
      file('packages', provider),
      file('node_modules', '@verdict', provider),
      'junction',
    );
  }
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export { value_pkg_b } from '@verdict/pkg-b';\n",
  );
  const provider = file('packages', 'pkg-b', 'src', 'index.ts');
  let precomputed = 0;
  const check = async (step: string, expected: number) => {
    const output = file('.limina', 'profiles', step);
    const result = await runLimina({
      cwd: root,
      args: ['check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'false' },
      fixtureName: 'daemon-governance',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const profile = await readAnalysisProfile(output);
    expect(
      profileMetric(profile, 'governance.source.facts.visited'),
      step,
    ).toBe(3);
    const status = JSON.parse(
      await execute(root, ['daemon', 'status', '--json']),
    );
    // Even with the idle timer disabled the foreground batch computes only
    // the dirty rows. Governance must adopt these without collecting again.
    expect(status.governance.precomputed - precomputed, step).toBe(expected);
    precomputed = status.governance.precomputed;
    expect(
      profileMetric(profile, 'governance.source.facts.collected'),
      step,
    ).toBe(0);
    expect(
      profileMetric(profile, 'governance.source.facts.adopted'),
      step,
    ).toBeGreaterThanOrEqual(expected);
    // graph:check consumes the slim derived topology graph instead of openFacts('graph'),
    // so only structural edge changes (initial / reference) re-evaluate projects.
    expect(profileMetric(profile, 'governance.graph.facts.visited'), step).toBe(
      0,
    );
    expect(
      profileMetric(profile, 'governance.graph.facts.collected'),
      step,
    ).toBe(0);
    expect(
      profileMetric(profile, 'governance.graph.dirty-projects'),
      step,
    ).toBe(step === 'body' ? 0 : 3);
  };
  await check('initial', 3);
  writeFileSync(provider, 'export const value_pkg_b: number = 2;\n');
  await check('body', 1);
  writeFileSync(
    provider,
    "export { value_pkg_c as value_pkg_b } from '@verdict/pkg-c';\n",
  );
  await check('reference', 2);

  // Keep every import intact. Removing only the declaration must invalidate
  // both the Graph check and Source authorization, despite matching imports.
  const manifest = file('packages', 'pkg-a', 'package.json');
  const current = JSON.parse(readFileSync(manifest, 'utf8'));
  writeFileSync(manifest, JSON.stringify({ ...current, dependencies: {} }));
  const output = file('.limina', 'profiles', 'undeclared');
  await execute(root, ['check', '--profile-output', output], 1);
  const snapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toMatchObject([
    { code: 'LIMINA_GRAPH_WORKSPACE_DEPENDENCY_UNDECLARED' },
    { code: 'LIMINA_SOURCE_PACKAGE_IMPORT_UNAUTHORIZED' },
  ]);
  const cold = await runLimina({
    cwd: root,
    args: ['check', '--force'],
    env: { ...environment, LIMINA_DAEMON: 'false' },
    fixtureName: 'daemon-undeclared-cold',
  });
  expect(cold.code, cold.stderr + cold.stdout).toBe(1);
  const coldSnapshot = JSON.parse(
    readFileSync(file('.limina', 'check', 'last-run.json'), 'utf8'),
  );
  expect(snapshot.issues).toEqual(coldSnapshot.issues);
  const profile = await readAnalysisProfile(output);
  expect(profileMetric(profile, 'governance.source.import-policy.hit')).toBe(0);
  // Only A used the declaration. B's import of C and C's clean project still qualify.
  expect(profileMetric(profile, 'governance.source.dirty-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.source.hit-projects')).toBe(2);
  expect(profileMetric(profile, 'governance.source.ipc-projects')).toBe(1);
  expect(profileMetric(profile, 'governance.source.authority.checked')).toBe(1);
});

it('tracks a same-size member swap and manifest restoration in standalone Proof', async () => {
  const { root, file } = verdictWorkspace();
  writeFileSync(
    file('limina.config.mjs'),
    `export default { regions: { scope: { exclude: [
      { kind: 'workspace-package', include: ['.'], reason: 'Packages only.' }
    ] } } };`,
  );
  const status = async () =>
    JSON.parse(await execute(root, ['daemon', 'status', '--json']));
  const manifest = file('packages', 'pkg-b', 'package.json');
  const contents = readFileSync(manifest);
  await execute(root, ['proof', 'check']);
  const before = await status();
  expect(before).toMatchObject({ running: true, pid: expect.any(Number) });
  const check = async (files: string[]) => {
    const result = await runLimina({
      cwd: root,
      args: ['proof', 'check'],
      env: environment,
      fixtureName: 'daemon-selected-package',
    });
    const output = result.stdout + result.stderr;
    expect(result.code, output).toBe(1);
    expect(output).toContain('LIMINA_PROOF_UNCOVERED_SOURCE_FILE');
    for (const name of ['extra.ts', 'uncovered.ts']) {
      if (files.includes(name)) expect(output).toContain(name);
      else expect(output).not.toContain(name);
    }
  };
  rmSync(manifest);
  mkdirSync(file('packages', 'new'));
  writeFileSync(file('packages', 'new', 'package.json'), '{"name":"new"}');
  writeFileSync(file('packages', 'new', 'extra.ts'), 'export const n = 1;');
  const uncovered = file('packages', 'pkg-b', 'uncovered.ts');
  writeFileSync(uncovered, 'export const b = 2;');
  await check(['extra.ts']);
  writeFileSync(manifest, contents);
  await check(['extra.ts', 'uncovered.ts']);
  rmSync(file('packages', 'new', 'package.json'));
  await check(['uncovered.ts']);
  rmSync(uncovered);
  await execute(root, ['proof', 'check']);
  const after = await status();
  expect(after, JSON.stringify({ lastExit: after.lastExit })).toMatchObject({
    running: true,
    pid: before.pid,
  });
});

it.each([
  ['@verdict/pkg-b/missing', 'LIMINA_GRAPH_WORKSPACE_IMPORT_UNRESOLVED'],
  ['@verdict/pkg-b/js', 'missing-type-entry'],
  ['@verdict/pkg-b/outside', 'LIMINA_GRAPH_WORKSPACE_IMPORT_OUTSIDE_GRAPH'],
])(
  'checks workspace imports without a derived edge for %s',
  async (specifier, diagnostic) => {
    const { root, file } = verdictWorkspace();
    const consumer = file('packages', 'pkg-a', 'package.json');
    const manifest = JSON.parse(readFileSync(consumer, 'utf8'));
    writeFileSync(
      consumer,
      JSON.stringify({
        ...manifest,
        dependencies: { '@verdict/pkg-b': '*' },
      }),
    );
    mkdirSync(file('node_modules', '@verdict'));
    symlinkSync(
      file('packages', 'pkg-b'),
      file('node_modules', '@verdict', 'pkg-b'),
      'junction',
    );
    writeFileSync(
      file('packages', 'pkg-b', 'package.json'),
      JSON.stringify({
        name: '@verdict/pkg-b',
        private: true,
        type: 'module',
        exports: { './js': './index.js', './outside': './outside.ts' },
      }),
    );
    for (const name of ['index.js', 'outside.ts']) {
      writeFileSync(file('packages', 'pkg-b', name), 'export const value = 1;');
    }
    const source = file('packages', 'pkg-a', 'src', 'index.ts');
    const original = readFileSync(source, 'utf8');
    await execute(root, ['graph', 'check']);
    writeFileSync(source, `export { value } from '${specifier}';`);
    const check = (isDaemonEnabled: boolean) =>
      runLimina({
        cwd: root,
        args: ['graph', 'check', '--verbose'],
        env: { ...environment, LIMINA_DAEMON: String(isDaemonEnabled) },
        fixtureName: 'daemon',
      });
    for (const isDaemonEnabled of [true, true, false]) {
      const result = await check(isDaemonEnabled);
      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stderr).toContain(specifier);
    }
    writeFileSync(source, original);
    await execute(root, ['graph', 'check']);
  },
);

it('rejects a source config with no inputs even when the reference edges stay unchanged', async () => {
  const { root, file } = verdictWorkspace();
  const sourceConfig = file('packages', 'pkg-a', 'tsconfig.json');
  const original = readFileSync(sourceConfig, 'utf8');
  await execute(root, ['graph', 'check']);
  writeFileSync(
    sourceConfig,
    JSON.stringify({ ...JSON.parse(original), include: ['missing/**/*.ts'] }),
  );
  const result = await runLimina({
    cwd: root,
    args: ['graph', 'check', '--verbose'],
    env: environment,
    fixtureName: 'daemon',
  });
  expect(result.code, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain('TS18003');
  writeFileSync(sourceConfig, original);
  await execute(root, ['graph', 'check']);
});

it('replays unmatched graph rule warnings once on a project reference cache hit', async () => {
  const { root, file } = fixture();
  writeFileSync(
    file('limina.config.mjs'),
    `export default { graph: { rules: [{
      from: 'absent/**/tsconfig.json',
      deny: { refs: [{ path: 'other/**/tsconfig.json', reason: 'denied' }] }
    }] } };`,
  );
  const profile = file('.limina', 'profiles', 'warm');
  for (const profileArguments of [[], ['--profile-output', profile]]) {
    const result = await runLimina({
      cwd: root,
      args: ['graph', 'check', ...profileArguments],
      env: environment,
      fixtureName: 'daemon',
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(
      result.stderr.match(
        /Graph rule pattern .+ matched 0 active source configs\./g,
      ),
    ).toEqual([
      'Graph rule pattern "absent/**/tsconfig.json" at graph.rules[0].from matched 0 active source configs.',
      'Graph rule pattern "other/**/tsconfig.json" at graph.rules[0].deny.refs[0].path matched 0 active source configs.',
    ]);
  }
  const skipped = await readAnalysisProfile(profile);
  expect(
    profileMetric(skipped, 'governance.graph.project-references.hit'),
  ).toBe(1);
});
