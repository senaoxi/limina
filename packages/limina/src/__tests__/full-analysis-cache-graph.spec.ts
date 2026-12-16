import { compareCodeUnits } from '#utils/collections';
import { normalizeAbsolutePath } from '#utils/path';
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AnalysisProfile } from '../application/analysis/observability';
import type { GeneratedTsconfigGraphManifest } from '../core/build-graph/manifest-types';
import { readStoredAnalysisSnapshot } from './helpers/analysis-snapshot';
import {
  conditionalProviders,
  conditionalReferenceFiles,
  type ConditionalReferenceMode,
  expectConditionalReferenceEdges,
} from './helpers/conditional-reference-fixture';
import {
  cacheCount,
  cleanupFullCacheRoots,
  cleanupFullCacheRunner,
  expectRestoredFacts,
  expectWarmRestored,
  expectZeroSemanticProgramsEvent,
  fixture,
  type FullCacheFixture,
  prepareFullCacheRunner,
  type ProfiledGraphRunResult,
} from './helpers/full-analysis-cache';
import { graphMeaning } from './helpers/native-meaning';

beforeAll(async () => {
  await prepareFullCacheRunner('full-cache-graph');
});

afterAll(() => {
  cleanupFullCacheRunner();
});

afterEach(() => {
  cleanupFullCacheRoots();
});

describe('persistent Native conditional self-references', () => {
  const consumerAdoption = expect.objectContaining({
    layer: 'native-context',
    stage: 'adoption',
    outcome: 'adopted',
    origin: 'prior-disk',
    subject: 'app/tsconfig.json',
  });

  function expectMaterializedReferences(
    workspace: FullCacheFixture,
    modes: readonly ConditionalReferenceMode[],
  ): void {
    const manifest = workspace.readJson<GeneratedTsconfigGraphManifest>(
      '.limina/manifest.json',
    );
    const mapping = manifest.checkers.tsc!.sourceToDts;
    const references = (source: string) => {
      const config = workspace.file(mapping[source]!);
      const parsed = ts.getParsedCommandLineOfConfigFile(
        config,
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(
              ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
            );
          },
        },
      )!;
      expect(parsed.errors).toEqual([]);
      return (parsed.projectReferences ?? [])
        .map(({ path: referencePath }) => normalizeAbsolutePath(referencePath))
        .sort(compareCodeUnits);
    };
    expect(references('app/tsconfig.json')).toEqual(
      modes
        .map((mode) =>
          workspace.file(mapping[conditionalProviders[mode].config]!),
        )
        .sort(compareCodeUnits),
    );
    for (const { config } of Object.values(conditionalProviders)) {
      expect(references(config)).toEqual([]);
    }
  }

  it('restores both conditional self-reference occurrences to erased generated configs', () => {
    const modes = ['require', 'import'] as const;
    const workspace = fixture(conditionalReferenceFiles(modes));
    const cold = workspace.profileGraph({ materialize: true });
    expectConditionalReferenceEdges(cold.graph.edges, workspace.file, modes);
    expectMaterializedReferences(workspace, modes);

    expect(statSync(workspace.store().path).isFile()).toBe(true);
    rmSync(workspace.file('.limina/tsconfig'), { recursive: true });
    rmSync(workspace.file('.limina/manifest.json'));

    const warm = workspace.profileGraph({ materialize: true });
    expect(warm.profile.decisions).toContainEqual(consumerAdoption);
    expectZeroSemanticProgramsEvent(warm);
    expectConditionalReferenceEdges(warm.graph.edges, workspace.file, modes);
    expectMaterializedReferences(workspace, modes);
  });

  it('rebuilds a consumer when its conditional self-reference switches resolution mode', () => {
    const workspace = fixture(conditionalReferenceFiles(['require']));
    const cold = workspace.profileGraph({ materialize: true });
    expectConditionalReferenceEdges(cold.graph.edges, workspace.file, [
      'require',
    ]);
    expectMaterializedReferences(workspace, ['require']);

    workspace.write(
      'app/index.ts',
      conditionalReferenceFiles(['import'])['app/index.ts']!,
    );
    const changed = workspace.profileGraph({ materialize: true });
    expect(changed.profile.decisions).not.toContainEqual(consumerAdoption);
    expect(changed.events).toContainEqual(
      expect.objectContaining({
        name: 'analysis-cache',
        kind: 'context-rebuilt',
        provider: 'typescript',
        context: workspace.file('app/tsconfig.json'),
      }),
    );
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expectConditionalReferenceEdges(changed.graph.edges, workspace.file, [
      'import',
    ]);
    expectMaterializedReferences(workspace, ['import']);
  });
});

