import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AnalysisMetricMeasurement } from '../application/analysis/analysis-run';
import type { AnalysisProfile } from '../application/analysis/observability';
import {
  captureInvocationData,
  invocationDataVersion,
} from '../config/invocation-data';
import { loadConfig } from '../config/loader';
import { getActiveCheckers } from '../config/runtime';
import { createAnalysisProviders } from '../core';
import { directoryFingerprint } from '../core/analysis-cache/directory-fingerprint';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { LiminaPreflightManager } from '../preflight';
import {
  analyze,
  analyzeWithCache,
  cacheCount,
  cleanupFullCacheRoots,
  cleanupFullCacheRunner,
  declarationGovernanceCompilerOptions,
  defaultFixtureFiles,
  expectRestoredFacts,
  expectZeroSemanticProgramsEvent,
  fixture,
  fixtureCache,
  getFullCacheRunnerEntryPath,
  type GraphRunResult,
  prepareFullCacheRunner,
  readFixtureSnapshot,
} from './helpers/full-analysis-cache';
import { nativeFactMeaning } from './helpers/native-meaning';

const moduleRequire = createRequire(import.meta.url);

beforeAll(async () => {
  await prepareFullCacheRunner('full-cache-core');
});

afterAll(() => {
  cleanupFullCacheRunner();
});

afterEach(() => {
  cleanupFullCacheRoots();
});

