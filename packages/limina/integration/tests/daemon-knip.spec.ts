import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createLiminaArtifactNamespace } from '../../src/domain/artifacts/namespace';
import { resolveKnipPackageCacheDirectory } from '../../src/source-check/knip/cache-location';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import {
  environment,
  governanceRun,
  verdictWorkspace,
} from '../helpers/daemon-workspace';
import { runLimina } from '../helpers/run-limina';

it.each([false, true])(
  'isolates Knip package execution from plan reuse and retries only the failed package (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    const config = file('limina.config.mjs');
    writeFileSync(config, 'export default {source:{knip:true}};');
    for (const name of ['pkg-a', 'pkg-b'])
      writeFileSync(
        file('packages', name, 'src', 'index.ts'),
        "export * from './reader.js';",
      );
    const cold = await run('cold', 'source');
    expect(cold('knip.processes')).toBe(2);
    if (isDaemonEnabled) {
      expect(cold('knip.members-transferred')).toBe(2);
      expect(existsSync(file('node_modules', '.cache'))).toBe(false);
      expect(existsSync(file('.limina', 'cache', 'knip-v1'))).toBe(true);
    }
    const warm = await run('warm', 'source');
    if (!isDaemonEnabled) expect(warm('knip.plans-reused')).toBe(2);
    expect(warm('knip.members-transferred')).toBe(0);
    expect(warm('knip.processes')).toBe(0);
    expect(warm('checks')).toBe(cold('checks'));

    const knipCacheDirectories = () => {
      const base = file('.limina', 'cache', 'knip-v1');
      if (!existsSync(base)) return [];
      const [configDirectory] = readdirSync(base);
      if (!configDirectory) return [];
      const configRoot = path.join(base, configDirectory);
      return readdirSync(configRoot).map((entry) =>
        path.join(configRoot, entry),
      );
    };
    const sentinels: string[] = [];
    if (isDaemonEnabled) {
      const directories = knipCacheDirectories();
      expect(directories).toHaveLength(2);
      for (const directory of directories) {
        const sentinel = path.join(directory, 'sentinel.txt');
        writeFileSync(sentinel, 'preserve');
        sentinels.push(sentinel);
      }
    }

    const local = file('packages', 'pkg-a', 'src', 'local.ts');
    writeFileSync(local, 'export const local = 42;');
    const body = await run('edited', 'source');
    if (isDaemonEnabled) {
      expect(body('knip.members-transferred')).toBe(1);
      // Ordinary source edit preserves both packages' Knip cache stores.
      expect(sentinels.every((sentinel) => existsSync(sentinel))).toBe(true);
    } else {
      expect(body('knip.plans-reused')).toBe(2);
      expect(body('knip.members-transferred')).toBe(0);
    }
    expect(body('knip.reused')).toBe(1);
    expect(body('knip.processes')).toBe(1);
    expect(body('checks')).toBe(cold('checks'));
    expect(body('scope.checked')).toBe(0);

    if (isDaemonEnabled) {
      // Invalidating pkg-a's source tsconfig clears only pkg-a's Knip cache.
      writeFileSync(
        file('packages', 'pkg-a', 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            noEmit: true,
            strict: true,
            strictNullChecks: true,
            types: [],
            lib: ['es5'],
          },
          include: ['src/**/*.ts'],
        }),
      );
      const tsconfigEdit = await run('tsconfig-edit', 'source');
      expect(tsconfigEdit('knip.reused')).toBe(1);
      expect(tsconfigEdit('knip.processes')).toBe(1);
      expect(tsconfigEdit('knip.members-transferred')).toBe(1);
      expect(sentinels.filter((sentinel) => existsSync(sentinel))).toHaveLength(
        1,
      );
    }

    writeFileSync(
      file('packages', 'pkg-a', 'src', 'extra.ts'),
      'export const extra = 1;',
    );
    const unused = 'LIMINA_SOURCE_UNUSED_MODULE';
    const added = await run('added', 'source', unused);
    if (isDaemonEnabled) {
      expect(added('knip.members-transferred')).toBe(1);
    } else {
      expect(added('knip.plans-reused')).toBe(1);
    }
    expect(added('knip.processes')).toBe(1);
    expect(added('scope.checked')).toBe(1);
    const retry = await run('retry', 'source', unused);
    if (isDaemonEnabled) {
      expect(retry('knip.members-transferred')).toBe(1);
    } else {
      expect(retry('knip.plans-reused')).toBe(2);
      expect(retry('knip.members-transferred')).toBe(0);
    }
    expect(retry('knip.processes')).toBe(1);
    writeFileSync(
      local,
      "export * from './extra.js'; export const local = 42;",
    );
    expect((await run('fixed', 'source'))('knip.processes')).toBe(1);
    writeFileSync(
      config,
      "export default {source:{knip:true},proof:{allowlist:[{glob:'examples/**/*.ts', reason:'examples'}]}};",
    );
    const policy = await run('policy', 'source');
    expect(policy('knip.processes')).toBe(isDaemonEnabled ? 2 : 0);
    expect(policy('scope.checked')).toBe(0);
    expect(policy('ownership.checked')).toBe(0);
    expect(policy('ipc-projects')).toBe(0);

    // Root knip.json change clears all daemon Knip governance marks and caches.
    writeFileSync(
      file('knip.json'),
      JSON.stringify({ ignoreWorkspaces: ['packages/pkg-b'] }),
    );
    const shrink = await run('shrink', 'source');
    expect(shrink('knip.targets')).toBe(1);
    expect(shrink('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(shrink('knip.processes')).toBe(isDaemonEnabled ? 1 : 0);
    rmSync(file('knip.json'));
    const expand = await run('expand', 'source');
    expect(expand('knip.targets')).toBe(2);
    expect(expand('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(expand('knip.processes')).toBe(isDaemonEnabled ? 2 : 1);
  },
);

it.each([false, true])(
  'tracks an exported Knip entry outside direct membership and keeps its peer cached (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('limina.config.mjs'),
      'export default {source:{knip:true}};',
    );
    for (const name of ['reader.ts', 'local.ts'])
      rmSync(file('packages', 'pkg-a', 'src', name));
    writeFileSync(
      file('packages', 'pkg-b', 'src', 'index.ts'),
      "export * from './reader.js';",
    );
    writeFileSync(
      file('packages', 'pkg-a', 'package.json'),
      JSON.stringify({
        name: '@verdict/pkg-a',
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts', './script': './scripts/use.ts' },
        dependencies: { '@verdict/pkg-b': 'workspace:*' },
      }),
    );
    mkdirSync(file('packages', 'pkg-a', 'scripts'));
    const entry = file('packages', 'pkg-a', 'scripts', 'use.ts');
    const used = "export * from '@verdict/pkg-b';";
    const unused = 'LIMINA_SOURCE_UNUSED_WORKSPACE_DEPENDENCY';
    writeFileSync(entry, used);
    expect((await run('initial', 'source'))('knip.processes')).toBe(2);
    expect((await run('warm', 'source'))('knip.processes')).toBe(0);
    writeFileSync(entry, 'export const value = 1;');
    const edited = await run('changed', 'source', unused);
    expect(edited('knip.processes')).toBe(1);
    if (!isDaemonEnabled) expect(edited('knip.plans-reused')).toBe(2);
    expect(edited('scope.checked')).toBe(0);
    writeFileSync(entry, used);
    expect((await run('restored', 'source'))('knip.processes')).toBe(1);
    rmSync(entry);
    expect((await run('removed', 'source', unused))('knip.processes')).toBe(1);
  },
);