it('stops at a linked declaration outside the regions and expands its in-region replacement', () => {
  const workspace = fixture();
  const dependency = fixture();
  const declarations = {
    'vendor/index.d.ts': "export type { V } from './detail.js';",
    'vendor/detail.d.ts': 'export type V = number;',
  };
  dependency.writeFiles(declarations);
  workspace.writeFiles({
    ...declarations,
    'src/a.ts': "export type { V } from 'vendor';",
  });
  mkdirSync(workspace.file('node_modules'), { recursive: true });
  const link = workspace.file('node_modules/vendor');
  symlinkSync(dependency.file('vendor'), link, 'junction');
  const targets = () =>
    Object.values(workspace.readSnapshot().contexts)
      .flatMap((context) => context.native?.snapshot.resolutions ?? [])
      .map((resolution) => resolution.target?.lexicalPath);
  const cold = workspace.runCache();
  expect(targets()).toContain(dependency.file('vendor/index.d.ts'));
  const snapshots = Object.values(workspace.readSnapshot().contexts).flatMap(
    (context) => context.native?.snapshot ?? [],
  );
  const external = snapshots
    .flatMap((snapshot) => snapshot.resolutions)
    .find(
      (resolution) =>
        resolution.target?.lexicalPath === dependency.file('vendor/index.d.ts'),
    );
  expect(external?.compilerLoad).toBe('attempted');
  expect(snapshots.flatMap((snapshot) => snapshot.completeness)).toContainEqual(
    expect.objectContaining({
      entryId: external?.requestId,
      state: 'proven-stop',
      stopReason: 'outside-declaration-region',
    }),
  );
  expect(targets()).not.toContain(dependency.file('vendor/detail.d.ts'));
  dependency.write('vendor/detail.d.ts', 'export type V = string;');
  expectWarmRestored(workspace, cold.graph);
  rmSync(link);
  symlinkSync(workspace.file('vendor'), link, 'junction');
  workspace.runCache();
  expect(targets()).toContain(workspace.file('vendor/detail.d.ts'));
});

function nestedPackageFixture() {
  const workspace = fixture();
  rmSync(workspace.file('package-lock.json'));
  workspace.writeFiles({
    'limina.config.mjs':
      'export default {regions:{scope:{extendNestedPackageScopes:true},checkers:{tsc:{include:["**/tsconfig.json"]}}}};',
    'src/inner/index.ts': 'export const inner = 1;',
  });
  const seed = workspace.runCache();
  const options = { module: 'NodeNext', noLib: true, types: [] };
  function addNestedProject() {
    workspace.write('src/inner/package.json', '{}');
    workspace.writeJson('tsconfig.json', {
      compilerOptions: options,
      files: ['src/a.ts', 'src/value.d.ts'],
    });
    workspace.writeJson('src/inner/tsconfig.json', {
      compilerOptions: options,
      files: ['index.ts'],
    });
    return workspace.profileGraph();
  }
  return { workspace, seed, addNestedProject, options };
}

function expectPackageScopeInvalidations(profile: AnalysisProfile): void {
  const invalidations = profile.decisions
    .filter(
      (decision) =>
        decision.layer === 'package-scope' &&
        decision.stage === 'admission' &&
        decision.outcome === 'rejected',
    )
    .map(({ subject, causes }) => [subject, causes?.[0].code]);
  expect(invalidations).toEqual(
    expect.arrayContaining([
      ['tsconfig.json', 'package-scope-containing-boundary-changed'],
      ['src/inner/tsconfig.json', 'package-scope-binding-changed'],
    ]),
  );
}

it('rejects restored source roots that cross a new package boundary', () => {
  const { workspace } = nestedPackageFixture();
  expectRestoredFacts(workspace.runCache());
  const expectUnchangedStore = workspace.captureStore();
  workspace.write('src/inner/package.json', '{}');
  expect(() => workspace.runCache()).toThrow(
    /crosses its nearest package.json scope/u,
  );
  expectUnchangedStore();
});

