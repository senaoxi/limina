import { compareCodeUnits } from '#utils/collections';
import { readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StoredSnapshotStartup } from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import { openStoredAnalysisSnapshot } from '../core/analysis-cache/snapshot-paged-reader';
import { emptyRecords } from '../core/analysis-cache/snapshot-shards';
import { createLiminaArtifactNamespace } from '../domain/artifacts/namespace';
import { AnalysisCacheBlocks } from '../preflight/analysis-cache-blocks';
import { graphMeaning } from './helpers/native-meaning';
import { toPortableRelativePath } from './helpers/path';
import {
  bundlerOptions,
  cacheMetric,
  cleanupVueCacheFixtures,
  cleanupVueCacheRunner,
  compositeDistributionOptions,
  createFixture,
  crossProjectFixture,
  es2022BundlerOptions,
  expectCold,
  expectExecutionDriftRejected,
  expectRestored,
  expectUnaffectedVueRestored,
  prepareVueCacheRunner,
  readJsonFile,
  tsconfigJson,
  type VueCacheRun,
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

// Each case starts multiple real compiler processes. Keep room for Windows
// startup and cold analysis while retaining the warm/forced-cold controls.
describe('persistent Vue and mixed graph analysis', () => {
  it('rechecks Vue tool bytes from another stored page and dirties changed Native importers', async () => {
    const fixture = createFixture({ noLib: true });
    fixture.run();
    const { header, configModules, ...rows } = fixture.snapshot();
    const version = header.configVersion!;
    const tool = fixture.path('tool.cjs');
    const oldTime = 1_700_000_000;
    fixture.write('tool.cjs', 'v1');
    utimesSync(tool, oldTime, oldTime);
    const seed = new NativeAnalysisCache(header.identity, undefined, version);
    const dependency = seed.inputs.observe(tool, 'bytes');
    const vue = Object.values(rows.vueContexts)[0]!;
    vue.dependencies.push(dependency);
    const ledger = emptyRecords();
    ledger.inputs = { ...rows.inputs, ...seed.inputs.records };
    const toolPage = emptyRecords();
    toolPage.inputs[dependency.inputId] = ledger.inputs[dependency.inputId]!;
    delete ledger.inputs[dependency.inputId];
    rows.inputs = {};
    const namespace = createLiminaArtifactNamespace({
      rootDir: fixture.rootDir,
      generation: 0,
    });
    const blocks = new AnalysisCacheBlocks(
      namespace,
      path.join(namespace.rootDir, 'cache', 'off-ledger'),
    );
    const { index } = await blocks.write({
      header,
      configModules,
      projectScopes: ['graph', 'tool'],
      readScope: (scope) =>
        scope === null ? ledger : scope === 'graph' ? rows : toolPage,
    });
    function open(scopes?: ReadonlySet<string>) {
      let startup: StoredSnapshotStartup | undefined;
      const previous = openStoredAnalysisSnapshot(
        index,
        (reference) => blocks.read(reference, 'read-block'),
        header.identity,
        version,
        {
          filter: { scopes },
          captureStartup: (value) => {
            startup = value;
          },
        },
      );
      return { previous, startup };
    }
    expect(open(new Set(['graph']))).toEqual({
      previous: undefined,
      startup: undefined,
    });
    fixture.write('tool.cjs', 'v2');
    utimesSync(tool, oldTime, oldTime);
    const source = fixture.path('native/src/index.ts');
    fixture.write('native/src/index.ts', 'export const native = 2;');
    const changedTime = (header.baselineTime! + 2000) / 1000;
    utimesSync(source, changedTime, changedTime);
    const { previous, startup } = open();
    const optimized = new NativeAnalysisCache(header.identity, previous, {
      configVersion: version,
      startup,
    });
    const ordinary = new NativeAnalysisCache(
      header.identity,
      open().previous,
      version,
    );
    expect(startup?.vueToolCandidates.has(dependency.inputId)).toBe(true);
    expect(optimized.inputs.toolchainChanged).toBe(true);
    expect(optimized.inputs.records).toEqual(ordinary.inputs.records);
    const importer = Object.entries(rows.importers).find(
      ([, row]) => row.filePath === source,
    )!;
    expect(optimized.invalidation.syntaxDirty.has(importer[0])).toBe(true);
    expect(optimized.invalidation.syntaxDirty).toEqual(
      ordinary.invalidation.syntaxDirty,
    );
    const reopened = open().previous!;
    const exposed = Object.values(reopened.vueContexts).find((row) =>
      row.dependencies.some(({ inputId }) => inputId === dependency.inputId),
    )!;
    exposed.dependencies = exposed.dependencies.filter(
      ({ inputId }) => inputId !== dependency.inputId,
    );
    const separate = new NativeAnalysisCache(header.identity, reopened, {
      configVersion: version,
      startup,
    });
    expect(separate.inputs.toolchainChanged).toBe(false);
    expect(separate.inputs.records[dependency.inputId]?.version).toBe(
      optimized.inputs.records[dependency.inputId]!.version,
    );
    expect(separate.inputs.observe(tool, 'bytes').expectedVersion).not.toBe(
      dependency.expectedVersion,
    );
    expect(separate.inputs.toolchainChanged).toBe(true);
  });

  it('observes a Vue tool dependency added to the same admitted snapshot before handoff', () => {
    const fixture = createFixture({ noLib: true });
    const tool = fixture.path('additional-tool.cjs');
    const oldTime = 1_700_000_000;
    fixture.write('additional-tool.cjs', 'v1');
    utimesSync(tool, oldTime, oldTime);
    const seed = new NativeAnalysisCache('handoff');
    const dependency = seed.inputs.observe(tool, 'bytes');
    fixture.run();
    const snapshot = fixture.snapshot();
    Object.assign(snapshot.inputs, seed.inputs.records);
    fixture.writeSnapshot(snapshot);
    expect(fixture.runHandoff({ dependency, oldTime, tool })).toEqual({
      before: false,
      wasDependency: false,
      same: true,
      changed: true,
      newVersion: true,
    });
  });

  it('reuses qualified Vue module requests after a source edit but expires them on a config touch', () => {
    const fixture = createFixture({ noLib: true });
    // Keep a second governed importer unchanged. Requests inside the
    // installed Vue declarations stop at the region boundary.
    fixture.write('vue/src/stable.ts', "export { value } from './value.js';");
    const cold = fixture.run();
    expectCold(cold);
    expect(cacheMetric(cold, 'vueModuleResolutions')).toBeGreaterThan(0);

    fixture.write(
      'vue/src/index.ts',
      "import { value } from './value.js'; export const other = value;",
    );
    const changed = fixture.run();
    expectCold(changed);
    expect(
      cacheMetric(changed, 'restoredVueModuleResolutions'),
    ).toBeGreaterThan(0);
    expect(cacheMetric(changed, 'vueModuleResolutions')).toBeGreaterThan(0);
    expect(cacheMetric(changed, 'vueModuleBackedQueries')).toBeGreaterThan(0);
    expect(cacheMetric(changed, 'vueQueries')).toBeLessThan(
      cacheMetric(cold, 'vueQueries'),
    );
    expect(changed.graph).toEqual(cold.graph);
    const members = () =>
      Object.values(fixture.snapshot().vueContexts).map(
        (context) => context.members,
      );
    const replayedMembers = members();
    expect(fixture.run({ force: true }).graph).toEqual(changed.graph);
    expect(replayedMembers).toEqual(members());

    const now = new Date();
    utimesSync(fixture.path('vue/tsconfig.json'), now, now);
    const touched = fixture.run();
    expectCold(touched);
    expect(cacheMetric(touched, 'restoredVueModuleResolutions')).toBe(0);
    expect(cacheMetric(touched, 'vueModuleBackedQueries')).toBe(0);
    expect(cacheMetric(touched, 'vueModuleResolutions')).toBeGreaterThan(0);
    expect(touched.graph).toEqual(changed.graph);
  });

  it('reruns Vue requests whose target moves to another Source Config', () => {
    const fixture = crossProjectFixture({ noLib: true });
    const entry = 'vue/provider/tsconfig.json';
    const first = 'vue/provider/tsconfig.first.json';
    const second = 'vue/provider/tsconfig.second.json';
    const { compilerOptions } = readJsonFile<{
      compilerOptions: Record<string, unknown>;
    }>(fixture.path(entry));
    const setOwner = (owner: 'first' | 'second') =>
      fixture.writeFiles({
        [first]: tsconfigJson(compilerOptions, {
          files: owner === 'first' ? ['first.ts', 'index.ts'] : ['first.ts'],
        }),
        [second]: tsconfigJson(
          { ...compilerOptions, outDir: 'dist-second' },
          {
            files:
              owner === 'second' ? ['second.ts', 'index.ts'] : ['second.ts'],
          },
        ),
      });
    fixture.writeFiles({
      'vue/provider/first.ts': 'export {};',
      'vue/provider/second.ts': 'export {};',
      [entry]: JSON.stringify({
        files: [],
        references: [
          { path: './tsconfig.first.json' },
          { path: './tsconfig.second.json' },
        ],
      }),
    });
    setOwner('first');
    const cold = fixture.run();
    expectCold(cold);
    expect(fixture.references(cold)).toEqual([fixture.provider(cold, first)]);
    setOwner('second');
    const changed = fixture.run();
    expectCold(changed);
    expect(cacheMetric(changed, 'vueModuleOwnerMisses')).toBeGreaterThan(0);
    expect(
      cacheMetric(changed, 'restoredVueModuleResolutions'),
    ).toBeGreaterThan(0);
    expect(fixture.references(changed)).toEqual([
      fixture.provider(changed, second),
    ]);
    expect(changed.graph).toEqual(fixture.run({ force: true }).graph);
  });

  it('restores distinct SFC-only compiler requests without creating a Program', () => {
    const fixture = createFixture();
    fixture.writeFiles({
      'limina.config.mjs':
        "export default {regions:{source:{include:['vue/**/*.vue','providers/**/*.ts']},checkers:{'vue-tsc':{include:['vue/tsconfig.json','providers/*/tsconfig.json']}}}};",
      'vue/tsconfig.json': tsconfigJson(
        {
          ...es2022BundlerOptions,
          jsx: 'react-jsx',
          jsxImportSource: '../providers/jsx',
          importHelpers: true,
          paths: { tslib: ['../providers/helper/index.ts'] },
        },
        { files: ['App.vue'] },
      ),
      'vue/App.vue': '<script lang="tsx">export const view = <div />;</script>',
      'providers/jsx/tsconfig.json': tsconfigJson(es2022BundlerOptions, {
        include: ['*.ts'],
      }),
      'providers/helper/tsconfig.json': tsconfigJson(es2022BundlerOptions, {
        include: ['*.ts'],
      }),
      'providers/jsx/jsx-runtime.ts':
        'export namespace JSX { export interface Element {} export interface IntrinsicElements { div: {} } } export const jsx = () => ({}); export const jsxs = jsx;',
      'providers/helper/index.ts': 'export const helper = 1;',
    });
    const cold = fixture.run();
    expectCold(cold);
    const targets = [
      fixture.provider(cold, 'providers/helper/tsconfig.json'),
      fixture.provider(cold, 'providers/jsx/tsconfig.json'),
    ].sort(compareCodeUnits);
    expect(fixture.references(cold)).toEqual(targets);
    fixture.expectRestoredReferences(targets);
    fixture.write(
      'vue/App.vue',
      '<script lang="tsx">export const view = <div id="changed" />;</script>',
    );
    const changed = fixture.run();
    expectCold(changed);
    expect(fixture.references(changed)).toEqual(targets);
    expectRestored(fixture.run());
  });

  it('requalifies a cached JS service reference when allowJs changes', () => {
    const fixture = createFixture();
    const options = { ...es2022BundlerOptions, noImplicitAny: false };
    fixture.writeFiles({
      'limina.config.mjs':
        "export default {regions:{source:{include:['vue/**/*.vue','vue/**/*.ts']},checkers:{'vue-tsc':{include:['vue/tsconfig.json','vue/provider/tsconfig.json']}}}};",
      'vue/a.ts':
        'import B from "./provider/B.vue"; export const component = B;',
      'vue/provider/B.vue':
        '<script lang="js">export const value = 1;</script>',
      'vue/provider/tsconfig.json': tsconfigJson(
        { ...options, allowJs: true },
        { files: ['B.vue'] },
      ),
    });
    for (const isJavaScriptAllowed of [false, true]) {
      fixture.write(
        'vue/tsconfig.json',
        tsconfigJson(
          { ...options, allowJs: isJavaScriptAllowed },
          { files: ['a.ts'] },
        ),
      );
      const rebuilt = fixture.run();
      expectCold(rebuilt);
      const expected = isJavaScriptAllowed ? [fixture.provider(rebuilt)] : [];
      expect(fixture.references(rebuilt)).toEqual(expected);
      fixture.expectRestoredReferences(expected);
    }
  });

  it.each(['appears', 'disappears'] as const)(
    'recomputes a configured Vue consumer’s reference when its target %s across processes',
    (change) => {
      const fixture = createFixture();
      fixture.writeFiles({
        'limina.config.mjs':
          "export default {regions:{source:{include:['vue/**/*.vue','vue/**/*.ts']},checkers:{auto:{}}}};",
        'vue/tsconfig.json': tsconfigJson(compositeDistributionOptions, {
          files: ['a.ts'],
          vueCompilerOptions: {},
        }),
        'vue/a.ts':
          'import Button from "./provider/Button.vue"; export const component = Button;',
        'vue/provider/tsconfig.json': tsconfigJson(
          compositeDistributionOptions,
          { include: ['*.vue'] },
        ),
        'vue/provider/Anchor.vue':
          '<script setup lang="ts">const value = 1;</script>',
      });
      const dependencies = (run: VueCacheRun) =>
        fixture
          .references(run)
          .filter((target) => target === fixture.provider(run));
      const addTarget = () =>
        fixture.write(
          'vue/provider/Button.vue',
          '<script setup lang="ts">const label = "hello";</script>',
        );
      if (change === 'disappears') addTarget();
      const cold = fixture.run();
      expect(cold.passed).toBe(true);
      expect(dependencies(cold)).toHaveLength(change === 'appears' ? 0 : 1);
      if (change === 'appears') addTarget();
      else rmSync(fixture.path('vue/provider/Button.vue'));
      const changed = fixture.run();
      expect(changed.passed).toBe(true);
      expectCold(changed);
      expect(dependencies(changed)).toHaveLength(change === 'appears' ? 1 : 0);
    },
  );

  it('invalidates producer facts from the previous analysis adapter', () => {
    const fixture = crossProjectFixture({ noLib: true });
    expectCold(fixture.run());
    const snapshot = fixture.snapshot();
    snapshot.header.implementation = 'checker-declaration-supplements-v29';
    fixture.writeSnapshot(snapshot);
    const rebuilt = fixture.run();
    expectCold(rebuilt);
    expect(cacheMetric(rebuilt, 'semanticPrograms')).toBeGreaterThan(0);
    expect(cacheMetric(rebuilt, 'restoredVueContexts')).toBe(0);
    expectRestored(fixture.run());
  });

  it('revalidates delegated declaration contexts after hot restoration and revokes an edited owner', () => {
    const fixture = crossProjectFixture();
    fixture.writeFiles({
      'vue/provider/api.d.ts': 'export type { shared } from "./index.js";',
      'vue/provider/tsconfig.json': tsconfigJson(compositeDistributionOptions, {
        files: ['api.d.ts', 'index.ts'],
      }),
      'vue/src/Widget.vue':
        '<script setup lang="ts">import type { shared } from "../provider/api"; let value: typeof shared;</script>',
    });
    expect(fixture.run().passed).toBe(true);
    const warm = fixture.run();
    expectRestored(warm);
    expect(
      warm.events.some(
        (event) => event.name === 'declaration-candidate' && event.count > 0,
      ),
    ).toBe(true);
    expect(warm.declarationAdapters.length).toBeGreaterThan(0);
    expect(new Set(warm.declarationAdapters)).toEqual(
      new Set(['vue-cli-declaration-candidate-v1']),
    );
    fixture.write(
      'vue/provider/api.d.ts',
      'export declare const shared: number;',
    );
    expectCold(fixture.run());
  });

  it('restores cross-project Vue declaration references and removes them after the last import changes', () => {
    const fixture = crossProjectFixture({ noLib: true });
    const cold = fixture.run();
    expectCold(cold);
    const expected = [fixture.provider(cold)];
    expect(fixture.references(cold)).toEqual(expected);
    expect(cacheMetric(cold, 'collectionReplayHits')).toBeGreaterThan(0);
    const warm = fixture.expectRestoredReferences(expected);
    expect(warm.graph).toEqual(cold.graph);
    fixture.write('vue/src/Widget.vue', '<template>local</template>');
    const changed = fixture.run();
    expectCold(changed);
    expect(fixture.references(changed)).toEqual([]);
    fixture.expectRestoredReferences([]);
  });

  it.each(['workspace changes', 'materialized roots disagree'] as const)(
    'rechecks roots selected before Vue build ownership when %s',
    (change) => {
      const fixture = createFixture();
      fixture.writeFiles({
        'limina.config.mjs':
          "export default {regions:{source:{include:['native/src/**/*.ts','vue/src/**/*.{ts,vue}']},checkers:{auto:{}}}};",
        'native/src/index.ts':
          'export { value } from "../../vue/src/value.js";',
        'native/src/Widget.vue': '<template>Independent</template>',
        'native/tsconfig.json': tsconfigJson(
          { ...bundlerOptions, noLib: true },
          { include: ['src/**/*', 'src/**/*.astro', 'src/**/*.svelte'] },
        ),
      });
      fixture.updateJson('vue/tsconfig.json', (config) => ({
        ...config,
        vueCompilerOptions: {},
      }));
      const declaration = fixture.path(
        '.limina/tsconfig/checkers/vue-tsc/projects/native/tsconfig.dts.json',
      );
      const toDeclarationRelative = (source: string) =>
        toPortableRelativePath(path.dirname(declaration), fixture.path(source));
      const expectRoots = (roots: string[]) =>
        expect(readJsonFile(declaration)).toMatchObject({
          files: roots.map(toDeclarationRelative),
          include: [],
          references: [{ path: '../vue/tsconfig.dts.json' }],
        });

      const cold = fixture.run();
      expect(cold.passed).toBe(true);
      expectCold(cold);
      expectRoots(['native/src/index.ts']);
      rmSync(fixture.path('.limina/tsconfig'), {
        force: true,
        recursive: true,
      });
      const warm = fixture.run();
      expectRestored(warm);
      expect(warm.graph).toEqual(cold.graph);
      expectRoots(['native/src/index.ts']);

      if (change === 'workspace changes') {
        fixture.write('native/src/extra.ts', 'export const extra = 1;');
      } else {
        const generated = readJsonFile(declaration);
        writeFileSync(
          declaration,
          JSON.stringify({
            ...generated,
            files: ['native/src/Widget.vue', 'native/src/index.ts'].map(
              toDeclarationRelative,
            ),
          }),
        );
      }

      const rebuilt = fixture.run();
      expect(rebuilt.passed).toBe(true);
      expect(cacheMetric(rebuilt, 'graphBuilds')).toBeGreaterThan(0);
      expectRoots(
        change === 'workspace changes'
          ? ['native/src/extra.ts', 'native/src/index.ts']
          : ['native/src/index.ts'],
      );
    },
  );

  it.each([false, true])(
    'recomputes erased generated Vue references (erase roots=%s)',
    (eraseRoots) => {
      const fixture = crossProjectFixture({ noLib: true });
      const cold = fixture.run();
      expectCold(cold);
      const expected = [fixture.provider(cold)];
      expect(fixture.references(cold)).toEqual(expected);
      const declaration = fixture.path(
        cold.graph.manifest.checkers['vue-tsc']!.sourceToDts[
          'vue/tsconfig.json'
        ]!,
      );
      const original = readFileSync(declaration, 'utf8');
      const config = JSON.parse(original);
      config.references = [];
      if (eraseRoots) config.files = [];
      writeFileSync(declaration, JSON.stringify(config));

      const rebuilt = fixture.expectRestoredReferences(expected);
      expect(rebuilt.graph).toEqual(cold.graph);
      expect(readFileSync(declaration, 'utf8')).toBe(original);
    },
  );

  it('binds restored declaration inputs before Vue execution', () => {
    const fixture = createFixture({ noLib: true });
    fixture.writeFiles({
      'vue/dist/input.d.ts': 'export declare const value:number;',
      'vue/src/index.ts':
        'import {value} from "../dist/input.js"; export const result:number=value;',
    });
    expectCold(fixture.run());
    expectExecutionDriftRejected(
      fixture.run({
        executionDrift: {
          path: fixture.path('vue/dist/input.d.ts'),
          content: 'export declare const value:string;',
        },
      }),
    );
  });

  it('rejects changed source bytes during restored Vue execution with equal mtime and compiler text', () => {
    const fixture = createFixture({ noLib: true });
    const file = fixture.path('vue/src/index.ts');
    const text = `${readFileSync(file, 'utf8')}\n// `;
    writeFileSync(
      file,
      Buffer.concat([Buffer.from(text), Buffer.from([0x80])]),
    );
    utimesSync(file, 1000, 1000);
    expect(fixture.run().passed).toBe(true);
    expectExecutionDriftRejected(
      fixture.run({
        executionDrift: {
          path: file,
          content: `${text}\u{FFFD}`,
          restoreMtime: true,
        },
      }),
    );
  });

  it('rebinds restored Vue runtime identities and materializes missing artifacts', () => {
    const fixture = createFixture();
    const cold = fixture.run();
    expectCold(cold);
    expect(cold.diagnostics).toEqual(
      expect.arrayContaining([expect.stringContaining('./theme.css')]),
    );
    expect(cold.passed).toBe(true);
    const before = readFileSync(fixture.snapshotFile(), 'utf8');
    const warm = fixture.run();
    expectRestored(warm);
    expect(warm.graph).toEqual(cold.graph);
    expect(readFileSync(fixture.snapshotFile(), 'utf8')).toBe(before);
    const config = fixture.path(cold.graph.manifest.checkers['vue-tsc']!.entry);
    const original = readFileSync(config);
    rmSync(fixture.path('.limina/tsconfig'), { recursive: true });

    const refreshed = fixture.run({ refresh: true });
    expectUnaffectedVueRestored(refreshed);
    expect(graphMeaning(refreshed.graph)).toEqual(graphMeaning(cold.graph));
    expect(cacheMetric(refreshed, 'graphBuilds')).toBe(2);
    expect(readFileSync(config)).toEqual(original);
    expect(refreshed.identities.length).toBeGreaterThan(0);
    expect(
      refreshed.identities.every(
        (identity) => identity.generation > 0 && identity.hasRuntime,
      ),
    ).toBe(true);
  });

  function outputTargetFixture() {
    const fixture = createFixture({ noLib: true });
    const config = fixture.updateJson<{
      liminaOptions?: {
        outputs: { target: string; rootDir: string; outDir: string };
      };
    }>('vue/tsconfig.json', (current) => {
      current.liminaOptions = {
        outputs: { target: 'ES2020', rootDir: 'src', outDir: 'build' },
      };
    });
    return { fixture, config };
  }

  it('restores distinct Vue output target contexts after generated artifacts are removed', () => {
    const { fixture } = outputTargetFixture();
    expectCold(fixture.run());
    const { projected } = fixture.contexts();
    expect(projected).toHaveLength(1);
    rmSync(fixture.path('.limina/tsconfig'), { recursive: true, force: true });
    expectRestored(fixture.run());
    expect(projected[0]!.project.sourceConfigPath).toBe(
      fixture.path('vue/tsconfig.json'),
    );
  });

  it('invalidates a changed Vue output target and restores its replacement', () => {
    const { fixture, config } = outputTargetFixture();
    expectCold(fixture.run());
    config.liminaOptions!.outputs.target = 'ES2023';
    fixture.write('vue/tsconfig.json', JSON.stringify(config));
    expectCold(fixture.run());
    expectRestored(fixture.run());
  });

  it.each(['source-context', 'missing-query', 'generated-options'] as const)(
    'rebuilds the current Vue output config after %s corruption',
    (corruption) => {
      const { fixture } = outputTargetFixture();
      const cold = fixture.run();
      expectCold(cold);
      expect(cold.outputConfigs).toHaveLength(1);
      const [file] = cold.outputConfigs;
      const content = readFileSync(file!, 'utf8');
      expect(JSON.parse(content).compilerOptions.target.toLowerCase()).toBe(
        'es2020',
      );
      if (corruption === 'generated-options') {
        const config = JSON.parse(content);
        config.compilerOptions.target = 'ES2023';
        writeFileSync(file!, JSON.stringify(config));
      } else {
        const snapshot = fixture.snapshot();
        const { source, projected } = fixture.contexts(snapshot);
        const output = projected[0];
        expect(source).toBeDefined();
        expect(output).toBeDefined();
        if (corruption === 'source-context')
          output!.identity = source!.identity;
        else {
          const query = output!.queryIds.find(
            (id) => output!.queries[id]?.kind === 'request-inventory',
          );
          expect(query).toBeDefined();
          delete output!.queries[query!];
        }
        fixture.writeSnapshot(snapshot);
      }
      const repaired = fixture.run();
      if (corruption === 'generated-options') expectRestored(repaired);
      else expectCold(repaired);
      expect(repaired.passed).toBe(true);
      expect(readFileSync(file!, 'utf8')).toBe(content);
      expectRestored(fixture.run());
    },
  );
});
