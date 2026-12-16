import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { createFixturePathResolver } from '../../src/__tests__/helpers/path';
import type { AnalysisProfile } from '../../src/application/analysis/observability';
import type { AnalysisSnapshotIndex } from '../../src/core/analysis-cache/snapshot-shards';
import {
  profileMetric,
  readAnalysisProfile,
} from '../helpers/analysis-profile';
import { runLimina } from '../helpers/run-limina';

const cli = fileURLToPath(new URL('../../dist/bin/limina.js', import.meta.url));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(extension: string, relativeRoot = '.') {
  const temporary = mkdtempSync(path.join(tmpdir(), 'limina-process-cache-'));
  const temporaryRoot = realpathSync.native(temporary);
  roots.push(temporaryRoot);
  const root = path.join(temporaryRoot, relativeRoot);
  const file = createFixturePathResolver(root);
  const write = (name: string, text: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), text);
  };
  write(
    'package.json',
    '{"name":"fixture","private":true,"type":"module","packageManager":"npm@11.6.1"}',
  );
  write('package-lock.json', '{"lockfileVersion":3,"packages":{"":{}}}');
  write(
    'tsconfig.json',
    '{"compilerOptions":{"composite":true,"declaration":true,"noLib":true,"types":[],"module":"NodeNext","outDir":"dist"},"include":["src/**/*.ts"]}',
  );
  write('src/a.ts', 'export const value=1;');
  const value = JSON.stringify({
    regions: { checkers: { tsc: { include: ['tsconfig.json'] } } },
    pipelines: { probe: ['graph:check'] },
  });
  const entry = `limina.config.${extension}`;
  const helper = `helper.${extension}`;
  const declaration =
    extension === 'cjs'
      ? `module.exports=${value};`
      : `export default ${value};`;
  write(
    helper,
    extension === 'mts'
      ? `const enabled: boolean = true; void enabled; ${declaration}`
      : declaration,
  );
  write(
    entry,
    extension === 'cjs'
      ? `module.exports=require('./${helper}');`
      : `export {default} from './${helper}';`,
  );
  return { root, path: file, write, entry, helper, declaration };
}
function artifact(f: ReturnType<typeof fixture>, suffix: string): string {
  const name = readdirSync(f.path('.limina'), { recursive: true })
    .map(String)
    .find((value) => value.endsWith(suffix));
  expect(name).toBeDefined();
  return f.path('.limina', name!);
}
function nativePrograms(profile: AnalysisProfile): number {
  return profile.work.filter(
    (work) => work.op === 'native-program-create' && work.end === 'computed',
  ).length;
}

function computedGraphs(profile: AnalysisProfile): number {
  return profile.graphs.filter((graph) => graph.source === 'computed').length;
}

function restoredContexts(
  profile: AnalysisProfile,
  origin?: 'prior-disk' | 'invocation-memory',
): number {
  return profile.decisions.filter(
    (decision) =>
      decision.layer === 'native-context' &&
      decision.outcome === 'adopted' &&
      (origin === undefined || decision.origin === origin),
  ).length;
}

function snapshotBlockReads(profile: AnalysisProfile): number {
  return profileMetric(profile, 'snapshot.read-block.calls');
}

function expectColdAnalysis(profile: AnalysisProfile): void {
  expect(nativePrograms(profile)).toBeGreaterThan(0);
  expect(computedGraphs(profile)).toBeGreaterThan(0);
}

function expectRestoredAnalysis(profile: AnalysisProfile): void {
  expect(restoredContexts(profile, 'prior-disk')).toBeGreaterThan(0);
  expect(computedGraphs(profile)).toBeGreaterThan(0);
  expect(nativePrograms(profile)).toBe(0);
}

function expectUncachedAnalysis(profile: AnalysisProfile): void {
  expect(profile.invocation.cachePolicy).toBe('disabled');
  expect(profileMetric(profile, 'snapshot.read-bytes.calls')).toBe(0);
  expect(snapshotBlockReads(profile)).toBe(0);
  expect(profileMetric(profile, 'snapshot.write.calls')).toBe(0);
  expectColdAnalysis(profile);
}

async function runProfile(
  f: ReturnType<typeof fixture>,
  loader: string,
  options: { env?: Record<string, string>; args?: string[] } = {},
) {
  expect(
    existsSync(cli),
    'Build Limina before process-cache integration tests.',
  ).toBe(true);
  const outputDirectory = mkdtempSync(
    path.join(tmpdir(), 'limina-process-profile-'),
  );
  roots.push(outputDirectory);
  const result = await runLimina({
    fixtureName: 'process-cache',
    cwd: f.root,
    entry: { executable: process.execPath, args: [cli] },
    args: [
      'check',
      'probe',
      '--config',
      f.path(f.entry),
      '--config-loader',
      loader,
      '--profile-output',
      outputDirectory,
      ...(options.args ?? []),
    ],
    env: { NODE_OPTIONS: '', LIMINA_PROFILE: '0', ...options.env },
  });
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const profile = await readAnalysisProfile(outputDirectory);
  expect(profile.coverage.detailsOmitted).toBe(0);
  return { profile };
}
async function check(
  f: ReturnType<typeof fixture>,
  loader: string,
  options: { env?: Record<string, string>; args?: string[] } = {},
) {
  const profile = await runProfile(f, loader, options);
  const snapshotPath = artifact(f, 'index.liminainfo');
  const snapshot = JSON.parse(
    readFileSync(snapshotPath, 'utf8'),
  ) as AnalysisSnapshotIndex;
  return { ...profile, snapshot, path: snapshotPath };
}