describe('complete native restoration and R02 scope evidence', () => {
  it.each(['unchanged', 'new source root'] as const)(
    'restores the needed context after a producer handoff (%s)',
    async (change) => {
      const workspace = fixture();
      workspace.write(
        'tsconfig.consumer.json',
        '{"files":["src/value.d.ts"],"compilerOptions":{"noLib":true,"types":[]}}',
      );
      const consumerOnly = workspace.project('tsconfig.consumer.json');
      const seed = analyze(workspace.project()).cache;
      analyzeWithCache(consumerOnly, seed);
      const storeOptions = {
        identity: 'fixture',
        configVersion: 'fixture-config',
      };
      const writer = workspace.store(storeOptions);
      await writer.publish(seed);
      const prior = readFixtureSnapshot(writer.path);
      expect(prior).toBeDefined();
      if (change === 'new source root')
        workspace.write('src/added.ts', "export type { V } from './value.js';");
      const project = workspace.project();
      const producer = fixtureCache(prior);
      expect(analyzeWithCache(project, producer).restored).toBe(
        change === 'unchanged',
      );
      const candidate = workspace
        .store(storeOptions)
        .refresh(producer, 'producer-handoff');
      const consumer = fixtureCache(candidate);
      if (change === 'unchanged') {
        expect(
          consumer
            .restoreContext(consumerOnly)
            ?.hasSourceFile(workspace.file('src/value.d.ts')),
        ).toBe(true);
      } else {
        const source = workspace.file('src/added.ts');
        const restored = consumer.restoreContext(project);
        expect(restored?.hasSourceFile(source)).toBe(true);
        const [request] = restored!.getImportRecords(source);
        expect(
          restored!.resolveImportRecord(request!).target?.resolvedFileName,
        ).toBe(workspace.file('src/value.d.ts'));
      }
    },
  );

  it('selects current config-only ownership without creating a selection Program', async () => {
    const workspace = fixture();
    workspace.write('limina.config.mjs', 'export default {};');
    const config = await loadConfig({
      configPath: workspace.file('limina.config.mjs'),
    });
    const store = workspace.store({
      configPath: config.configPath,
      identity: 'fixture',
      configVersion: 'fixture-config',
    });
    const coldCache = fixtureCache(store.read());
    const cold = createAnalysisProviders(config, undefined, undefined, {
      analysisCache: coldCache,
    });
    try {
      await cold.buildGraph.getGraph();
      await store.publish(coldCache);
    } finally {
      cold.dispose();
    }
    const snapshot = readFixtureSnapshot(store.path);
    expect(snapshot).toBeDefined();
    const cache = fixtureCache(snapshot);
    const events: AnalysisMetricMeasurement[] = [];
    const warm = createAnalysisProviders(
      config,
      undefined,
      {
        record: (event) => {
          events.push(event);
        },
      },
      { analysisCache: cache },
    );
    try {
      expect(await warm.buildGraph.hasSvelteCheckProjects()).toBe(false);
      expect(cache.metrics.ownershipResolutions).toBe(1);
      expect(cache.metrics.restoredContexts).toBeGreaterThan(0);
      expect(cache.metrics.semanticPrograms).toBe(0);
      const boundedCreates = events
        .filter((event) => event.name === 'bounded-program-create')
        .reduce((count, event) => count + (event.count ?? 0), 0);
      expect(boundedCreates).toBe(0);
    } finally {
      warm.dispose();
    }
  });

  it('preserves native customConditions through restoration and invalidates changed conditions', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        type: 'module',
        exports: {
          '.': {
            browser: './src/browser.d.ts',
            default: './src/default.d.ts',
          },
        },
      }),
      'src/a.ts': "import { value } from 'fixture'; export { value };",
      'src/browser.d.ts': 'export declare const value: "browser";',
      'src/default.d.ts': 'export declare const value: "default";',
    });
    const setConditions = (conditions: string[]) =>
      workspace.updateJson<{ compilerOptions: Record<string, unknown> }>(
        'tsconfig.json',
        (current) => {
          current.compilerOptions.customConditions = conditions;
        },
      );
    setConditions(['browser']);
    const first = analyze(workspace.project());
    expect(first.facts[0]?.resolution.target?.resolvedFileName).toBe(
      workspace.file('src/browser.d.ts'),
    );
    const warm = analyze(workspace.project(), first.cache);
    expect(warm.restored).toBe(true);
    expect(warm.cache.metrics.semanticPrograms).toBe(0);
    expect(warm.facts).toEqual(first.facts);

    setConditions(['server']);
    const changed = analyze(workspace.project(), warm.cache);
    expect(changed.restored).toBe(false);
    expect(changed.cache.metrics.semanticPrograms).toBeGreaterThan(0);
    expect(changed.facts[0]?.resolution.target?.resolvedFileName).toBe(
      workspace.file('src/default.d.ts'),
    );
    const restored = analyze(workspace.project(), changed.cache);
    expect(restored.restored).toBe(true);
    expect(restored.cache.metrics.semanticPrograms).toBe(0);
    expect(restored.facts).toEqual(changed.facts);
  });

  it.each([ts.ModuleKind.NodeNext, ts.ModuleKind.Node16])(
    'restores normal mode %s before Program and invalidates a nearer scope even with an identical target',
    (module) => {
      const workspace = fixture();
      const baseProject = workspace.project();
      const project = {
        ...baseProject,
        options: {
          ...baseProject.options,
          module,
          moduleResolution:
            module === ts.ModuleKind.Node16
              ? ts.ModuleResolutionKind.Node16
              : ts.ModuleResolutionKind.NodeNext,
        },
      };
      const first = analyze(project);
      const clean = analyze(project, first.cache);
      expect(clean.restored).toBe(true);
      expect(clean.cache.metrics.semanticPrograms).toBe(0);
      expect(clean.facts).toEqual(first.facts);
      workspace.write('src/package.json', '{"type":"module"}');
      const dirty = analyze(project, clean.cache);
      expect(dirty.restored).toBe(false);
      expect(dirty.facts[0]?.resolution.target).toEqual(
        first.facts[0]?.resolution.target,
      );
      expect(dirty.facts[0]?.resolution.resolutionMode).not.toBe(
        first.facts[0]?.resolution.resolutionMode,
      );
      expect(dirty.facts.map(nativeFactMeaning)).toEqual(
        analyze(project).facts.map(nativeFactMeaning),
      );
      rmSync(workspace.file('src/package.json'));
      const afterRemove = analyze(project, dirty.cache);
      expect(afterRemove.facts.map(nativeFactMeaning)).toEqual(
        first.facts.map(nativeFactMeaning),
      );
    },
  );

  it('invalidates scope rebinding with identical content and timestamps', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'one.json': '{"type":"module"}',
      'two.json': '{"type":"module"}',
    });
    const same = Math.floor(
      statSync(workspace.file('one.json')).mtimeMs / 1000,
    );
    utimesSync(workspace.file('one.json'), same, same);
    utimesSync(workspace.file('two.json'), same, same);
    symlinkSync(workspace.file('one.json'), workspace.file('src/package.json'));
    const first = analyze(workspace.project());
    expect(analyze(workspace.project(), first.cache).restored).toBe(true);
    rmSync(workspace.file('src/package.json'));
    symlinkSync(workspace.file('two.json'), workspace.file('src/package.json'));
    const next = analyze(workspace.project(), first.cache);
    expect(next.restored).toBe(false);
    expect(next.cache.metrics.semanticPrograms).toBe(1);
    expect(next.facts[0]?.nativeEvidence?.origin.context.id).not.toBe(
      first.facts[0]?.nativeEvidence?.origin.context.id,
    );
  });
});