it.each([false, true])(
  'rechecks only the consumer of a declared Vite HTML entry (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    writeFileSync(
      file('limina.config.mjs'),
      "export default {source:{knip:{workspaces:{'@verdict/pkg-a':{cache:{dependencies:['./index.html']}}}}}};",
    );
    const vite = createRequire(import.meta.url).resolve('vite/package.json');
    symlinkSync(path.dirname(vite), file('node_modules', 'vite'), 'junction');
    const manifest = file('packages', 'pkg-a', 'package.json');
    const app = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(
      manifest,
      JSON.stringify({ ...app, devDependencies: { vite: '*' } }),
    );
    writeFileSync(
      file('packages', 'pkg-b', 'src', 'index.ts'),
      "export * from './reader.js';",
    );
    const html = file('packages', 'pkg-a', 'index.html');
    writeFileSync(html, '<script type="module" src="/src/reader.ts"></script>');
    expect((await run('cold', 'source'))('knip.processes')).toBe(2);
    writeFileSync(file('packages', 'pkg-a', 'notes.json'), '{}');
    expect((await run('unrelated', 'source'))('knip.reused')).toBe(2);
    writeFileSync(html, '<script type="module" src="/src/local.ts"></script>');
    const changed = await run(
      'changed',
      'source',
      'LIMINA_SOURCE_UNUSED_MODULE',
    );
    expect(changed('knip.processes')).toBe(1);
    expect(changed('knip.reused')).toBe(1);
    expect(changed('scope.checked')).toBe(0);
  },
);

