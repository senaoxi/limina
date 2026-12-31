import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVueProjectSemanticIdentity } from '../checker/vue-semantic-identity';
import { AnalysisInputDriftError } from '../core/analysis-cache/contracts';
import { NativeAnalysisCache } from '../core/analysis-cache/native-cache';
import type { VueQueryResults } from '../core/analysis-cache/vue-contracts';
import {
  encodeCompilerSourceSyntax,
  vueResolutionRequest,
} from '../core/analysis-cache/vue-graph-facts';
import * as vueIdentity from '../core/analysis-cache/vue-identity';
import * as vueSchema from '../core/analysis-cache/vue-schema';
import type { ImportRecord } from '../core/import-analysis/records';
import { VueSemanticContextManager } from '../core/vue-semantic/context-manager';
import { createVueCacheFixture } from './helpers/vue-analysis-cache';

const fixtures: ReturnType<typeof createVueCacheFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});
function fixture() {
  const f = createVueCacheFixture();
  fixtures.push(f);
  const { identity } = createVueProjectSemanticIdentity({
    configPath: f.path('vue/tsconfig.json'),
    projectRootDir: f.rootDir,
  });
  const cache = new NativeAnalysisCache('fixture', undefined, 'fixture-config');
  return { ...f, identity, cache };
}