describe('physical type environments', () => {
  it.each([false, true])(
    'restores a shared pnpm member without scanning installed roots (explicit roots: %s)',
    (explicitRoots) => {
      const workspace = fixture();
      const pnpmVersion = '12.10.1';
      rmSync(workspace.file('package-lock.json'));
      workspace.writeFiles({
        'package.json': JSON.stringify({
          private: true,
          packageManager: `pnpm@${pnpmVersion}`,
        }),
        'pnpm-workspace.yaml': 'packages: [packages/*]\n',
        'pnpm-lock.yaml': 'opaque lock identity',
        'node_modules/.modules.yaml': `packageManager: pnpm@${pnpmVersion}\nvirtualStoreDir: .pnpm\n`,
        'node_modules/.pnpm/types/node_modules/@types/pkg/index.d.ts':
          'declare const installed: string;',
        'packages/member/package.json': '{"name":"member","private":true}',
        'packages/member/src/a.ts':
          "import type { V } from '../../../src/value.js'; export type T = V;",
        'packages/member/tsconfig.json': JSON.stringify({
          compilerOptions: {
            noLib: true,
            types: ['pkg'],
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            ...(explicitRoots && {
              typeRoots: ['./node_modules/@types', '../../node_modules'],
            }),
          },
          include: ['src/**/*.ts'],
        }),
      });
      mkdirSync(workspace.file('packages/member/node_modules/@types'), {
        recursive: true,
      });
      symlinkSync(
        workspace.file('node_modules/.pnpm/types/node_modules/@types/pkg'),
        workspace.file('packages/member/node_modules/@types/pkg'),
        'junction',
      );
      const memberProject = () =>
        workspace.project('packages/member/tsconfig.json');
      const first = analyze(memberProject());
      const warm = analyze(memberProject(), first.cache);
      expect(warm.restored).toBe(true);
      expect(warm.cache.metrics.semanticPrograms).toBe(0);
      expect(warm.cache.metrics.localRootScans ?? 0).toBe(0);
      expect(warm.facts).toEqual(first.facts);
      workspace.write(
        'node_modules/.pnpm/types/node_modules/@types/pkg/package.json',
        '{"name":"@types/pkg","version":"2.0.0"}',
      );
      const changed = analyze(memberProject(), warm.cache);
      expect(changed.restored).toBe(false);
      expect(analyze(memberProject(), changed.cache).restored).toBe(true);
    },
  );

  it('checks explicit directives without scanning unused type roots when automatic types are disabled', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...declarationGovernanceCompilerOptions,
          typeRoots: ['./first', './second'],
        },
        files: ['src/a.ts'],
      }),
      'src/a.ts': '/// <reference types="probe" />\nexport type T = Probe;',
      'second/probe/index.d.ts': 'type Probe = string;',
    });
    const selected = (cache: NativeAnalysisCache) =>
      Object.values(cache.contexts).flatMap(
        (context) =>
          context.native?.snapshot.resolutions.map(
            (row) => row.target?.lexicalPath,
          ) ?? [],
      );
    const seed = analyze(workspace.project());
    expect(selected(seed.cache)).toContain(
      workspace.file('second/probe/index.d.ts'),
    );
    workspace.write('second/unrelated/index.d.ts', 'type Unrelated = true;');
    const warm = analyze(workspace.project(), seed.cache);
    expect(warm.restored).toBe(true);
    expect(warm.cache.metrics.localRootScans ?? 0).toBe(0);
    workspace.write('first/probe/index.d.ts', 'type Probe = number;');
    const changed = analyze(workspace.project(), warm.cache);
    expect(changed.restored).toBe(false);
    expect(selected(changed.cache)).toContain(
      workspace.file('first/probe/index.d.ts'),
    );
  });

  it('observes inherited paths, backdated additions, renames, touches and missing versus empty', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'base/tsconfig.json':
        '{"compilerOptions":{"typeRoots":["../types","../missing"]}}',
      'tsconfig.json':
        '{"extends":"./base/tsconfig.json","compilerOptions":{"noLib":true,"module":"NodeNext","moduleResolution":"NodeNext"},"include":["src/**/*.ts"]}',
      'types/pkg/index.d.ts': 'declare module "global-test" {}',
    });
    const first = analyze(workspace.project());
    expect(
      Object.values(first.cache.contexts)[0]?.environment.effectiveTypeRoots,
    ).toEqual([workspace.file('types'), workspace.file('missing')]);
    expect(analyze(workspace.project(), first.cache).restored).toBe(true);
    workspace.write('types/unconsumed.txt', 'unconsumed');
    utimesSync(workspace.file('types/unconsumed.txt'), 1, 1);
    const added = analyze(workspace.project(), first.cache);
    expect(added.restored).toBe(false);
    renameSync(
      workspace.file('types/unconsumed.txt'),
      workspace.file('types/renamed.txt'),
    );
    const renamed = analyze(workspace.project(), added.cache);
    expect(renamed.restored).toBe(false);
    utimesSync(workspace.file('types/renamed.txt'), 2, 2);
    const touched = analyze(workspace.project(), renamed.cache);
    expect(touched.restored).toBe(false);
    mkdirSync(workspace.file('missing'));
    expect(analyze(workspace.project(), touched.cache).restored).toBe(false);
  });

  it('scans structure and rejects failures while preserving the declared metadata blindspot', () => {
    const workspace = fixture();
    workspace.write('types/pkg/a.d.ts', 'old');
    const file = workspace.file('types/pkg/a.d.ts');
    const before = Math.floor(statSync(file).mtimeMs / 1000);
    utimesSync(file, before, before);
    const hash = directoryFingerprint(workspace.file('types'));
    writeFileSync(file, 'new');
    utimesSync(file, before, before);
    expect(directoryFingerprint(workspace.file('types'))).toBe(hash);
    renameSync(file, workspace.file('types/pkg/b.d.ts'));
    expect(directoryFingerprint(workspace.file('types'))).not.toBe(hash);
    symlinkSync(workspace.file('types'), workspace.file('types/pkg/cycle'));
    expect(() => directoryFingerprint(workspace.file('types'))).toThrow(
      'Cyclic',
    );
  });
});