it.each([false, true])(
  'clears Knip cache and reruns packages with cache: false while reusing siblings (daemon %s)',
  async (isDaemonEnabled) => {
    const workspace = verdictWorkspace();
    const { file } = workspace;
    const run = governanceRun(workspace, isDaemonEnabled);
    for (const name of ['pkg-a', 'pkg-b']) {
      writeFileSync(
        file('packages', name, 'src', 'index.ts'),
        "export * from './reader.js';",
      );
    }
    const configPath = file('limina.config.mjs');
    writeFileSync(configPath, 'export default {source:{knip:true}};');
    expect((await run('seed', 'source'))('knip.processes')).toBe(2);

    const namespace = createLiminaArtifactNamespace({
      generation: 0,
      rootDir: workspace.root,
    });
    const packageACacheDirectory = resolveKnipPackageCacheDirectory({
      configPath,
      namespace,
      packageDirectory: file('packages', 'pkg-a'),
    });
    const packageBCacheDirectory = resolveKnipPackageCacheDirectory({
      configPath,
      namespace,
      packageDirectory: file('packages', 'pkg-b'),
    });
    if (isDaemonEnabled) {
      expect(existsSync(packageACacheDirectory)).toBe(true);
      expect(existsSync(packageBCacheDirectory)).toBe(true);
    } else {
      mkdirSync(packageACacheDirectory, { recursive: true });
      writeFileSync(path.join(packageACacheDirectory, 'stale.json'), '{}');
    }

    writeFileSync(
      configPath,
      "export default {source:{knip:{workspaces:{'@verdict/pkg-a':{cache:false}}}}};",
    );
    const firstUncached = await run('uncached-first', 'source');
    expect(firstUncached('knip.processes')).toBe(isDaemonEnabled ? 2 : 1);
    expect(firstUncached('knip.reused')).toBe(isDaemonEnabled ? 0 : 1);
    expect(existsSync(packageACacheDirectory)).toBe(false);
    if (isDaemonEnabled) {
      expect(existsSync(packageBCacheDirectory)).toBe(true);
    }

    const secondUncached = await run('uncached-second', 'source');
    expect(secondUncached('knip.processes')).toBe(1);
    expect(secondUncached('knip.reused')).toBe(1);
    expect(existsSync(packageACacheDirectory)).toBe(false);
  },
);

it('retains package Knip cache invalidation across an intervening graph check with prewarm enabled', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  for (const name of ['pkg-a', 'pkg-b']) {
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  }
  const run = async (label: string, domain: 'graph' | 'source') => {
    const output = file('.limina', 'profiles', label);
    const result = await runLimina({
      cwd: workspace.root,
      args: [domain, 'check', '--profile-output', output],
      env: { ...environment, LIMINA_DAEMON_PREWARM: 'true' },
      fixtureName: 'knip-prewarm-invalidation',
    });
    expect(result.code, result.stderr + result.stdout).toBe(0);
    const profile = await readAnalysisProfile(output);
    return (metric: string) =>
      profileMetric(profile, `governance.source.${metric}`);
  };
  const knipCacheDirectories = () => {
    const base = file('.limina', 'cache', 'knip-v1');
    const [configDirectory] = readdirSync(base);
    const configRoot = path.join(base, configDirectory!);
    return readdirSync(configRoot).map((entry) => path.join(configRoot, entry));
  };

  expect((await run('cold', 'source'))('knip.processes')).toBe(2);
  const directories = knipCacheDirectories();
  expect(directories).toHaveLength(2);
  const sentinels = directories.map((directory) => {
    const sentinel = path.join(directory, 'sentinel.txt');
    writeFileSync(sentinel, 'preserve');
    return sentinel;
  });

  // Invalidate pkg-a's source tsconfig, consume the batch via graph check,
  // then make an ordinary source edit before running source check.
  writeFileSync(
    file('packages', 'pkg-a', 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        noEmit: true,
        strict: true,
        strictNullChecks: true,
        types: [],
        lib: ['es5'],
      },
      include: ['src/**/*.ts'],
    }),
  );
  await run('intervening-graph', 'graph');
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'local.ts'),
    'export const local = 99;',
  );
  const after = await run('after-source', 'source');
  expect(after('knip.reused')).toBe(1);
  expect(after('knip.processes')).toBe(1);
  expect(after('knip.members-transferred')).toBe(1);
  // pkg-a's cache must still be cleared despite the intervening graph check;
  // pkg-b's cache sentinel stays intact.
  expect(sentinels.filter((sentinel) => existsSync(sentinel))).toHaveLength(1);
});