it('revalidates the containing scope when a manifest shadows a source subtree', () => {
  const { workspace, addNestedProject } = nestedPackageFixture();
  const warm = addNestedProject();
  expectPackageScopeInvalidations(warm.profile);
  const cold = workspace.runCache({ cache: false });
  expect(graphMeaning(warm.graph)).toEqual(graphMeaning(cold.graph));
  const bindings = workspace.readSnapshot().header.packageScopes;
  expect(bindings.configs[workspace.file('src/inner/tsconfig.json')]).toEqual({
    role: 'source',
    scope: workspace.file('src/inner/package.json'),
  });
  const innerProject = warm.profile.projects.find(
    (project) => project.path === 'src/inner/tsconfig.json',
  );
  expect(innerProject).toBeDefined();
  for (const event of [
    'configs-scanned',
    'configs-bound',
    'configs-invalidated',
  ])
    expect(warm.profile.metrics).toContainEqual({
      key: `cache.package-scope.${event}`,
      scope: ['project', innerProject?.id],
      value: 1,
      kind: 'counter',
      unit: 'items',
    });
});

it('revalidates the containing scope when a manifest releases a source subtree', () => {
  const { workspace, seed, addNestedProject, options } = nestedPackageFixture();
  addNestedProject();
  rmSync(workspace.file('src/inner/package.json'));
  rmSync(workspace.file('src/inner/tsconfig.json'));
  workspace.writeJson('tsconfig.json', {
    compilerOptions: options,
    include: ['src/**/*'],
  });
  const reflow = workspace.profileGraph();
  expectPackageScopeInvalidations(reflow.profile);
  expect(reflow.profile.projects.map(({ path: p }) => p)).not.toContain(
    'src/inner/tsconfig.json',
  );
  expect(reflow.graph.edges).toEqual(seed.graph.edges);
  const clean = workspace.runCache({ cache: false });
  expect(graphMeaning(reflow.graph)).toEqual(graphMeaning(clean.graph));
  expect(
    workspace.readSnapshot().header.packageScopes.manifests[
      workspace.file('src/inner/package.json')
    ],
  ).toBeUndefined();
});

function solutionRetirementFixture() {
  const workspace = fixture();
  const leaf = 'retired/tsconfig.leaf.json';
  const active = 'active/tsconfig.leaf.json';
  const compilerOptions = { noLib: true, types: [], module: 'NodeNext' };
  const setActive = (base?: string) =>
    workspace.writeJson(active, {
      ...(base !== undefined && { extends: `../${base}` }),
      compilerOptions,
      files: ['entry.ts', 'value.ts'],
    });
  const setLeaf = (isStrict: boolean) =>
    workspace.writeJson(leaf, {
      compilerOptions: { ...compilerOptions, strict: isStrict },
      files: ['value.ts'],
    });
  setLeaf(false);
  workspace.writeFiles({
    'retired/value.ts': 'export const retired = 1;',
    'active/value.ts': 'export const active = 1;',
    'active/entry.ts': 'export { active } from "./value.js";',
  });
  return {
    ...workspace,
    active,
    leaf,
    setActive,
    setLeaf,
    store: workspace.store(),
  };
}