describe('R03 evaluation, own data and namespace validity', () => {
  it('reuses graph facts after reevaluating scheduling concurrency in the same configuration module', () => {
    const workspace = fixture();
    workspace.write(
      'limina.config.mjs',
      `export default {
      regions:{checkers:{tsc:{include:['tsconfig.json']}}},
      concurrency:{checkerTypecheck:Number(process.env.LIMINA_TEST_CONCURRENCY ?? 1)}
    };`,
    );
    const [first, changed] = workspace.execute<GraphRunResult[]>(`
      process.env.LIMINA_TEST_CONCURRENCY='1'; const first=await runCache();
      process.env.LIMINA_TEST_CONCURRENCY='2'; const changed=await runCache();
      console.log(JSON.stringify([first,changed]));`);
    expect(changed.graph).toEqual(first.graph);
    expectRestoredFacts(changed);
    expectZeroSemanticProgramsEvent(changed);
  });

  it('rebuilds the entire analysis model on policy changes and restores equal configuration without publishing', async () => {
    const workspace = fixture();
    workspace.writeFiles({
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [
          { path: './a/tsconfig.json' },
          { path: './b/tsconfig.json' },
        ],
      }),
      'a/tsconfig.json': JSON.stringify({
        compilerOptions: {
          noLib: true,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        include: ['src/**/*.ts'],
      }),
      'b/tsconfig.json': JSON.stringify({
        compilerOptions: {
          noLib: true,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        include: ['src/**/*.ts'],
      }),
      'a/src/index.ts':
        "import { value } from '../../b/src/index.js'; export const result = value;",
      'b/src/index.ts': 'export const value = 1;',
      'limina.config.mjs': `export default {regions: {checkers:{tsc:{include:['tsconfig.json']}}},
graph:{rules:process.env.LIMINA_CONFIG_DENIED === 'yes' ? [{from:'a/tsconfig.json',deny:{refs:[{path:'b/tsconfig.json',reason:'runtime policy'}]}}] : []}};`,
    });
    const [first, changed, uncached, clean] = workspace.execute<
      GraphRunResult[]
    >(`
      const evaluate=async(deny,cache)=>{process.env.LIMINA_CONFIG_DENIED=deny?'yes':'no';return runCache({check:true,cache});};
      console.log(JSON.stringify([await evaluate(false,true),await evaluate(true,true),await evaluate(true,false),await evaluate(true,true)]));`);
    expect(first.isPassed).toBe(true);
    expect(changed.isPassed).toBe(false);
    expect(changed.isPassed).toBe(uncached.isPassed);
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'factHits', count: 0 }),
    );
    expect(cacheCount(changed, 'restoredContexts')).toBe(0);
    expect(clean.isPassed).toBe(false);
    expectZeroSemanticProgramsEvent(clean);
    expectRestoredFacts(clean);
    expect(clean.events).toContainEqual(
      expect.objectContaining({ kind: 'unchanged', count: 1 }),
    );
  });

  it.each([
    { loader: 'native', extension: 'mjs' },
    { loader: 'tsx', extension: 'mjs' },
    { loader: 'native', extension: 'cjs' },
    { loader: 'tsx', extension: 'cjs' },
  ] as const)(
    'evaluates load-time data and transitive modules with $loader/$extension in independent processes',
    async ({ loader, extension }) => {
      const workspace = fixture();
      const isCommonJs = extension === 'cjs';
      workspace.writeFiles({
        [`policy.${extension}`]: isCommonJs
          ? 'exports.policy = process.env.LIMINA_CACHE_TEST_POLICY;'
          : 'export const policy = process.env.LIMINA_CACHE_TEST_POLICY;',
        [`limina.config.${extension}`]: isCommonJs
          ? 'const { policy } = require("./policy.cjs"); module.exports = { pipelines: { [policy]: [] } };'
          : 'import { policy } from "./policy.mjs"; export default {pipelines: { [policy]: [] }};',
      });
      const evaluate = (policy: string) => {
        const output = execFileSync(
          process.execPath,
          [
            getFullCacheRunnerEntryPath(),
            'loadConfigPipelines',
            workspace.file(`limina.config.${extension}`),
            loader,
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, LIMINA_CACHE_TEST_POLICY: policy },
          },
        );
        return JSON.parse(output.trim());
      };
      expect(evaluate('first')).toEqual([{ first: [] }, true]);
      expect(evaluate('second')).toEqual([{ second: [] }, true]);
      rmSync(workspace.file(`policy.${extension}`));
      workspace.write(
        `limina.config.${extension}`,
        isCommonJs ? 'module.exports = {};' : 'export default {};',
      );
      expect(evaluate('third')).toEqual([null, true]);
    },
  );

  it('owns nested pure data and cannot make callbacks equal by dropping functions', () => {
    const original = { rules: ['old'], callback: () => 'one' };
    const captured = captureInvocationData(original);
    original.rules.push('new');
    expect(captured.rules).toEqual(['old']);
    expect(invocationDataVersion(captured.rules)).toBeDefined();
    expect(invocationDataVersion(captured)).toBeUndefined();
    expect(captured.callback()).toBe('one');
    expect(invocationDataVersion({ value: null })).not.toBe(
      invocationDataVersion({}),
    );
    const arrayWithCallback = Object.assign(['first'], {
      callback: original.callback,
    });
    const ownArray = captureInvocationData(arrayWithCallback);
    expect(ownArray.callback()).toBe('one');
    expect(invocationDataVersion(ownArray)).toBeUndefined();
    expect(
      invocationDataVersion(Object.assign(['first'], { policy: 'deny' })),
    ).toBeUndefined();
    expect(invocationDataVersion(['first', 'second'])).not.toBe(
      invocationDataVersion(['second', 'first']),
    );
  });

  it('versions pure-data enumeration changes that change active checkers', () => {
    const configs = [false, true].map((enumerable) =>
      captureInvocationData({
        regions: {
          checkers: Object.defineProperty({}, 'tsc', {
            enumerable,
            value: { include: ['special/**/tsconfig.json'] },
          }),
        },
      }),
    );
    expect(
      configs.map((config) =>
        getActiveCheckers(config).map((checker) => checker.name),
      ),
    ).toEqual([[], ['tsc']]);
    const versions = configs.map(invocationDataVersion);
    expect(versions.every((version) => version !== undefined)).toBe(true);
    expect(versions[0]).not.toBe(versions[1]);
    expect(invocationDataVersion(captureInvocationData(configs[1]))).toBe(
      versions[1],
    );
  });

  it('retains executable proxy and array behavior without granting a pure-data version', () => {
    let current = 'first';
    const proxy = new Proxy(
      { value: 'first' },
      {
        get(target, key) {
          return key === 'value' ? current : Reflect.get(target, key);
        },
      },
    );
    class RuntimeEntries extends Array<string> {
      override [Symbol.iterator](): ArrayIterator<string> {
        return [current][Symbol.iterator]();
      }
    }
    const entries = new RuntimeEntries('first');
    const captured = captureInvocationData({ proxy, entries });
    current = 'second';
    expect(captured.proxy.value).toBe('second');
    expect([...captured.entries]).toEqual(['second']);
    expect(invocationDataVersion(captured.proxy)).toBeUndefined();
    expect(invocationDataVersion(captured.entries)).toBeUndefined();
    expect(invocationDataVersion(captured)).toBeUndefined();
  });

  it.each([false, true])(
    'keeps a legal continuing callback cold without overwriting a prior pure-data model (force: %s)',
    async (forceAnalysisCache) => {
      const workspace = fixture();
      const seed = new LiminaPreflightManager({
        config: workspace.config,
        analysisCache: true,
      });
      await seed.ensureGeneratedGraph();
      await seed.publishAnalysisCache();
      seed.dispose();
      const expectStoreUnchanged = workspace.captureStore();
      let environment = 'node';
      const config = {
        ...workspace.config,
        package: {
          entries: [
            {
              name: 'fixture',
              outDir: 'dist',
              boundary: { environment: () => environment },
            },
          ],
        },
      };
      for (const value of ['node', 'browser']) {
        environment = value;
        const events: { kind?: string; count?: number }[] = [];
        const manager = new LiminaPreflightManager({
          config,
          analysisCache: true,
          forceAnalysisCache,
          metrics: {
            record: (event) => {
              events.push(event);
            },
          },
        });
        try {
          await manager.ensureGeneratedGraph();
          await manager.publishAnalysisCache();
          expect(config.package.entries[0]?.boundary.environment()).toBe(value);
          expect(
            events.find((event) => event.kind === 'semanticPrograms')?.count,
          ).toBeGreaterThan(0);
          expect(
            events.find((event) => event.kind === 'graphBuilds')?.count,
          ).toBeGreaterThan(0);
          expect(events).toContainEqual(
            expect.objectContaining({ kind: 'factHits', count: 0 }),
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: 'fallback-configuration-version-unknown',
              count: 1,
            }),
          );
          expectStoreUnchanged();
        } finally {
          manager.dispose();
        }
      }
    },
  );
});