it('stops Knip planning before fetching members when workspace selection is invalid', async () => {
  const workspace = verdictWorkspace();
  writeFileSync(
    workspace.file('limina.config.mjs'),
    `export default {source:{knip:{workspaces:{
      '@verdict/pkg-a':{
        entry:[{files:['packages/pkg-b/src/index.ts'],reason:'Other package'}],
        ignoreFiles:[{file:'packages/pkg-a/src/missing.ts',reason:'Missing file'}]
      },
      missing:{}
    }}}};`,
  );
  const run = governanceRun(workspace, true);
  const invalid = await run('invalid', 'source', {
    code: 'LIMINA_SOURCE_KNIP_CONFIG_INVALID',
    locations: [{ label: 'field', scope: 'source.knip.workspaces["missing"]' }],
  });
  expect(invalid('knip.members-transferred')).toBe(0);
  expect(invalid('knip.processes')).toBe(0);
});

it('validates Knip file policy after a package loses its last source project or is ignored', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  const config = file('packages', 'pkg-a', 'tsconfig.json');
  const project = readFileSync(config);
  writeFileSync(
    file('limina.config.mjs'),
    `export default {source:{knip:{workspaces:{'@verdict/pkg-a':{
      ignoreFiles:[{file:'packages/pkg-a/src/reader.ts',reason:'Loaded externally'}]
    }}}}};`,
  );
  for (const name of ['pkg-a', 'pkg-b'])
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  expect((await run('initial', 'source'))('knip.processes')).toBe(2);
  expect((await run('warm', 'source'))('knip.members-transferred')).toBe(0);
  rmSync(config);
  const invalid = 'LIMINA_SOURCE_KNIP_CONFIG_INVALID';
  expect((await run('retired', 'source', invalid))('knip.processes')).toBe(0);
  writeFileSync(config, project);
  writeFileSync(
    file('knip.json'),
    JSON.stringify({ ignoreWorkspaces: ['packages/pkg-a'] }),
  );
  expect((await run('ignored', 'source'))('knip.processes')).toBe(1);
  writeFileSync(
    file('packages', 'pkg-a', 'src', 'index.ts'),
    "export * from './local.js';",
  );
  rmSync(file('packages', 'pkg-a', 'src', 'reader.ts'));
  await run('removed', 'source', invalid);
});

it('refreshes only the affected Knip cache when source size and mtime match', async () => {
  const workspace = verdictWorkspace();
  const { file } = workspace;
  const run = governanceRun(workspace, true);
  writeFileSync(
    file('limina.config.mjs'),
    'export default {source:{knip:true}};',
  );
  for (const name of ['pkg-a', 'pkg-b'])
    writeFileSync(
      file('packages', name, 'src', 'index.ts'),
      "export * from './reader.js';",
    );
  const index = file('packages', 'pkg-a', 'src', 'index.ts');
  const stamp = new Date('2025-01-01T00:00:00Z');
  utimesSync(index, stamp, stamp);
  expect((await run('initial', 'source'))('knip.processes')).toBe(2);
  writeFileSync(index, "//port * from './reader.js';");
  utimesSync(index, stamp, stamp);
  const edited = await run('edited', 'source', 'LIMINA_SOURCE_UNUSED_MODULE');
  expect(edited('knip.processes')).toBe(1);
  expect(edited('knip.reused')).toBe(1);
});