async function runStandaloneGraph(
  f: ReturnType<typeof fixture>,
  action: 'check' | 'prepare',
) {
  const result = await runLimina({
    fixtureName: 'process-cache',
    cwd: f.root,
    entry: { executable: process.execPath, args: [cli] },
    args: ['graph', action, '--config', f.path(f.entry)],
    env: { NODE_OPTIONS: '' },
  });
  expect(result.code, result.stdout + result.stderr).toBe(0);
}

it.each(['default', 'disabled', 'coverage', 'unavailable'] as const)(
  'respects Node compile cache settings during check (%s)',
  async (mode) => {
    const f = fixture('mjs', 'project');
    const temporary = path.dirname(f.root);
    f.write(
      f.entry,
      `import { writeFileSync } from 'node:fs';
import { getCompileCacheDir } from 'node:module';
writeFileSync('compile-cache.txt', String(getCompileCacheDir() !== undefined));
export { default } from './helper.mjs';`,
    );
    const result = await runLimina({
      fixtureName: 'process-cache',
      cwd: f.root,
      entry: { executable: process.execPath, args: [cli] },
      args: ['check', 'probe'],
      env: {
        TMPDIR: temporary,
        TEMP: temporary,
        TMP: temporary,
        NODE_OPTIONS: '',
        NODE_COMPILE_CACHE:
          mode === 'unavailable' ? f.path('package.json') : undefined,
        NODE_COMPILE_CACHE_READONLY: undefined,
        NODE_DISABLE_COMPILE_CACHE: mode === 'disabled' ? '1' : undefined,
        NODE_V8_COVERAGE:
          mode === 'coverage' ? path.join(temporary, 'coverage') : undefined,
      },
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(f.path('compile-cache.txt'), 'utf8')).toBe(
      String(mode === 'default'),
    );
  },
);

it('rebuilds from analysis facts published by standalone graph prepare', async () => {
  const f = fixture('mjs');
  await runStandaloneGraph(f, 'prepare');
  const snapshotPath = artifact(f, 'index.liminainfo');
  const snapshot = readFileSync(snapshotPath);
  const mtime = statSync(snapshotPath).mtimeMs;
  await runStandaloneGraph(f, 'prepare');
  expect(readFileSync(snapshotPath)).toEqual(snapshot);
  expect(statSync(snapshotPath).mtimeMs).toBe(mtime);
  const restored = await runProfile(f, 'native');
  expect(snapshotBlockReads(restored.profile)).toBeGreaterThan(0);
  expect(restoredContexts(restored.profile)).toBeGreaterThan(0);
  expect(computedGraphs(restored.profile)).toBe(1);
});

it.each(['read-only', 'disabled'] as const)(
  'does not seed a persistent snapshot from a %s standalone graph command',
  async (policy) => {
    const f = fixture('mjs');
    if (policy === 'disabled')
      f.write(
        f.entry,
        "import config from './helper.mjs'; export default {...config,cache:false};",
      );
    await runStandaloneGraph(f, policy === 'disabled' ? 'prepare' : 'check');
    const artifacts = existsSync(f.path('.limina'))
      ? readdirSync(f.path('.limina'), { recursive: true }).map(String)
      : [];
    expect(artifacts.some((name) => name.endsWith('index.liminainfo'))).toBe(
      false,
    );
  },
);

it('reuses valid analysis facts after deleting the only lockfile', async () => {
  const f = fixture('mjs');
  const seed = await check(f, 'native');
  const bytes = readFileSync(seed.path);
  const restored = await runProfile(f, 'native');
  expectRestoredAnalysis(restored.profile);
  expect(snapshotBlockReads(restored.profile)).toBeGreaterThan(0);

  rmSync(f.path('package-lock.json'));
  const lockless = await runProfile(f, 'native');
  expect(snapshotBlockReads(lockless.profile)).toBeGreaterThan(0);
  expectRestoredAnalysis(lockless.profile);
  expect(computedGraphs(lockless.profile)).toBeGreaterThan(0);
  expect(readFileSync(seed.path).equals(bytes)).toBe(true);
});

it.each(['normal', 'forced'] as const)(
  'publishes and reuses the first analysis snapshot without a lockfile in a %s check',
  async (mode) => {
    const f = fixture('mjs');
    rmSync(f.path('package-lock.json'));
    const arguments_ = mode === 'forced' ? ['--force'] : [];
    const first = await runProfile(f, 'native', { args: arguments_ });
    expect(computedGraphs(first.profile)).toBeGreaterThan(0);
    expectRestoredAnalysis((await check(f, 'native')).profile);
  },
);

it('retains single-package facts when an ancestor workspace changes membership', async () => {
  const f = fixture('mjs', 'packages/child');
  rmSync(f.path('package-lock.json'));
  f.write('package.json', '{"name":"child","private":true,"type":"module"}');
  f.write(
    '../../package.json',
    '{"name":"workspace","private":true,"packageManager":"pnpm@12.10.1"}',
  );
  f.write('../../pnpm-workspace.yaml', 'packages: [packages/*]\n');
  f.write(
    '../../pnpm-lock.yaml',
    'lockfileVersion: "9.0"\nimporters:\n  .: {}\n  packages/child: {}\n',
  );
  f.write(
    '../../node_modules/.modules.yaml',
    'packageManager: pnpm@12.10.1\nvirtualStoreDir: .pnpm\n',
  );
  const seed = await check(f, 'native');
  const bytes = readFileSync(seed.path);
  const restored = await runProfile(f, 'native');
  expectRestoredAnalysis(restored.profile);
  expect(snapshotBlockReads(restored.profile)).toBeGreaterThan(0);

  f.write(
    '../../pnpm-workspace.yaml',
    "packages: ['packages/*', '!packages/child']\n",
  );
  const excluded = await runProfile(f, 'native');
  expect(snapshotBlockReads(excluded.profile)).toBeGreaterThan(0);
  expectRestoredAnalysis(excluded.profile);
  expect(computedGraphs(excluded.profile)).toBeGreaterThan(0);
  expect(readFileSync(seed.path).equals(bytes)).toBe(true);
});

it.each([
  ['native', 'mjs'],
  ['native', 'cjs'],
  ['native', 'mts'],
  ['tsx', 'mts'],
])(
  'restores %s/%s in a new CLI process and preserves clean snapshot bytes',
  async (loader, extension) => {
    const f = fixture(extension);
    const cold = await check(f, loader);
    expect(cold.snapshot.configModules.complete).toBe(true);
    expectColdAnalysis(cold.profile);
    expect(snapshotBlockReads(cold.profile)).toBe(0);
    const bytes = readFileSync(cold.path);
    const timestamp = statSync(cold.path).mtimeMs;
    const warm = await check(f, loader);
    expectRestoredAnalysis(warm.profile);
    expect(snapshotBlockReads(warm.profile)).toBe(
      cold.snapshot.storage.blocks.length,
    );
    const mtime = statSync(f.path(f.helper)).mtimeMs / 1000;
    utimesSync(f.path(f.helper), mtime + 100, mtime + 100);
    const touch = await check(f, loader);
    expect(touch.profile.decisions).toContainEqual(
      expect.objectContaining({
        layer: 'config-modules',
        stage: 'admission',
        outcome: 'admitted',
      }),
    );
    expect(nativePrograms(touch.profile)).toBe(0);
    expect(readFileSync(cold.path)).toEqual(bytes);
    expect(statSync(cold.path).mtimeMs).toBe(timestamp);
    f.write(
      f.helper,
      `${f.declaration} // changed module, identical configuration`,
    );
    const changed = await check(f, loader);
    expectColdAnalysis(changed.profile);
    expect(restoredContexts(changed.profile)).toBe(0);
    expect(snapshotBlockReads(changed.profile)).toBe(0);
  },
);
it('keeps tsx CommonJS cold when its extension hook bypasses source observation', async () => {
  const f = fixture('cjs');
  await check(f, 'tsx');
  const next = await check(f, 'tsx');
  expect(next.snapshot.configModules.complete).toBe(false);
  expect(restoredContexts(next.profile)).toBe(0);
  expectColdAnalysis(next.profile);
  expect(next.snapshot.configModules.otherUnknownReasons).toContain(
    `module-format-unobserved:${f.path(f.entry)}`,
  );
});
it.each([false, true])(
  'qualifies root package edits by their role as a declared config input (%s)',
  async (declared) => {
    const f = fixture('mjs');
    const manifest = {
      name: 'fixture',
      private: true,
      type: 'module',
      packageManager: 'npm@11.6.1',
      workspaces: ['packages/*'],
    };
    f.write('package.json', JSON.stringify(manifest));
    f.write('packages/child/package.json', '{"name":"child","type":"module"}');
    f.write('packages/child/src/a.ts', 'export const child = 1;');
    f.write(
      'packages/child/tsconfig.json',
      readFileSync(f.path('tsconfig.json'), 'utf8'),
    );
    f.write(
      f.entry,
      `export default ${JSON.stringify({
        regions: {
          checkers: {
            tsc: {
              include: ['tsconfig.json', 'packages/child/tsconfig.json'],
            },
          },
        },
        pipelines: { probe: ['graph:check'] },
        ...(declared && { cache: { dependencies: ['package.json'] } }),
      })}`,
    );
    await check(f, 'native');
    expectRestoredAnalysis((await check(f, 'native')).profile);
    f.write(
      'package.json',
      JSON.stringify({ ...manifest, description: 'changed root manifest' }),
    );
    const changed = await check(f, 'native');
    expect(restoredContexts(changed.profile) > 0).toBe(!declared);
    expect(
      changed.snapshot.configModules.files.some(
        (file) => file.path === f.path('package.json'),
      ),
    ).toBe(declared);
  },
);

it.each(['native', 'tsx'])(
  'preserves one evaluation when a %s configuration factory imports its own URL',
  async (loader) => {
    const f = fixture('mjs');
    f.write(
      f.entry,
      `import config from './helper.mjs';
globalThis.configLoads=(globalThis.configLoads??0)+1;
if(globalThis.configLoads>1)throw new Error('configuration executed twice');
export default async()=>{await import(import.meta.url);return config;};`,
    );
    const result = await check(f, loader);
    expect(result.snapshot.configModules.complete).toBe(true);
    expect(restoredContexts(result.profile)).toBe(0);
    expectRestoredAnalysis((await check(f, loader)).profile);
  },
);
it.each([
  ['--require', 'preload.cjs'],
  ['--import', 'preload.cjs'],
  ['--import', 'tsx'],
])(
  'rejects untrusted %s %s before evaluating configuration or replacing a snapshot',
  async (flag, request) => {
    const f = fixture('mjs');
    const seed = await check(f, 'native');
    const bytes = readFileSync(seed.path);
    f.write('preload.cjs', 'globalThis.preloaded=true;');
    f.write(
      'node_modules/tsx/package.json',
      '{"name":"tsx","version":"0.0.0-fixture","main":"./index.cjs"}',
    );
    f.write('node_modules/tsx/index.cjs', 'globalThis.preloaded=true;');
    f.write(f.entry, "throw new Error('configuration must not execute');");
    const preload = request === 'tsx' ? request : f.path(request);
    const startupRequest =
      flag === '--import' && request !== 'tsx'
        ? pathToFileURL(preload).href
        : preload;
    const result = await runLimina({
      fixtureName: 'preloaded-cache',
      cwd: f.root,
      entry: {
        executable: process.execPath,
        args: [flag, startupRequest, cli],
      },
      args: ['check', 'probe', '--config', f.path(f.entry)],
      env: { NODE_OPTIONS: '' },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('custom Node startup preloads or loaders');
    expect(result.stderr).not.toContain('configuration must not execute');
    expect(readFileSync(seed.path)).toEqual(bytes);
  },
);

it('honors an ESM loader redirect for the compiler in the built CLI', async () => {
  const f = fixture('mjs');
  f.write(
    'compiler-hook.mjs',
    `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'typescript' && context.conditions.includes('import'))
      return { shortCircuit: true, url: 'fixture:compiler' };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'fixture:compiler') throw new Error('fixture compiler blocked');
    return nextLoad(url, context);
  },
});`,
  );
  const result = await runLimina({
    fixtureName: 'compiler-hook',
    cwd: f.root,
    entry: { executable: process.execPath, args: [cli] },
    args: ['check', 'probe'],
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(f.path('compiler-hook.mjs')).href}`,
    },
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('fixture compiler blocked');
});

function expectCache(
  result: Awaited<ReturnType<typeof check>>,
  isWarm: boolean,
): void {
  if (isWarm) {
    expectRestoredAnalysis(result.profile);
    expect(
      profileMetric(result.profile, 'cache.native-syntax.adoption.not-adopted'),
    ).toBe(0);
    expect(
      profileMetric(
        result.profile,
        'cache.native-resolution.adoption.not-adopted',
      ),
    ).toBe(0);
  } else {
    expectColdAnalysis(result.profile);
    expect(snapshotBlockReads(result.profile)).toBe(0);
  }
}

it.each(['native', 'tsx'])(
  'invalidates %s analysis when a factory changes governance without changing regions',
  async (loader) => {
    const f = fixture('mjs');
    f.write(
      f.entry,
      `import config from './helper.mjs';
export default async ({ mode }) => ({ ...config, ...({
  graph: { graph: { rules: {} } },
  source: { source: { knip: false } },
  proof: { proof: { allowlist: [] } },
}[mode] ?? {}) });`,
    );
    const versions = new Set<string>();
    for (const mode of ['minimal', 'graph', 'source', 'proof', 'minimal']) {
      const options = { args: ['--mode', mode] };
      const cold = await check(f, loader, options);
      expectCache(cold, false);
      expect(cold.snapshot.header.configVersion).not.toBeNull();
      versions.add(cold.snapshot.header.configVersion!);
      expectCache(await check(f, loader, options), true);
    }
    expect(versions.size).toBe(4);
  },
);

it.each(['native', 'tsx'])(
  'uses the actual %s variable-import closure across processes',
  async (loader) => {
    const f = fixture('mjs');
    f.write('other.mjs', 'export default {};');
    f.write(
      f.entry,
      `import config from './helper.mjs'; const target=process.env.FEATURE_MODULE; if(target) await import(target); export default config;`,
    );
    for (const [target, warm] of [
      ['', false],
      ['', true],
      ['./other.mjs', false],
      ['./other.mjs', true],
      ['', false],
      ['', true],
    ] as const) {
      const result = await check(f, loader, {
        env: { FEATURE_MODULE: target },
      });
      expect(result.snapshot.configModules.complete).toBe(true);
      expectCache(result, warm);
      expect(
        result.snapshot.configModules.files.some(
          (file) => file.path === f.path('other.mjs'),
        ),
      ).toBe(target !== '');
    }
  },
);

it.each(['require', 'createRequire', 'anchored createRequire'])(
  'retains the original %s request when a higher-priority CJS candidate appears',
  async (style) => {
    const f = fixture(style === 'require' ? 'cjs' : 'mjs');
    const manifest = JSON.parse(readFileSync(f.path('package.json'), 'utf8'));
    f.write('package.json', JSON.stringify({ ...manifest, type: 'commonjs' }));
    f.write('choice/package.json', '{"type":"commonjs"}');
    f.write(
      'choice/index.js',
      `module.exports=${f.declaration.replace(/^export default |^module.exports=/u, '')}`,
    );
    const source =
      style === 'require'
        ? "module.exports=require('./choice');"
        : `import {createRequire} from 'node:module'; const require=createRequire(${style === 'createRequire' ? 'import.meta.url' : "new URL('./anchor.cjs',import.meta.url)"}); export default require('./choice');`;
    f.write(f.entry, source);
    const first = await check(f, 'native');
    expectCache(first, false);
    const indexURL = pathToFileURL(f.path('choice/index.js')).href;
    expect(first.snapshot.configModules.resolutions).toContainEqual(
      expect.objectContaining({
        specifier: './choice',
        resolvedURL: indexURL,
      }),
    );
    expectCache(await check(f, 'native'), true);
    f.write(
      'choice.js',
      `module.exports=${f.declaration.replace(/^export default |^module.exports=/u, '')}`,
    );
    const changed = await check(f, 'native');
    expectCache(changed, false);
    const fileURL = pathToFileURL(f.path('choice.js')).href;
    expect(changed.snapshot.configModules.resolutions).toContainEqual(
      expect.objectContaining({
        specifier: './choice',
        resolvedURL: fileURL,
      }),
    );
    expectCache(await check(f, 'native'), true);
  },
);

it.each(['imports', 'exports', 'symlink'])(
  'invalidates an actual %s resolution change with equal exports',
  async (kind) => {
    const f = fixture('mjs');
    f.write('a.mjs', 'export {};');
    f.write('b.mjs', 'export {};');
    const manifest = JSON.parse(readFileSync(f.path('package.json'), 'utf8'));
    const select = (target: string) => {
      if (kind === 'imports')
        f.write(
          'package.json',
          JSON.stringify({
            ...manifest,
            imports: { '#choice': `./${target}.mjs` },
          }),
        );
      else if (kind === 'exports')
        f.write(
          'node_modules/choice/package.json',
          JSON.stringify({
            name: 'choice',
            type: 'module',
            exports: `./${target}.mjs`,
          }),
        );
      else {
        if (existsSync(f.path('alias.mjs'))) rmSync(f.path('alias.mjs'));
        symlinkSync(f.path(`${target}.mjs`), f.path('alias.mjs'));
      }
    };
    f.write('node_modules/choice/a.mjs', 'export {};');
    f.write('node_modules/choice/b.mjs', 'export {};');
    select('a');
    const request =
      kind === 'imports'
        ? '#choice'
        : kind === 'exports'
          ? 'choice'
          : './alias.mjs';
    f.write(
      f.entry,
      `import '${request}'; export { default } from './helper.mjs';`,
    );
    const cold = await check(f, 'native');
    expectCache(cold, false);
    expectCache(await check(f, 'native'), true);
    select('b');
    const changed = await check(f, 'native');
    expectCache(changed, false);
    expect(changed.snapshot.header.configVersion).toBe(
      cold.snapshot.header.configVersion,
    );
    expectCache(await check(f, 'native'), true);
  },
);

it.each(['native', 'tsx'])(
  'versions explicit %s file content independently of evaluated values',
  async (loader) => {
    const f = fixture('mjs');
    f.write('rules.json', '{"ignored":1}');
    f.write(
      f.entry,
      "import config from './helper.mjs'; import {readFileSync} from 'node:fs'; JSON.parse(readFileSync(new URL('./rules.json',import.meta.url),'utf8')); export default {...config,cache:{dependencies:['./rules.json']}};",
    );
    const cold = await check(f, loader);
    expectCache(cold, false);
    expectCache(await check(f, loader), true);
    const bytes = readFileSync(cold.path);
    const modified = statSync(cold.path).mtimeMs;
    const time = statSync(f.path('rules.json')).mtimeMs / 1000;
    utimesSync(f.path('rules.json'), time + 100, time + 100);
    const touch = await check(f, loader);
    expectCache(touch, true);
    expect(touch.profile.decisions).toContainEqual(
      expect.objectContaining({
        layer: 'config-modules',
        stage: 'admission',
        outcome: 'admitted',
      }),
    );
    expect(readFileSync(cold.path)).toEqual(bytes);
    expect(statSync(cold.path).mtimeMs).toBe(modified);
    f.write('rules.json', '{"ignored":2}');
    const changed = await check(f, loader);
    expectCache(changed, false);
    expect(changed.snapshot.header.configVersion).toBe(
      cold.snapshot.header.configVersion,
    );
    const hasContentRejection = changed.profile.decisions.some(
      (decision) =>
        decision.layer === 'config-modules' &&
        decision.stage === 'admission' &&
        decision.outcome === 'rejected' &&
        decision.causes.some((cause) => cause.code === 'content'),
    );
    expect(hasContentRejection).toBe(true);
    expectCache(await check(f, loader), true);
  },
);

it('observes missing declared files, deduplicates aliases, retains module roles and tracks declaration changes', async () => {
  const f = fixture('mjs');
  f.write('a.json', '{}');
  f.write('b.json', '{}');
  symlinkSync(f.path('a.json'), f.path('alias.json'));
  f.write(
    'config/limina.config.mjs',
    `import config from '../helper.mjs'; export default {...config,cache:{dependencies:['../alias.json','.././alias.json','../a.json','../helper.mjs','../optional.json',...(process.env.EXTRA_DEPENDENCY?['../extra.json']:[])]}};`,
  );
  f.entry = 'config/limina.config.mjs';
  const seed = await check(f, 'native');
  expectCache(seed, false);
  expectCache(await check(f, 'native'), true);
  expect(seed.snapshot.configModules.dependencies).toHaveLength(4);
  expect(
    seed.snapshot.configModules.files.filter(
      (file) => file.path === f.path('a.json'),
    ),
  ).toHaveLength(1);
  expect(
    seed.snapshot.configModules.files.find(
      (file) => file.path === f.path('helper.mjs'),
    )?.role,
  ).toBe('module');
  f.write('optional.json', '{}');
  expectCache(await check(f, 'native'), false);
  expectCache(await check(f, 'native'), true);
  rmSync(f.path('optional.json'));
  expectCache(await check(f, 'native'), false);
  expectCache(await check(f, 'native'), true);
  rmSync(f.path('alias.json'));
  symlinkSync(f.path('b.json'), f.path('alias.json'));
  expectCache(await check(f, 'native'), false);
  expectCache(await check(f, 'native'), true);
  rmSync(f.path('b.json'));
  expectCache(await check(f, 'native'), false);
  expectCache(await check(f, 'native'), true);
  f.write('b.json', '{}');
  expectCache(await check(f, 'native'), false);
  expectCache(await check(f, 'native'), true);
  expectCache(
    await check(f, 'native', { env: { EXTRA_DEPENDENCY: '1' } }),
    false,
  );
  expectCache(
    await check(f, 'native', { env: { EXTRA_DEPENDENCY: '1' } }),
    true,
  );
});

it.each([undefined, true, { dependencies: [] }])(
  'keeps enabled cache %j cold, warm and refreshable through real --force',
  async (cache) => {
    const f = fixture('mjs');
    f.write(
      f.entry,
      `import config from './helper.mjs'; export default {...config, ...${JSON.stringify({ cache })}};`,
    );
    const seed = await check(f, 'native');
    expectCache(seed, false);
    expectCache(await check(f, 'native'), true);
    const before = readFileSync(seed.path);
    const forced = await check(f, 'native', { args: ['--force'] });
    expectCache(forced, false);
    expect(
      profileMetric(forced.profile, 'snapshot.read-bytes.calls'),
    ).toBeGreaterThan(0);
    expect(forced.profile.decisions).toContainEqual(
      expect.objectContaining({
        layer: 'analysis-snapshot',
        stage: 'admission',
        outcome: 'bypassed',
      }),
    );
    expect(
      profileMetric(forced.profile, 'snapshot.write.calls'),
    ).toBeGreaterThan(0);
    expect(readFileSync(seed.path)).not.toEqual(before);
    expectCache(await check(f, 'native'), true);
  },
);

it.each([
  ['native', 'mjs', true],
  ['tsx', 'mjs', true],
  ['native', 'mjs', false],
  ['tsx', 'mts', false],
] as const)(
  'keeps cache: false cold with %s/%s (enumerable: %s), leaves snapshots intact and preserves issue queries',
  async (loader, extension, enumerable) => {
    const f = fixture(extension);
    f.write(
      f.entry,
      `import config from './${f.helper}'; export default async () => Object.defineProperty({...config}, 'cache', {
        value:process.env.DISABLE_CACHE==='1'?false:true,enumerable:${enumerable}
      });`,
    );
    const disabledOptions = { env: { DISABLE_CACHE: '1' } };
    const initial = await runProfile(f, loader, disabledOptions);
    expectUncachedAnalysis(initial.profile);
    expect(
      readdirSync(f.path('.limina'), { recursive: true }).some((entry) =>
        String(entry).endsWith('index.liminainfo'),
      ),
    ).toBe(false);
    const seed = await check(f, loader);
    expectCache(await check(f, loader), true);
    const bytes = readFileSync(seed.path);
    const modified = statSync(seed.path).mtimeMs;
    for (const arguments_ of [[], ['--force']]) {
      const disabled = await runProfile(f, loader, {
        ...disabledOptions,
        args: arguments_,
      });
      expectUncachedAnalysis(disabled.profile);
      expect(readFileSync(seed.path)).toEqual(bytes);
      expect(statSync(seed.path).mtimeMs).toBe(modified);
    }
    const issues = await runLimina({
      fixtureName: 'disabled-cache-issues',
      cwd: f.root,
      entry: { executable: process.execPath, args: [cli] },
      args: [
        'check',
        '--issues',
        '--format',
        'json',
        '--config',
        f.path(f.entry),
      ],
      env: { NODE_OPTIONS: '' },
    });
    expect(issues.code, issues.stdout + issues.stderr).toBe(0);
    expect(() => JSON.parse(issues.stdout)).not.toThrow();
    expect(readFileSync(seed.path)).toEqual(bytes);
    expectCache(await check(f, loader), true);
  },
);

it.each([
  [{ cache: {} }, 'cache.dependencies'],
  [{ cache: { dependencies: [], force: true } }, 'cache.force'],
  [{ cache: { dependencies: [], enabled: false } }, 'cache.enabled'],
  [{ cache: { dependencies: ['*.json'] } }, 'cache.dependencies'],
  [{ cache: { dependencies: ['./'] } }, 'cache.dependencies'],
  [{ configDependencies: [] }, 'configDependencies has been removed'],
])(
  'rejects invalid public cache %j through the CLI',
  async (invalid, message) => {
    const f = fixture('mjs');
    f.write(f.entry, `export default ${JSON.stringify(invalid)};`);
    const result = await runLimina({
      fixtureName: 'invalid-cache-config',
      cwd: f.root,
      entry: { executable: process.execPath, args: [cli] },
      args: ['check', 'probe', '--config', f.path(f.entry)],
      env: { NODE_OPTIONS: '' },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message as string);
    expect(existsSync(f.path('.limina'))).toBe(false);
  },
);

it('forces one config namespace without changing another config or worktree snapshot', async () => {
  const f = fixture('mjs');
  const other = fixture('mjs');
  const otherSeed = await check(other, 'native');
  expectCache(await check(other, 'native'), true);
  const otherBytes = readFileSync(otherSeed.path);
  const otherTime = statSync(otherSeed.path).mtimeMs;
  const first = await check(f, 'native');
  expectCache(await check(f, 'native'), true);
  f.entry = 'second.config.mjs';
  f.write(
    f.entry,
    "import config from './helper.mjs'; export default {...config,cache:true};",
  );
  expectColdAnalysis((await runProfile(f, 'native')).profile);
  expectRestoredAnalysis((await runProfile(f, 'native')).profile);
  const secondPath = readdirSync(f.path('.limina'), { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith('index.liminainfo'))
    .map((entry) => f.path('.limina', entry))
    .find((file) => file !== first.path)!;
  expect(secondPath).toBeDefined();
  const secondBytes = readFileSync(secondPath);
  const secondTime = statSync(secondPath).mtimeMs;
  f.entry = 'limina.config.mjs';
  expectCache(await check(f, 'native', { args: ['--force'] }), false);
  expect(readFileSync(secondPath)).toEqual(secondBytes);
  expect(statSync(secondPath).mtimeMs).toBe(secondTime);
  expect(readFileSync(otherSeed.path)).toEqual(otherBytes);
  expect(statSync(otherSeed.path).mtimeMs).toBe(otherTime);
  f.entry = 'second.config.mjs';
  expectRestoredAnalysis((await runProfile(f, 'native')).profile);
});

it('keeps a newer snapshot when a stale forced CLI writer resumes after its command', async () => {
  const f = fixture('mjs');
  f.write(
    'wait.mjs',
    `import {existsSync,utimesSync,writeFileSync} from 'node:fs';
if(process.env.TOUCH_CACHE_CONFIG==='1') {
  const now = new Date();
  utimesSync('tsconfig.json',now,now);
}
if(process.env.PAUSE_CACHE_WRITER==='1'){
  writeFileSync('writer-ready','yes');
  await new Promise(resolve=>{const timer=setInterval(()=>{
    if(existsSync('writer-release')){clearInterval(timer);resolve();}
  },10);});
}`,
  );
  f.write(
    f.entry,
    `import config from './helper.mjs'; export default {...config,
cache:true,
pipelines:{probe:[
    'graph:check',${JSON.stringify({ type: 'command', command: process.execPath, args: [f.path('wait.mjs')] })},'graph:check'
  ]}};`,
  );
  const touched = await check(f, 'native', {
    args: ['--force'],
    env: { TOUCH_CACHE_CONFIG: '1' },
  });
  expect(snapshotBlockReads(touched.profile)).toBe(0);
  expectColdAnalysis(touched.profile);
  expect(computedGraphs(touched.profile)).toBe(2);
  const seed = await check(f, 'native');
  const old = readFileSync(seed.path);
  let hasFinished = false;
  const stale = (async () => {
    try {
      return await runProfile(f, 'native', {
        args: ['--force'],
        env: { PAUSE_CACHE_WRITER: '1' },
      });
    } catch (error) {
      return { error };
    } finally {
      hasFinished = true;
    }
  })();
  try {
    while (!existsSync(f.path('writer-ready'))) {
      if (hasFinished)
        throw new Error(
          'Forced writer exited before reaching its command barrier.',
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const current = await check(f, 'native', { args: ['--force'] });
    // The second graph derives its result using this invocation's first collection.
    expectColdAnalysis(current.profile);
    expect(computedGraphs(current.profile)).toBe(2);
    expect(
      restoredContexts(current.profile, 'invocation-memory'),
    ).toBeGreaterThan(0);
    expect(snapshotBlockReads(current.profile)).toBe(0);
    const published = readFileSync(seed.path);
    const modified = statSync(seed.path).mtimeMs;
    expect(published).not.toEqual(old);
    f.write('writer-release', 'yes');
    expect(await stale).not.toHaveProperty('error');
    expect(readFileSync(seed.path)).toEqual(published);
    expect(statSync(seed.path).mtimeMs).toBe(modified);
    const restored = await check(f, 'native');
    expectRestoredAnalysis(restored.profile);
  } finally {
    f.write('writer-release', 'yes');
    await stale;
  }
});

it('retains checker build information when analysis caching is disabled or forced', async () => {
  const f = fixture('mjs');
  f.write(
    'src/globals.d.ts',
    `
interface Array<T> { length: number; [index: number]: T }
interface Boolean {}
interface CallableFunction extends Function {}
interface Function {}
interface IArguments {}
interface NewableFunction extends Function {}
interface Number {}
interface Object {}
interface RegExp {}
interface String {}
`,
  );
  f.write(
    f.entry,
    `import config from './helper.mjs'; export default {...config,
cache:process.env.DISABLE_CACHE==='1'?false:true,
pipelines:{probe:['graph:check','checker:build']}};`,
  );
  const seed = await check(f, 'native');
  const warm = await check(f, 'native');
  // Producer admission can observe its own Program after graph preparation.
  expect(computedGraphs(warm.profile)).toBeGreaterThan(0);
  expect(restoredContexts(warm.profile)).toBeGreaterThan(0);
  const buildInfo = readdirSync(f.root, { recursive: true })
    .map(String)
    .filter((entry) => entry.endsWith('.tsbuildinfo'))
    .map((entry) => ({
      file: f.path(entry),
      bytes: readFileSync(f.path(entry)),
      modified: statSync(f.path(entry)).mtimeMs,
    }));
  expect(buildInfo.length).toBeGreaterThan(0);
  const snapshot = readFileSync(seed.path);
  const modified = statSync(seed.path).mtimeMs;
  for (const isDisabled of [false, true]) {
    const profile = await runProfile(f, 'native', {
      args: ['--force'],
      env: { DISABLE_CACHE: isDisabled ? '1' : '0' },
    });
    for (const record of buildInfo) {
      expect(readFileSync(record.file)).toEqual(record.bytes);
      expect(statSync(record.file).mtimeMs).toBe(record.modified);
    }
    if (isDisabled) {
      expectUncachedAnalysis(profile.profile);
    } else {
      // Producer preparation may reuse this invocation's freshly built graph.
      // Force starts without loading any prior facts.
      expect(nativePrograms(profile.profile)).toBeGreaterThan(0);
      expect(computedGraphs(profile.profile)).toBeGreaterThan(0);
      expect(snapshotBlockReads(profile.profile)).toBe(0);
    }
  }
  expect(readFileSync(seed.path)).not.toEqual(snapshot);
  expect(statSync(seed.path).mtimeMs).not.toBe(modified);
});