function moduleProjectionResolverCalls(profile: AnalysisProfile): number {
  return profile.metrics
    .filter(
      ({ key }) => key === 'cache.generated-module-projection.resolve.calls',
    )
    .reduce((sum, { value }) => sum + value, 0);
}

const moduleProjectionDiskHit = expect.objectContaining({
  layer: 'generated-module-projection',
  stage: 'adoption',
  outcome: 'adopted',
  origin: 'prior-disk',
});

it('restores generated module resolutions from disk until a resolver input changes', () => {
  const manifest = 'node_modules/dep/package.json';
  const workspace = fixture({
    ...defaultFixtureFiles,
    'src/a.ts': "export { value } from 'dep';",
    [manifest]: '{"name":"dep","types":"index.d.ts","version":"1.0.0"}',
    'node_modules/dep/index.d.ts': 'export declare const value: 1;',
  });
  const cold = workspace.profileGraph({ materialize: true });
  expect(moduleProjectionResolverCalls(cold.profile)).toBeGreaterThan(0);
  expect(cold.profile.decisions).not.toContainEqual(moduleProjectionDiskHit);
  const warm = workspace.profileGraph({ materialize: true });
  expect(warm.graph.manifest).toEqual(cold.graph.manifest);
  expect(moduleProjectionResolverCalls(warm.profile)).toBe(0);
  expect(warm.profile.decisions).toContainEqual(moduleProjectionDiskHit);

  const stamp = statSync(workspace.file(manifest));
  workspace.write(
    manifest,
    '{"name":"dep","types":"index.d.ts","version":"1.0.1"}',
  );
  utimesSync(workspace.file(manifest), stamp.atime, stamp.mtime);

  const changed = workspace.profileGraph({ materialize: true });
  expect(changed.graph.manifest).toEqual(cold.graph.manifest);
  expect(moduleProjectionResolverCalls(changed.profile)).toBeGreaterThan(0);
  expect(changed.profile.decisions).not.toContainEqual(moduleProjectionDiskHit);
  expect(changed.profile.decisions).toContainEqual(
    expect.objectContaining({
      layer: 'generated-module-projection',
      stage: 'admission',
      outcome: 'rejected',
      causes: [{ code: 'module-projection-input-changed' }],
    }),
  );
});

