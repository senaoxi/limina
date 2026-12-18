import { readFileSync, rmSync, utimesSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { decodeVueQuery } from '../core/analysis-cache/vue-schema';
import { graphMeaning } from './helpers/native-meaning';
import {
  bundlerOptions,
  cacheMetric,
  cleanupVueCacheFixtures,
  cleanupVueCacheRunner,
  createFixture,
  crossProjectFixture,
  expectCold,
  expectRestored,
  expectUnaffectedVueRestored,
  prepareVueCacheRunner,
  tsconfigJson,
} from './helpers/vue-analysis-cache';

beforeAll(async () => {
  await prepareVueCacheRunner();
});

afterAll(() => {
  cleanupVueCacheRunner();
});

afterEach(() => {
  cleanupVueCacheFixtures();
});

describe('persistent Vue and mixed graph analysis invalidation', () => {
  it('keeps the selected Vue module when a lower-priority declaration sibling appears', () => {
    const fixture = createFixture({ noLib: true });
    const selected = fixture.path('vue/src/value.ts');
    const sibling = fixture.path('vue/src/value.d.ts');
    const selection = () =>
      new Set(
        fixture
          .modules()
          .map(({ resolvedModule }) => resolvedModule?.resolvedFileName)
          .filter((file) => file === selected || file === sibling),
      );
    const cold = fixture.run();
    expectCold(cold);
    expect(selection()).toEqual(new Set([selected]));

    fixture.write('vue/src/value.d.ts', 'export declare const value: 2;');
    const changed = fixture.run();
    expectRestored(changed);
    expect(selection()).toEqual(new Set([selected]));
    expect(graphMeaning(changed.graph)).toEqual(graphMeaning(cold.graph));
  });

  it('selects a newly present Vue module after probing it as a missing preferred candidate', () => {
    const fixture = crossProjectFixture({ noLib: true });
    fixture.updateJson<{
      compilerOptions: { paths?: Record<string, string[]> };
    }>('vue/tsconfig.json', (config) => {
      config.compilerOptions.paths = {
        'fixture-value': ['./preferred/value.d.ts', './provider/index.ts'],
      };
    });
    fixture.writeFiles({
      'vue/preferred/.keep': '',
      'vue/src/Widget.vue':
        '<script setup lang="ts">import { shared } from "fixture-value";</script><template>{{shared}}</template>',
    });
    const preferred = fixture.path('vue/preferred/value.d.ts');
    const fallback = fixture.path('vue/provider/index.ts');
    const seed = fixture.run();
    expectCold(seed);
    expect(fixture.references(seed)).toEqual([fixture.provider(seed)]);
    const initialResolution = fixture
      .modules()
      .find(
        ({ resolvedModule }) => resolvedModule?.resolvedFileName === fallback,
      );
    expect(initialResolution?.failedLookupLocations).toContain(preferred);
    expect(initialResolution?.inputs).toContainEqual(
      expect.objectContaining({ path: preferred, kind: 'missing-child' }),
    );

    fixture.write(
      'vue/preferred/value.d.ts',
      'export declare const shared: 2;',
    );
    utimesSync(preferred, 1000, 1000);
    const changed = fixture.run();
    expect(changed.passed).toBe(true);
    expect(cacheMetric(changed, 'vueModuleResolutions')).toBeGreaterThan(0);
    const targets = fixture
      .modules()
      .map(({ resolvedModule }) => resolvedModule?.resolvedFileName);
    expect(targets).toContain(preferred);
    expect(targets).not.toContain(fallback);
    expect(fixture.references(changed)).toEqual([]);
    for (const run of fixture.expectWarmAndForced(changed, true))
      expect(fixture.references(run)).toEqual([]);
  });

  it.each(['source', 'ambient', 'config'] as const)(
    'invalidates changed %s inputs and warms the replacement',
    (input) => {
      const fixture = createFixture({ noLib: true });
      expectCold(fixture.run());
      switch (input) {
        case 'source': {
          fixture.write(
            'vue/src/Widget.vue',
            '<script setup lang="ts">import { value } from \'./value.js\'; const result = value;</script><template>{{result + 1}}</template>',
          );
          break;
        }
        case 'ambient': {
          fixture.write(
            'vue/src/ambient.d.ts',
            'declare module "*.css" { const value: number; export default value; }',
          );
          break;
        }
        case 'config': {
          fixture.updateJson('vue/tsconfig.json', (config) => {
            config.vueCompilerOptions = { strictTemplates: true };
          });
          break;
        }
      }
      const changed = fixture.run();
      expect(changed.passed).toBe(true);
      expectCold(changed);
      expect(changed.events).toContainEqual(
        expect.objectContaining({ kind: 'write' }),
      );
      fixture.expectWarmAndForced(changed);
    },
  );

  it('restores Vue after a lockfile edit and reobserves an upgraded type package', () => {
    const fixture = createFixture({ noLib: true });
    fixture.writeFiles({
      'node_modules/@types/fixture/package.json': JSON.stringify({
        name: '@types/fixture',
        version: '1.0.0',
      }),
      'node_modules/@types/fixture/index.d.ts':
        'declare const installedFixture: number;',
    });
    fixture.updateJson<{ compilerOptions: { types: string[] } }>(
      'vue/tsconfig.json',
      (config) => {
        config.compilerOptions.types = ['fixture'];
      },
    );
    const seed = fixture.run();
    expectCold(seed);
    fixture.write(
      'package-lock.json',
      '{"lockfileVersion":3,"packages":{"":{}},"revision":2}',
    );
    const unchanged = fixture.run();
    expectRestored(unchanged);
    expect(unchanged.graph).toEqual(seed.graph);
    fixture.write(
      'node_modules/@types/fixture/package.json',
      JSON.stringify({ name: '@types/fixture', version: '2.0.0' }),
    );
    const changed = fixture.run();
    expect(changed.passed).toBe(true);
    expectCold(changed);
    expect(changed.graph).toEqual(seed.graph);
  });

  it('keeps the Vue resolution for an installed declaration without following imports back into a provider', () => {
    const fixture = crossProjectFixture({ noLib: true });
    fixture.writeFiles({
      'vue/src/Widget.vue': '<template><div/></template>',
      'vue/src/index.ts': "export { shared } from 'vendor';",
      'node_modules/vendor/package.json':
        '{"name":"vendor","types":"index.d.ts"}',
      'node_modules/vendor/index.d.ts':
        "export { shared } from '../../vue/provider/index.js';",
    });
    const cold = fixture.run();
    expect(cold.passed).toBe(true);
    expect(
      fixture.modules().map((item) => item.resolvedModule?.resolvedFileName),
    ).toContain(fixture.path('node_modules/vendor/index.d.ts'));
    expect(fixture.references(cold)).toEqual([]);
    fixture.expectRestoredReferences([]);
    fixture.write(
      'node_modules/vendor/index.d.ts',
      'export declare const shared: number;',
    );
    const changed = fixture.run();
    expectCold(changed);
    expect(changed.passed).toBe(true);
    expect(fixture.references(changed)).toEqual([]);
  });

  it('retains a reference through unmanaged declarations when a sparse Vue query goes live', () => {
    const fixture = crossProjectFixture({ noLib: true });
    fixture.writeFiles({
      'vue/src/Widget.vue': '<template><div/></template>',
      'vue/src/index.ts': "export { shared } from '../unmanaged/first.js';",
      'vue/unmanaged/first.d.ts': "export { shared } from './second.js';",
      'vue/unmanaged/second.d.ts':
        "export { shared } from '../provider/index.js';",
    });
    const cold = fixture.run();
    const expected = [fixture.provider(cold)];
    expect(fixture.references(cold)).toEqual(expected);
    const seed = fixture.snapshot();
    for (const missing of ['type-environment-entries', 'resolution'] as const) {
      const snapshot = structuredClone(seed);
      const source = fixture.contexts(snapshot).source!;
      const key = source.queryIds.find((id) => {
        const row = source.queries[id]!;
        return (
          row.kind === missing &&
          (missing === 'type-environment-entries' ||
            decodeVueQuery('resolution', row.data)?.sourceRecord.filePath ===
              fixture.path('vue/unmanaged/first.d.ts'))
        );
      });
      expect(key).toBeDefined();
      delete source.queries[key!];
      source.queryIds = source.queryIds.filter((id) => id !== key);
      fixture.writeSnapshot(snapshot);
      const repaired = fixture.run();
      expect(repaired.passed).toBe(true);
      expect(
        cacheMetric(repaired, 'vueQueries') +
          cacheMetric(repaired, 'vueModuleBackedQueries'),
        missing,
      ).toBeGreaterThan(0);
      expect(fixture.references(repaired)).toEqual(expected);
    }
  });

  it.each(['context', 'query', 'module result'] as const)(
    'rebuilds the graph when the stored %s is incomplete or invalid',
    (input) => {
      const fixture = createFixture({ noLib: true });
      fixture.run();
      expectRestored(fixture.run());
      const snapshot = fixture.snapshot();
      const [id, context] = Object.entries(snapshot.vueContexts).find(
        ([, value]) => Object.keys(value.queries).length > 0,
      )!;
      switch (input) {
        case 'context': {
          delete snapshot.vueContexts[id];
          break;
        }
        case 'query': {
          delete context.queries[context.queryIds[0]!];
          break;
        }
        case 'module result': {
          const [moduleResolution] = Object.values(context.moduleResolutions);
          moduleResolution!.result = [
            'object',
            [['failedLookupLocations', ['number', 1]]],
          ];
          break;
        }
      }
      fixture.writeSnapshot(snapshot);
      const rebuilt = fixture.run();
      expectCold(rebuilt);
      expect(rebuilt.passed).toBe(true);
      const restored = fixture.run();
      expectRestored(restored);
      expect(restored.graph).toEqual(rebuilt.graph);
    },
  );

  it('keeps forced, disabled and read-only cache policies for Vue graphs', () => {
    const fixture = createFixture({ noLib: true });
    expect(fixture.run().restored).toEqual([]);
    const warm = fixture.run({ cache: 'read-only' });
    expectRestored(warm);
    const configPath = fixture.path('vue/tsconfig.json');
    const vue = warm.restored.filter(
      (event) => event.configPath === configPath,
    );
    expect(vue).toHaveLength(1);
    expect(vue[0]!.frozen).toBe(true);
    expect(Object.keys(fixture.snapshot().vueContexts)).toContain(
      vue[0]!.contextId,
    );
    const before = readFileSync(fixture.snapshotFile(), 'utf8');
    const disabled = fixture.run({ cache: false });
    expect(disabled.vuePrograms).toBeGreaterThan(0);
    expect(cacheMetric(disabled, 'restoredVueContexts')).toBe(0);
    expect(disabled.restored).toEqual([]);
    expect(readFileSync(fixture.snapshotFile(), 'utf8')).toBe(before);
    const forced = fixture.run({ force: true });
    expectCold(forced);
    expect(forced.restored).toEqual([]);
    expectRestored(fixture.run());
  });

  it('keeps custom Vue plugins on the cold path for source and output contexts', () => {
    const fixture = createFixture();
    fixture.write('vue/plugin.cjs', 'module.exports = () => ({version: 2.2});');
    fixture.updateJson('vue/tsconfig.json', (config) => {
      config.vueCompilerOptions = { plugins: ['./plugin.cjs'] };
      config.liminaOptions = {
        outputs: { target: 'ES2020', rootDir: 'src', outDir: 'build' },
      };
    });
    expectCold(fixture.run());
    const second = fixture.run();
    expectCold(second);
    expect(cacheMetric(second, 'restoredVueContexts')).toBe(0);
    expect(Object.keys(fixture.snapshot().vueContexts)).toHaveLength(0);
  });
});

it.each<{
  name: string;
  file: string;
  source: string;
  references: number;
  noResolve?: boolean;
}>([
  {
    name: 'ordinary TS require',
    file: 'index.ts',
    source:
      'declare function require(id: string): unknown; require("../provider/index"); export {};',
    references: 0,
  },
  {
    name: 'JS shadowed require',
    file: 'index.js',
    source:
      '/** @param {(id: string) => unknown} require */ function f(require) { require("../provider/index"); } export {};',
    references: 1,
  },
  {
    name: 'noResolve import',
    file: 'index.ts',
    source: 'import "../provider/index"; export {};',
    references: 0,
    noResolve: true,
  },
])(
  'restores Vue compiler obligations for $name without a new Program',
  (scenario) => {
    const fixture = crossProjectFixture();
    fixture.writeFiles({
      'vue/src/Widget.vue': '<template><div /></template>',
      'vue/tsconfig.json': tsconfigJson(
        {
          ...bundlerOptions,
          allowJs: scenario.file.endsWith('.js'),
          noResolve: scenario.noResolve,
        },
        { files: [`src/${scenario.file}`] },
      ),
      [`vue/src/${scenario.file}`]: scenario.source,
    });
    const cold = fixture.run();
    expectCold(cold);
    const expected = scenario.references === 1 ? [fixture.provider(cold)] : [];
    expect(fixture.references(cold)).toEqual(expected);
    fixture.expectRestoredReferences(expected);
  },
);

it('restores an unaffected Vue project without rebuilding its Program when a sibling TypeScript package adds or deletes a governed file', () => {
  const fixture = crossProjectFixture({ noLib: true });
  const cold = fixture.run();
  expectCold(cold);

  fixture.write('native/src/added.ts', 'export const added = 1;');
  const afterAdd = fixture.run();
  expectUnaffectedVueRestored(afterAdd);
  expect(afterAdd.graph).toEqual(fixture.run({ force: true }).graph);

  rmSync(fixture.path('native/src/added.ts'));
  const afterDelete = fixture.run();
  expectUnaffectedVueRestored(afterDelete);
  expect(afterDelete.graph).toEqual(cold.graph);
});