describe('retirement of graph config inputs', () => {
  it.each(['solution leaf', 'extends ancestor'] as const)(
    'reuses analysis facts when an unconsumed %s changes',
    (kind) => {
      const workspace = solutionRetirementFixture();
      const ancestor = '00-config/base.json';
      const retiredPath = kind === 'solution leaf' ? workspace.leaf : ancestor;
      const setAncestor = (isStrict: boolean) =>
        workspace.writeJson(ancestor, {
          compilerOptions: { strict: isStrict },
        });
      setAncestor(false);
      workspace.setActive(kind === 'extends ancestor' ? ancestor : undefined);
      workspace.writeSolution(
        kind === 'solution leaf'
          ? [workspace.active, workspace.leaf]
          : [workspace.active],
      );
      workspace.runCache();
      const cold = readStoredAnalysisSnapshot(workspace.store.path);
      const receipt = JSON.stringify([
        'physical',
        'config-mtime',
        workspace.file(retiredPath),
      ]);
      expect(cold.inputs[receipt]).toBeDefined();

      if (kind === 'solution leaf') workspace.writeSolution([workspace.active]);
      else workspace.setActive();
      const current = workspace.runCache();
      const index = readFileSync(workspace.store.path);
      const stored = readStoredAnalysisSnapshot(workspace.store.path);

      if (kind === 'solution leaf') workspace.setLeaf(true);
      else setAncestor(true);
      const restored = workspace.runCache();
      expectRestoredFacts(restored);
      expect(cacheCount(restored, 'semanticPrograms')).toBe(0);
      expect(cacheCount(restored, 'resolverCalls')).toBe(0);
      expect(
        restored.events.find(
          ({ kind: eventKind }) => eventKind === 'resolvedConfigParses',
        )?.count,
      ).toBeLessThanOrEqual(2);
      expect(graphMeaning(restored.graph)).toEqual(graphMeaning(current.graph));
      expect(readFileSync(workspace.store.path)).toEqual(index);
      expect(stored.inputs[receipt]).toBeUndefined();
    },
  );

  it('keeps a retired leaf live through extends and resolves its ownership when it re-enters the solution', () => {
    const workspace = solutionRetirementFixture();
    workspace.setActive(workspace.leaf);
    workspace.writeSolution([workspace.active, workspace.leaf]);
    const cold = workspace.runCache();
    expect(cacheCount(cold, 'resolverCalls')).toBeGreaterThan(0);

    workspace.writeSolution([workspace.active]);
    const retired = workspace.runCache();
    expect(cacheCount(retired, 'resolverCalls')).toBe(0);

    workspace.setLeaf(true);
    const changed = workspace.runCache();
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'graphBuilds', count: 1 }),
    );
    expect(changed.events).toContainEqual(
      expect.objectContaining({ kind: 'ownershipResolutions', count: 1 }),
    );

    workspace.writeSolution([workspace.active, workspace.leaf]);
    const reentered = workspace.runCache();
    expect(cacheCount(reentered, 'ownershipResolutions')).toBe(2);
    expect(reentered.graph.manifest).toEqual(cold.graph.manifest);
  });
});

function frameworkBindingFixture(checker: 'astro' | 'svelte-check') {
  const workspace = fixture();
  const packages: [string, string][] =
    checker === 'astro'
      ? [
          ['astro', 'astro'],
          ['@astrojs/check', '@astrojs/check'],
        ]
      : [
          ['svelte', 'svelte-v4-min'],
          ['svelte-check', 'svelte-check-v4-min'],
          ['svelte2tsx', 'svelte2tsx'],
        ];
  const dependencies: [string, string][] = [
    ['typescript', 'typescript'],
    ...packages,
  ];
  for (const [name, installed] of dependencies) {
    const installedPackage = new URL(
      `../../node_modules/${installed}`,
      import.meta.url,
    );
    const target = workspace.file('node_modules', name);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(
      realpathSync.native(fileURLToPath(installedPackage)),
      target,
      'junction',
    );
  }
  if (checker === 'astro') {
    const versions = Object.fromEntries(
      dependencies.map(([name]) => {
        const manifest = workspace.readJson<{ version: string }>(
          `node_modules/${name}/package.json`,
        );
        return [name, manifest.version] as const;
      }),
    );
    workspace.writeJson('package.json', {
      name: 'fixture',
      private: true,
      type: 'commonjs',
      packageManager: 'npm@11.6.1',
      devDependencies: versions,
    });
  }
  const compilerOptions = {
    composite: true,
    declaration: true,
    noLib: true,
    types: [],
    module: 'ESNext',
    moduleResolution: 'Bundler',
  };
  const imports =
    'import { value } from "../../provider/src/value.js"; import { local } from "./local.js";';
  workspace.writeSolution(['./provider', './consumer']);
  workspace.writeFiles({
    'limina.config.mjs': `export default {regions:{source:{include:["provider/src/**/*","consumer/src/**/*"]},checkers:{tsc:{include:["provider/tsconfig.json"]},"${checker}":{include:["consumer/tsconfig.json"]}}}};`,
    'provider/tsconfig.json': JSON.stringify({
      compilerOptions,
      files: ['src/value.ts'],
    }),
    'consumer/tsconfig.json': JSON.stringify({
      compilerOptions,
      include: ['src/**/*'],
    }),
    'provider/src/value.ts': 'export const value = 1;',
    'consumer/src/local.ts': 'export const local = 1;',
    ...(checker === 'astro'
      ? {
          'consumer/src/App.astro': `---\n${imports}\n---\n<p>{value + local}</p>`,
        }
      : {
          'consumer/src/App.svelte': `<script lang="ts">${imports}</script><p>{value + local}</p>`,
        }),
  });
  return workspace;
}