function nativeProgramWork(profile: AnalysisProfile) {
  const contextRoles = new Map(
    profile.contexts.map(({ id, role }) => [id, role]),
  );
  const work = new Map(profile.work.map((row) => [row.id, row]));
  const roleOf = (scope: (typeof profile.work)[number]['scope']) =>
    scope[0] === 'context' ? contextRoles.get(scope[1]) : undefined;
  const programs = profile.work.filter(
    ({ end }) => end === 'computed' || end === 'performed',
  );
  const createdRoles = programs
    .filter(({ op }) => op === 'native-program-create')
    .map(({ scope }) => roleOf(scope));
  const restoredRoles = profile.decisions.flatMap((decision) => {
    if (decision.layer !== 'native-context' || decision.origin !== 'prior-disk')
      return [];
    const scope = work.get(decision.work)?.scope;
    return scope === undefined ? [] : [[roleOf(scope), decision.subject]];
  });
  const librarySelections = programs.filter(
    ({ op }) => op === 'library-selection-program-create',
  ).length;
  return { createdRoles, librarySelections, restoredRoles };
}

it('restores source and both generated outputs after a managed artifact build', () => {
  const compilerOptions = {
    target: 'ES2020',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    lib: ['es5'],
    types: [],
    strict: true,
  };
  const projectConfig = (sourceFile: string, outputDirectory: string) =>
    JSON.stringify({
      compilerOptions,
      files: [sourceFile],
      liminaOptions: {
        outputs: { target: 'ES2020', rootDir: 'src', outDir: outputDirectory },
      },
    });
  const workspace = fixture({
    'package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      packageManager: 'pnpm@12.10.1',
    }),
    'pnpm-workspace.yaml': 'packages: ["."]',
    'limina.config.mjs': defaultFixtureFiles['limina.config.mjs'],
    'tsconfig.json': JSON.stringify({
      files: [],
      references: [
        { path: './tsconfig.app.json' },
        { path: './tsconfig.provider.json' },
      ],
    }),
    'tsconfig.app.json': projectConfig('src/app.ts', 'out/app'),
    'tsconfig.provider.json': projectConfig('src/model.d.ts', 'out/provider'),
    'src/app.ts':
      'import type { Managed } from "./model.js";\nimport type { Outside } from "outside-model";\nexport type Answer = [Managed, Outside];\n',
    'src/model.d.ts': 'export type Managed = 1;\n',
    'node_modules/outside-model/package.json':
      '{"name":"outside-model","type":"module","types":"./index.d.ts"}',
    'node_modules/outside-model/index.d.ts': 'export type Outside = 1;\n',
  });
  symlinkSync(
    path.dirname(moduleRequire.resolve('typescript/package.json')),
    workspace.file('node_modules/typescript'),
    'junction',
  );
  const cold = workspace.profileGraph({ materialize: true });
  expect(moduleProjectionResolverCalls(cold.profile)).toBeGreaterThan(0);

  workspace.runCli(['build', 'tsconfig.app.json']);
  const declaration = workspace.file('out/app/app.d.ts');
  const emitted = readFileSync(declaration, 'utf8');
  expect(emitted).toContain('export type Answer = [Managed, Outside];');
  expect(readFileSync(workspace.file('out/provider/model.d.ts'), 'utf8')).toBe(
    'export type Managed = 1;\n',
  );

  const { profile } = workspace.profileGraph({ materialize: true });
  const { createdRoles, librarySelections, restoredRoles } =
    nativeProgramWork(profile);
  expect(createdRoles).toEqual([]);
  expect(librarySelections).toBe(0);
  expect(restoredRoles).toEqual(
    expect.arrayContaining([
      ['locked', 'tsconfig.app.json'],
      ['locked', 'tsconfig.provider.json'],
      ['output-projection', 'tsconfig.app.json'],
      ['output-projection', 'tsconfig.provider.json'],
    ]),
  );
  expect(profile.decisions).toContainEqual(moduleProjectionDiskHit);
  expect(moduleProjectionResolverCalls(profile)).toBe(0);
  expect(readFileSync(declaration, 'utf8')).toBe(emitted);
});