describe('Vue query reuse within an analysis invocation', () => {
  it('isolates collected and returned data and stops reusing after domain invalidation', () => {
    const f = fixture();
    const evidence: VueQueryResults['support-inputs'] = [
      { filePath: f.path('vue/src/index.ts'), records: [] },
    ];
    const collect = vi.fn(() => evidence);
    const query = {
      identity: f.identity,
      kind: 'support-inputs' as const,
      request: [],
      collect,
    };
    const expected = structuredClone(evidence);
    expect(f.cache.vue.query(query)).toEqual(expected);
    const decode = vi.spyOn(vueSchema, 'decodeVueQuery');
    const identity = vi.spyOn(vueIdentity, 'vueContextId');
    evidence[0]!.filePath = f.path('vue/src/changed.ts');
    const restored = f.cache.vue.query(query);
    expect(restored).toEqual(expected);
    restored![0]!.filePath = f.path('vue/src/other.ts');
    expect(f.cache.vue.query(query)).toEqual(expected);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(identity).not.toHaveBeenCalled();
    expect(f.cache.metrics.vueQueryHits).toBe(2);
    f.cache.inputs.invalidateToolchain(f.identity.configPath);
    expect(f.cache.vue.query(query)).toEqual(evidence);
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it.each([
    'source config invalidation',
    'live query capture',
    'manager disposal',
  ] as const)(
    'isolates support records and revokes retained Vue graph handles after %s',
    (reason) => {
      const f = fixture();
      const file = f.path('vue/src/index.ts');
      const record: ImportRecord = {
        domain: 'typescript',
        filePath: file,
        kind: 'static',
        line: 1,
        locator: { occurrence: 0, sourceStart: 22, sourceEnd: 34 },
        specifier: './value.js',
      };
      f.cache.vue.query({
        kind: 'support-inputs',
        request: [],
        identity: f.identity,
        collect: () => [{ filePath: file, records: [record] }],
      });
      f.cache.vue.query({
        kind: 'compiler-source',
        request: [file],
        identity: f.identity,
        collect: () => [record],
      });
      f.cache.vue.query({
        kind: 'resolution',
        request: vueResolutionRequest(record),
        identity: f.identity,
        collect: () => ({
          framework: 'vue',
          provenance: 'compiler-request',
          resolutionMode: 'import',
          semanticSpecifier: record.specifier,
          sourceRecord: record,
          target: null,
        }),
      });
      const next = new NativeAnalysisCache('fixture', f.cache.snapshot(), {
        configVersion: 'fixture-config',
        liveConfigTimes: f.cache.inputs.configTimes(),
      });
      const manager = new VueSemanticContextManager(undefined, next);
      const graph = manager.graphFacts(f.identity)!;
      const support = graph.support()!;
      expect(graph.source(file)).toEqual([record]);
      expect(graph.occurrence(record)?.resolution.sourceRecord).toEqual(record);
      expect(support.has(file)).toBe(true);
      const first = support.get(file)!;
      expect(first).toEqual([record]);
      first[0]!.specifier = './changed.js';
      expect(support.get(file)).toEqual([record]);
      if (reason === 'manager disposal') {
        const second = new VueSemanticContextManager(undefined, next);
        const active = second.graphFacts(f.identity)!.support()!;
        manager.dispose();
        expect(active.get(file)).toEqual([record]);
        second.dispose();
      } else if (reason === 'live query capture') {
        next.vue.query({
          kind: 'runtime-resolution',
          request: './new-query',
          identity: f.identity,
          collect: () => ({ resolutionMode: 'import' as const, target: null }),
        });
      } else {
        next.invalidateSourceConfig(f.identity.configPath);
      }
      expect(graph.source(file)).toBeUndefined();
      expect(graph.occurrence(record)).toBeUndefined();
      expect(graph.support()).toBeUndefined();
      expect(support.has(file)).toBe(false);
      expect(support.get(file)).toBeUndefined();
      manager.dispose();
    },
  );

  it('keeps distinct physical identities separate even with the same query request', () => {
    const f = fixture();
    const query = { kind: 'runtime-resolution' as const, request: 'theme.css' };
    f.cache.vue.query({
      ...query,
      identity: f.identity,
      collect: () => ({ resolutionMode: 'import' as const, target: null }),
    });
    const changed = {
      ...f.identity,
      options: { ...f.identity.options, paths: { '*': ['./other/*'] } },
    };
    const result: VueQueryResults['runtime-resolution'] = {
      resolutionMode: 'import',
      target: {
        resolvedFileName: f.path('vue/src/value.ts'),
        resolvedBy: 'typescript',
        isExternalLibraryImport: false,
      },
    };
    const collect = vi.fn(() => result);
    expect(f.cache.vue.query({ ...query, identity: changed, collect })).toEqual(
      result,
    );
    expect(collect).toHaveBeenCalledTimes(1);
    expect(f.cache.metrics.vueQueryHits ?? 0).toBe(0);
  });

  it.each([
    'options',
    'vue-options',
    'profiles',
    'overlay',
    'generation',
  ] as const)(
    'rejects %s identity drift before capturing memoized data',
    (input) => {
      const f = fixture();
      f.cache.vue.query({
        identity: f.identity,
        kind: 'runtime-resolution',
        request: 'theme.css',
        collect: () => ({ resolutionMode: 'import' as const, target: null }),
      });
      switch (input) {
        case 'options': {
          f.identity.options.paths = { '*': ['./other/*'] };
          break;
        }
        case 'vue-options': {
          (f.identity.vueOptions as Record<string, unknown>).strictTemplates =
            true;
          break;
        }
        case 'profiles': {
          f.identity.profilesByFileName = new Map();
          break;
        }
        case 'overlay': {
          f.identity.virtualFiles = new Map([
            [f.path('virtual.ts'), 'export {};'],
          ]);
          break;
        }
        case 'generation': {
          f.identity.generation += 1;
          break;
        }
      }
      expect(() => f.cache.snapshot()).toThrow(AnalysisInputDriftError);
    },
  );

  it('reuses compiler-source resolutions and syntax overrides for runtime-source queries across snapshots', () => {
    const f = fixture();
    const file = f.path('vue/src/index.ts');
    const compilerRecord: ImportRecord = {
      domain: 'typescript',
      filePath: file,
      kind: 'static',
      line: 1,
      locator: { occurrence: 0, sourceStart: 24, sourceEnd: 36 },
      specifier: './value.js',
      compilerRequest: {
        contextConfig: f.identity.configPath,
        fileName: file,
        role: 'import',
        mode: 99,
        occurrence: 0,
        start: 24,
        end: 36,
      },
    };
    const runtimeTypeImport: ImportRecord = {
      domain: 'typescript',
      filePath: file,
      kind: 'import-type',
      line: 1,
      locator: { occurrence: 0, sourceStart: 24, sourceEnd: 36 },
      specifier: './value.js',
    };
    f.cache.vue.query({
      kind: 'compiler-source',
      request: [file],
      identity: f.identity,
      collect: () => [compilerRecord],
    });
    f.cache.vue.query({
      kind: 'resolution',
      request: vueResolutionRequest(compilerRecord),
      identity: f.identity,
      collect: () => ({
        framework: 'vue',
        provenance: 'compiler-request',
        resolutionMode: '99',
        semanticSpecifier: './value.js',
        sourceRecord: compilerRecord,
        target: {
          isExternalLibraryImport: false,
          resolvedBy: 'typescript',
          resolvedFileName: f.path('vue/src/value.ts'),
        },
      }),
    });
    const encodedSyntax = encodeCompilerSourceSyntax(
      [compilerRecord],
      [runtimeTypeImport],
    );
    expect(encodedSyntax).toEqual({
      mode: 'compiler-source',
      overrides: [[0, 'import-type', 0]],
    });
    f.cache.vue.query({
      kind: 'runtime-source-syntax',
      request: [file],
      identity: f.identity,
      collect: () => encodedSyntax,
    });
    f.cache.vue.query({
      kind: 'runtime-resolution',
      request: vueResolutionRequest({
        domain: 'typescript',
        filePath: file,
        kind: 'commonjs',
        line: 2,
        locator: { occurrence: 0, sourceStart: 50, sourceEnd: 62 },
        specifier: './value.js',
      }),
      identity: f.identity,
      collect: () => ({
        resolutionMode: 'require',
        target: {
          isExternalLibraryImport: false,
          resolvedBy: 'typescript',
          resolvedFileName: f.path('vue/src/value.ts'),
        },
      }),
    });

    const next = new NativeAnalysisCache('fixture', f.cache.snapshot(), {
      configVersion: 'fixture-config',
      liveConfigTimes: f.cache.inputs.configTimes(),
    });
    const manager = new VueSemanticContextManager(undefined, next);
    try {
      const graph = manager.graphFacts(f.identity)!;
      expect(graph.runtimeSource(file)).toEqual([runtimeTypeImport]);
      const projected = graph.runtimeOccurrence(runtimeTypeImport);
      expect(projected?.resolution.target?.resolvedFileName).toBe(
        f.path('vue/src/value.ts'),
      );
      expect(
        manager.readExistingCompilerResolution(f.identity, runtimeTypeImport)
          ?.provenance,
      ).toBe('direct-source');

      const runtimeCollect = vi.fn(
        (): VueQueryResults['runtime-resolution'] | undefined => {
          throw new Error('unexpected runtime-resolution collect');
        },
      );
      const restoredRuntime = manager.query({
        identity: f.identity,
        kind: 'runtime-resolution',
        request: vueResolutionRequest({
          domain: 'typescript',
          filePath: file,
          kind: 'commonjs',
          line: 2,
          locator: { occurrence: 0, sourceStart: 50, sourceEnd: 62 },
          specifier: './value.js',
        }),
        collect: runtimeCollect,
      });
      expect(runtimeCollect).not.toHaveBeenCalled();
      expect(restoredRuntime?.resolutionMode).toBe('require');
      expect(restoredRuntime?.target?.resolvedFileName).toBe(
        f.path('vue/src/value.ts'),
      );
    } finally {
      manager.dispose();
    }
  });
});