describe('framework graph binding', () => {
  it('recomputes live source authority before restoring facts across a TypeScript to Svelte change', () => {
    const workspace = frameworkBindingFixture('svelte-check');
    workspace.write(
      'limina.config.mjs',
      'export default {regions:{source:{include:["provider/src/**/*","consumer/src/**/*"]}}};',
    );
    const setInclude = (include: string[]) =>
      workspace.updateJson('consumer/tsconfig.json', (current) => {
        current.include = include;
      });
    const authority = () =>
      workspace.readSnapshot().sourceConfigs[
        workspace.file('consumer/tsconfig.json')
      ]?.authority;
    const authorityDecisions = (result: ProfiledGraphRunResult) =>
      result.profile.decisions.filter(
        ({ layer }) => layer === 'source-config-authority',
      );
    const authorityChangedRejection = expect.objectContaining({
      stage: 'admission',
      outcome: 'rejected',
      causes: [{ code: 'semantic-authority-changed' }],
    });

    setInclude(['src/**/*.ts']);
    const cold = workspace.profileGraph();
    expect(authority()).toMatchObject({
      family: 'typescript',
      provider: 'native-typescript',
    });
    expect(cacheCount(cold, 'semanticPrograms')).toBeGreaterThan(0);
    setInclude(['src/**/*.ts', 'src/**/*.svelte']);
    const changed = workspace.profileGraph();
    expect(authority()).toMatchObject({ family: 'svelte', provider: 'svelte' });
    expect(authorityDecisions(changed)).toContainEqual(
      authorityChangedRejection,
    );
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    const warm = workspace.profileGraph();
    expect(authority()).toMatchObject({ family: 'svelte', provider: 'svelte' });
    expect(authorityDecisions(warm)).not.toContainEqual(
      authorityChangedRejection,
    );
    expectRestoredFacts(warm);
  });

  it('recomputes framework scheduling when the materialized manifest is corrupted', () => {
    const workspace = frameworkBindingFixture('svelte-check');
    const initial = workspace.runCache({ materialize: true });
    const manifest = workspace.file('.limina', 'manifest.json');
    const initialManifest = readFileSync(manifest);
    expect(initial.graph.edges).toContainEqual(
      expect.objectContaining({
        kind: 'framework-schedule',
        fromConfigPath: workspace.file('consumer/tsconfig.json'),
        toConfigPath: workspace.file('provider/tsconfig.json'),
        importedSpecifier: '../../provider/src/value.js',
      }),
    );
    const edited = structuredClone(initial.graph.manifest);
    const schedule = edited.dependencyEdges.find(
      (edge) => edge.kind === 'framework-schedule',
    );
    expect(schedule).toBeDefined();
    schedule!.importedSpecifier = './incorrect-dependency.js';
    writeFileSync(manifest, JSON.stringify(edited));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = workspace.runCache({ materialize: true });
      expectRestoredFacts(result);
      expect(graphMeaning(result.graph)).toEqual(graphMeaning(initial.graph));
      expect(readFileSync(manifest)).toEqual(initialManifest);
    }
  });

  it('exports from a fresh process after Astro graph checking observes another compiler boundary', () => {
    const workspace = frameworkBindingFixture('astro');
    const prepared = workspace.runCache({ materialize: true, check: true });
    expect(prepared.isPassed).toBe(true);
    const storePath = workspace.store().path;
    const original = readFileSync(storePath);
    const exportGraph = (analysisCache: boolean | 'read-only') =>
      workspace.execute(`
const config=await loadConfig({configPath:${JSON.stringify(workspace.config.configPath)}});
const preflight=new LiminaPreflightManager({config,analysisCache:${JSON.stringify(analysisCache)}});
try { console.log(JSON.stringify(await runGraphExportImpl(config, { preflight, view: 'all' }))); }
finally { preflight.dispose(); }
`);
    expect(exportGraph('read-only')).toEqual(exportGraph(false));
    expect(readFileSync(storePath)).toEqual(original);
  });
});