it('restores the source and checks the scoped output without publishing build analysis', () => {
  const workspace = fixture({
    ...defaultFixtureFiles,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        declaration: true,
        target: 'ES2020',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['es5'],
        types: [],
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
      liminaOptions: {
        outputs: { target: 'ES2020', outDir: 'dist', rootDir: 'src' },
      },
    }),
  });
  mkdirSync(workspace.file('node_modules'), { recursive: true });
  symlinkSync(
    path.dirname(moduleRequire.resolve('typescript/package.json')),
    workspace.file('node_modules/typescript'),
    'junction',
  );
  const runStandaloneCli = (command: string, cliArguments: readonly string[]) =>
    workspace.execute<{ exitCode: number; profile: AnalysisProfile }>(`
process.chdir(${JSON.stringify(workspace.root)});
const observer = new AnalysisObserver(${JSON.stringify(command)}, performance.now());
observer.setRoot(${JSON.stringify(workspace.root)});
await runWithProfile(observer, () => executeCli(['node', 'limina', ...${JSON.stringify(cliArguments)}]));
const exitCode = Number(process.exitCode ?? 0);
process.exitCode = 0;
observer.stop(exitCode === 0);
console.log(JSON.stringify({ exitCode, profile: observer.snapshot() }));
`);

  const coldBuild = runStandaloneCli('limina build', [
    'build',
    'tsconfig.json',
  ]);
  expect(coldBuild.exitCode).toBe(0);
  expect(coldBuild.profile.invocation.cachePolicy).toBe('read-only');
  expect(existsSync(workspace.file('dist/a.js'))).toBe(true);
  expect(existsSync(workspace.store().path)).toBe(false);

  const prepared = runStandaloneCli('limina graph prepare', [
    'graph',
    'prepare',
  ]);
  expect(prepared.exitCode).toBe(0);
  const assertStoreUnchanged = workspace.captureStore();
  rmSync(workspace.file('dist'), { recursive: true, force: true });

  const warmBuild = runStandaloneCli('limina build', [
    'build',
    'tsconfig.json',
  ]);
  expect(warmBuild.exitCode).toBe(0);
  expect(warmBuild.profile.invocation.cachePolicy).toBe('read-only');
  expect(existsSync(workspace.file('dist/a.js'))).toBe(true);
  // The full graph and the scoped target have distinct generated paths and
  // relative references. Only the source context has the same identity.
  const { createdRoles, restoredRoles } = nativeProgramWork(warmBuild.profile);
  expect(createdRoles).toEqual(['output-projection']);
  expect(restoredRoles).toEqual([['locked', 'tsconfig.json']]);
  assertStoreUnchanged();
});
