import { readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { parseAnalysisSnapshot } from '../core/analysis-cache/snapshot-schema';
import { projectNativeReferenceFacts } from '../core/project-dependencies/native-reference-facts';
import { createBoundedTypeScriptSemanticContext } from '../core/typescript-semantic';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import {
  cacheCount,
  cleanupFullCacheRoots,
  cleanupFullCacheRunner,
  declarationCandidateGenerationEvent,
  declarationGovernanceCompilerOptions,
  defaultFixtureFiles,
  expectNoSemanticProgramsBuilt,
  expectRestoredFacts,
  expectWarmRestored,
  expectZeroSemanticProgramsEvent,
  fixture,
  fixtureCache,
  type GraphRunResult,
  prepareFullCacheRunner,
  readFixtureSnapshot,
} from './helpers/full-analysis-cache';
import { graphMeaning } from './helpers/native-meaning';

const moduleRequire = createRequire(import.meta.url);

beforeAll(async () => {
  await prepareFullCacheRunner('full-cache-declarations');
});

afterAll(() => {
  cleanupFullCacheRunner();
});

afterEach(() => {
  cleanupFullCacheRoots();
});

describe('persistent analysis facts policy and declarations', () => {
  it('rejects invalid configuration before adopting or replacing a warm snapshot', () => {
    const workspace = fixture();
    workspace.runCache();
    const warm = workspace.runCache();
    expectRestoredFacts(warm);
    const expectStoreUnchanged = workspace.captureStore();
    const validConfig = readFileSync(
      workspace.file('limina.config.mjs'),
      'utf8',
    );
    workspace.write(
      'limina.config.mjs',
      'export default {regions:{checkers:{tsc:{include:["tsconfig.json"]}}},experimental:true};',
    );
    const rejected = workspace.execute<{ error?: string }>(
      'try { console.log(JSON.stringify(await runCache())); } catch (error) { console.log(JSON.stringify({error: String(error)})); }',
    );
    expect(rejected.error).toContain('unknown Limina config field');
    expectStoreUnchanged();

    workspace.write('limina.config.mjs', validConfig);
    const recovered = expectWarmRestored(workspace, warm.graph);
    expectZeroSemanticProgramsEvent(recovered);
    expectStoreUnchanged();
  });

  it('restores read-only models but cannot publish newly analyzed source inputs', () => {
    const workspace = fixture();
    workspace.runCache();
    const expectStoreUnchanged = workspace.captureStore();
    expectRestoredFacts(workspace.runCache({ cache: 'read-only' }));
    workspace.write('src/a.ts', 'export const changed = true;');
    const changed = workspace.runCache({ cache: 'read-only' });
    expect(cacheCount(changed, 'semanticPrograms')).toBeGreaterThan(0);
    expect(changed.events.some((event) => event.kind === 'write')).toBe(false);
    expectStoreUnchanged();
  });

  it.each(
    ([true, 'read-only'] as const).flatMap((mode) =>
      [true, false].map((enumerable) => ({ mode, enumerable })),
    ),
  )(
    'honors cache: false (enumerable: $enumerable) over caller $mode and force without reading or changing a snapshot',
    ({ mode, enumerable }) => {
      const workspace = fixture();
      const seed = workspace.runCache();
      expectRestoredFacts(workspace.runCache());
      const expectStoreUnchanged = workspace.captureStore();
      workspace.write(
        'limina.config.mjs',
        `export default Object.defineProperty({regions: {checkers:{tsc:{include:["tsconfig.json"]}}}}, 'cache', {value:false,enumerable:${enumerable}});`,
      );
      for (const isForced of [false, true]) {
        const result = workspace.runCache({ cache: mode, force: isForced });
        expect(graphMeaning(result.graph)).toEqual(graphMeaning(seed.graph));
        expect(
          result.events.some((event) => event.name === 'analysis-cache'),
        ).toBe(false);
        expect(result.events).toContainEqual(
          expect.objectContaining({ name: 'bounded-program-create' }),
        );
        expectStoreUnchanged();
      }
    },
  );

  it('projects a restored request-bearing root and its cyclic support declarations once', async () => {
    const workspace = fixture();
    workspace.writeFiles({
      'src/empty.ts': 'export {};',
      'src/a.ts': "export type { V } from '../support/first.js';",
      'support/first.d.ts': "export type { V } from './second.js';",
      'support/second.d.ts': "import './first.js'; export type V = number;",
    });
    const project = workspace.project();
    const store = workspace.store({
      identity: 'fixture',
      configVersion: 'fixture-config',
    });
    const cache = fixtureCache();
    const live = createBoundedTypeScriptSemanticContext(project, {
      analysisCache: cache,
    });
    const projection = {
      fileNames: project.fileNames,
      compilerOptions: project.options,
      extensions: [],
    };
    const source = workspace.file('src/a.ts');
    const liveFacts = projectNativeReferenceFacts(live, projection)!;
    const liveRequest = live.getNativeFileRequests!(source)[0]!;
    liveRequest.record.specifier = './changed.js';
    liveRequest.record.locator.occurrence = -1;
    expect(liveFacts.dependencies[0]?.importRecord).toMatchObject({
      specifier: '../support/first.js',
      locator: { occurrence: 0 },
    });
    expect(live.getNativeFileRequests!(source)[0]?.record).toEqual(
      liveFacts.dependencies[0]?.importRecord,
    );
    live.dispose();
    await store.publish(cache);
    const persisted = readFixtureSnapshot(store.path);
    const restored = fixtureCache(persisted).restoreContext(project)!;
    const importers = vi.spyOn(restored, 'getNativeFileRequests');
    const legacyRecords = vi.spyOn(restored, 'getImportRecords');
    const legacyFacts = vi.spyOn(restored, 'getDependencyFact');
    const facts = projectNativeReferenceFacts(restored, projection)!;
    expect(facts).toEqual(liveFacts);
    expect(facts.dependencies.map((row) => row.importRecord.specifier)).toEqual(
      ['../support/first.js', './second.js', './first.js'],
    );
    expect(importers.mock.calls.map(([calledFile]) => calledFile)).toEqual([
      workspace.file('src/a.ts'),
      workspace.file('support/first.d.ts'),
      workspace.file('support/second.d.ts'),
    ]);
    expect(legacyRecords).not.toHaveBeenCalled();
    expect(legacyFacts).not.toHaveBeenCalled();
    expect(
      facts.ownershipInputs.map((row) => row.importRecord.filePath),
    ).toEqual([workspace.file('src/a.ts')]);
    expect(facts.referenceInputs).toEqual([]);

    const replayed = restored.getNativeFileRequests!(source)[0]!;
    replayed.record.locator.occurrence = -1;
    expect(restored.getNativeFileRequests!(source)[0]?.record).toEqual(
      facts.dependencies[0]?.importRecord,
    );
  });

  it('recomputes graph and materializes deleted artifacts from a clean facts snapshot', () => {
    const workspace = fixture();
    workspace.updateJson<{ compilerOptions: Record<string, unknown> }>(
      'tsconfig.json',
      (current) => {
        current.compilerOptions.types = ['./env'];
        current.compilerOptions.typeRoots = ['./types'];
      },
    );
    workspace.writeFiles({
      'env.d.ts': 'export interface Competing {}',
      'types/env/index.d.ts': 'export interface Selected {}',
    });
    const first = workspace.profileGraph({ materialize: true });
    for (const kind of [
      'semanticPrograms',
      'resolverCalls',
      'syntaxFactBuilds',
    ])
      expect(cacheCount(first, kind)).toBeGreaterThan(0);
    const manifest = workspace.file('.limina/manifest.json');
    const expectedManifest = readFileSync(manifest);
    const dts = workspace.file(
      first.graph.manifest.checkers.tsc!.sourceToDts['tsconfig.json']!,
    );
    const expectedDeclarations = readFileSync(dts);
    const expectStoreUnchanged = workspace.captureStore();
    const encoded = workspace.readSnapshot();
    const persisted = parseAnalysisSnapshot(encoded, encoded.header.identity);
    expect(persisted).toBeDefined();
    expect(Object.values(persisted!.contexts)).toEqual(
      expect.arrayContaining([expect.objectContaining({ complete: true })]),
    );
    rmSync(workspace.file('.limina/tsconfig'), { recursive: true });
    rmSync(manifest);
    const next = workspace.profileGraph({ materialize: true });
    expect(graphMeaning(next.graph)).toEqual(graphMeaning(first.graph));
    expect(readFileSync(manifest)).toEqual(expectedManifest);
    expect(readFileSync(dts)).toEqual(expectedDeclarations);
    expect(cacheCount(next, 'nativeReferenceFactProjections')).toBeGreaterThan(
      0,
    );
    expect(cacheCount(next, 'graphAdapterCollections')).toBe(0);
    const sourceProject = next.profile.projects.find(
      ({ path: projectPath }) => projectPath === 'tsconfig.json',
    );
    expect(sourceProject).toBeDefined();
    const firstSourceProject = first.profile.projects.find(
      ({ path: projectPath }) => projectPath === 'tsconfig.json',
    );
    expect(first.profile.work).toContainEqual(
      expect.objectContaining({
        op: 'source-config.live-parse',
        scope: ['project', firstSourceProject?.id],
        end: 'performed',
      }),
    );
    const sourceRead = next.profile.work.find(
      ({ op, scope }) =>
        op === 'source-config.authorized-read' &&
        scope[1] === sourceProject?.id,
    );
    expect(sourceRead).toBeDefined();
    expect(next.profile.decisions).toContainEqual(
      expect.objectContaining({
        work: sourceRead?.id,
        layer: 'resolved-config-projection',
        stage: 'adoption',
        outcome: 'adopted',
        origin: 'prior-disk',
        subject: 'tsconfig.json',
      }),
    );
    expect(next.profile.work).not.toContainEqual(
      expect.objectContaining({ op: 'source-config.live-parse' }),
    );
    const referenceMetrics = next.profile.metrics.filter(
      ({ key, unit }) =>
        unit === 'calls' && key.startsWith('graph.reference-facts.'),
    );
    const callMetric = (key: string, value: number) => ({
      key,
      scope: ['project', sourceProject?.id],
      value,
      kind: 'counter',
      unit: 'calls',
    });
    expect(referenceMetrics).toEqual([
      callMetric('graph.reference-facts.native.projection-attempts', 1),
      callMetric('graph.reference-facts.native.projections', 1),
      callMetric('graph.reference-facts.native.memo-hits', 2),
    ]);
    expect(next.profile.metrics).toContainEqual({
      key: 'graph.reference-facts.native.projection-elapsed-sum',
      scope: ['project', sourceProject?.id],
      value: expect.any(Number),
      kind: 'counter',
      unit: 'us',
    });
    expect(cacheCount(next, 'graphBuilds')).toBe(1);
    expect(cacheCount(next, 'ownershipResolutions')).toBe(1);
    expect(cacheCount(next, 'resolvedConfigProjectionHits')).toBeGreaterThan(0);
    expect(cacheCount(next, 'resolverCalls')).toBe(0);
    expect(cacheCount(next, 'syntaxFactBuilds')).toBe(0);
    expectRestoredFacts(next);
    expectZeroSemanticProgramsEvent(next);
    expectStoreUnchanged();
  });

  it('cold-starts forced analysis, publishes its result and restores it on the next normal run', () => {
    const workspace = fixture();
    const storePath = workspace.store().path;
    const seed = workspace.runCache();
    const before = readFileSync(storePath);
    const forced = workspace.runCache({ force: true });
    expect(graphMeaning(forced.graph)).toEqual(graphMeaning(seed.graph));
    expect(cacheCount(forced, 'restoredContexts')).toBe(0);
    expect(cacheCount(forced, 'semanticPrograms')).toBeGreaterThan(0);
    expect(forced.events).toContainEqual(
      expect.objectContaining({ kind: 'write' }),
    );
    const refreshed = readFileSync(storePath);
    expect(refreshed).not.toEqual(before);
    const restored = expectWarmRestored(workspace, forced.graph);
    expectZeroSemanticProgramsEvent(restored);
    expect(readFileSync(storePath)).toEqual(refreshed);
  });

  it('reuses updated analysis facts across a provider refresh before publication', () => {
    const workspace = fixture();
    workspace.runCache();
    workspace.write('src/a.ts', 'export const changed = 1;');
    const result = workspace.runCache({ refresh: true, deferPublish: true });
    expectRestoredFacts(result);
    expect(cacheCount(result, 'graphBuilds')).toBe(2);
    expect(result.graph.ownershipPlan.dependencyFacts).toEqual([]);
  });

  it('reuses validated analysis from the forced invocation after a provider refresh', () => {
    const workspace = fixture();
    const result = workspace.runCache({ force: true, refresh: true });
    const programs = result.events
      .filter((event) => event.kind === 'semanticPrograms')
      .map((event) => event.count);
    expect(programs[0]).toBeGreaterThan(0);
    expect(programs[1]).toBe(programs[0]);
    expectRestoredFacts(result);
  });
});

it('keeps the replacement live context usable when an older equal-context instance is disposed', () => {
  const workspace = fixture();
  const cache = fixtureCache();
  const old = createBoundedTypeScriptSemanticContext(workspace.project(), {
    analysisCache: cache,
  });
  const current = createBoundedTypeScriptSemanticContext(workspace.project(), {
    analysisCache: cache,
  });
  old.dispose();
  const records = current.getImportRecords(workspace.file('src/a.ts'));
  expect(records.length).toBeGreaterThan(0);
  const facts = records.map((record) => current.getDependencyFact(record));
  current.dispose();
  const restoredFact = cache
    .restoreContext(workspace.project())
    ?.getDependencyFact(records[0]!);
  expect(restoredFact).toEqual(facts[0]);
});

it.each(['relative', 'package-import'])(
  'publishes the first materialized candidate and restores %s through a provider refresh without rewriting it',
  async (route) => {
    const workspace = fixture();
    if (route === 'package-import') {
      workspace.updateJson('package.json', (manifest) => {
        manifest.imports = { '#value': './src/value.d.ts' };
      });
      workspace.write(
        'src/a.ts',
        "import type { V } from '#value'; export type T = V;",
      );
    }
    workspace.runCache({ materialize: true });
    const expectStoreUnchanged = workspace.captureStore();
    workspace.runCache({ materialize: true });
    expectStoreUnchanged();
  },
);

function createDeclarationPairFixture(
  options: {
    extraReferences?: string[];
    aCompilerOptions?: Record<string, unknown>;
  } = {},
) {
  const workspace = fixture();
  const a = {
    compilerOptions: {
      ...declarationGovernanceCompilerOptions,
      ...options.aCompilerOptions,
    },
    files: ['src/a.ts'],
  };
  const b = {
    compilerOptions: declarationGovernanceCompilerOptions,
    files: ['src/value.d.ts'],
  };
  workspace.writeSolution([
    './tsconfig.a.json',
    './tsconfig.b.json',
    ...(options.extraReferences ?? []),
  ]);
  workspace.writeJson('tsconfig.a.json', a);
  workspace.writeJson('tsconfig.b.json', b);
  return { workspace, a, b };
}

// These cases start up to five Node runners plus candidate Checker processes.
it.each(['Coverage', 'explicit choice'] as const)(
  'revokes a cached declaration context when %s changes',
  (change) => {
    const { workspace, a, b } = createDeclarationPairFixture({
      ...(change === 'explicit choice' && {
        extraReferences: ['./tsconfig.b2.json'],
      }),
    });
    const writeChoice = (config: string) =>
      workspace.writeJson('tsconfig.a.json', {
        ...a,
        liminaOptions: {
          declarationContexts: [{ file: './src/value.d.ts', config }],
        },
      });
    if (change === 'explicit choice') {
      workspace.writeJson('tsconfig.b2.json', b);
      writeChoice('./tsconfig.b.json');
    }
    const first = workspace.runCache();
    expectWarmRestored(workspace, first.graph);
    if (change === 'Coverage') {
      workspace.writeJson('tsconfig.b2.json', b);
      workspace.writeSolution([
        './tsconfig.a.json',
        './tsconfig.b.json',
        './tsconfig.b2.json',
      ]);
      const stopped = workspace.execute<{ error: string }>(
        'try { await runCache(); console.log(JSON.stringify({error:"not refused"})); } catch(error) { console.log(JSON.stringify({error:error.message})); }',
      );
      expect(stopped.error).toContain('Choose a declaration context');
      return;
    }
    writeChoice('./tsconfig.b2.json');
    const selected = workspace.runCache();
    expect(
      selected.graph.edges.map((edge) => [
        edge.fromConfigPath,
        edge.toConfigPath,
      ]),
    ).toEqual([
      [workspace.file('tsconfig.a.json'), workspace.file('tsconfig.b2.json')],
      [workspace.file('tsconfig.b.json'), workspace.file('tsconfig.b2.json')],
    ]);
    expectWarmRestored(workspace, selected.graph);
  },
);

it('revalidates declaration candidates and revokes the last independent types reference', () => {
  const { workspace, a } = createDeclarationPairFixture({
    aCompilerOptions: {
      noResolve: true,
      noUncheckedSideEffectImports: false,
      types: ['./src/value'],
    },
  });
  workspace.write('src/a.ts', 'import "./value.js"; export const value = 1;');
  const first = workspace.runCache();
  expect(first.graph.edges.map((edge) => edge.toConfigPath)).toEqual([
    workspace.file('tsconfig.b.json'),
  ]);
  expect(first.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(first.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  const warm = expectWarmRestored(workspace, first.graph);
  expect(warm.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(warm.events).not.toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create' }),
  );
  expect(cacheCount(warm, 'semanticPrograms')).toBe(0);
  workspace.write('src/a.ts', 'export const value = 1;');
  expect(workspace.runCache().graph.edges).toEqual(first.graph.edges);
  a.compilerOptions.types = [];
  workspace.writeJson('tsconfig.a.json', a);
  const removed = workspace.runCache();
  expect(removed.graph.edges).toEqual([]);
  expectWarmRestored(workspace, removed.graph);
});

it('persists ambient declaration-candidate observations across runs and invalidates on ambient edits', () => {
  const { workspace } = createDeclarationPairFixture();
  workspace.write(
    'src/value.d.ts',
    'declare module "virtual:ambient-test" { export const flag: boolean; }\nexport const value: number;\n',
  );
  const first = workspace.runCache();
  expect(first.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(first.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  const warm = expectWarmRestored(workspace, first.graph);
  expect(warm.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(warm.events).not.toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create' }),
  );
  expect(cacheCount(warm, 'semanticPrograms')).toBe(0);

  workspace.write(
    'src/value.d.ts',
    'declare module "virtual:ambient-test" { export const flag: string; }\nexport const value: number;\n',
  );
  const edited = workspace.runCache();
  expect(edited.events).toContainEqual(declarationCandidateGenerationEvent);
  expect(edited.events).toContainEqual(
    expect.objectContaining({ name: 'bounded-program-create', count: 1 }),
  );
  expectWarmRestored(workspace, edited.graph);
});

it.each(['skipLibCheck', 'noCheck'] as const)(
  'rebuilds and restores an external declaration owner after enabling %s',
  (option) => {
    const { workspace, b } = createDeclarationPairFixture();
    const first = workspace.runCache();
    expectRestoredFacts(workspace.runCache());
    workspace.writeJson('tsconfig.b.json', {
      ...b,
      compilerOptions: {
        ...declarationGovernanceCompilerOptions,
        [option]: true,
      },
    });
    const updated = workspace.runCache();
    expect(cacheCount(updated, 'semanticPrograms')).toBeGreaterThan(0);
    expect(updated.events).toContainEqual(declarationCandidateGenerationEvent);
    expect(updated.graph.edges).toEqual(first.graph.edges);
    const restored = expectWarmRestored(workspace, updated.graph);
    expect(restored.events).toContainEqual(declarationCandidateGenerationEvent);
  },
);

it.each(['analysis-v29', 'canonical-membership', 'host-policy'] as const)(
  'cold-rebuilds declaration evidence after %s and restores the new publication',
  (corruption) => {
    const workspace = fixture();
    const cold = workspace.runCache();
    const storePath = workspace.store().path;
    const snapshot = readStoredAnalysisSnapshot(storePath);
    let changed = 0;
    const corrupt = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      const entry = value as Record<string, unknown>;
      if (corruption === 'canonical-membership' && entry.match === 'lexical') {
        entry.match = 'canonical';
        changed++;
      }
      if (
        corruption === 'host-policy' &&
        typeof entry.hostContract === 'string'
      ) {
        entry.hostContract = 'foreign-case-policy';
        changed++;
      }
      for (const child of Object.values(entry)) corrupt(child);
    };
    if (corruption === 'analysis-v29') {
      snapshot.header.implementation = 'checker-declaration-supplements-v29';
      changed++;
    } else corrupt(snapshot.contexts);
    expect(changed).toBeGreaterThan(0);
    writeStoredAnalysisSnapshot(storePath, snapshot);
    const rebuilt = workspace.runCache();
    expect(graphMeaning(rebuilt.graph)).toEqual(graphMeaning(cold.graph));
    expect(
      rebuilt.events.some(
        (event) => event.kind === 'semanticPrograms' && event.count! > 0,
      ),
    ).toBe(true);
    const warm = workspace.runCache();
    expectRestoredFacts(warm);
    expectNoSemanticProgramsBuilt(warm);
  },
);

it('recomputes logical declaration membership after alias retargeting across fresh processes', () => {
  const workspace = fixture();
  workspace.writeFiles({
    'limina.config.mjs':
      'export default {regions:{checkers:{tsc:{include:["tsconfig.json","b/tsconfig.json"]}}}};',
    'b/tsconfig.json': JSON.stringify({
      compilerOptions: {
        composite: true,
        ...declarationGovernanceCompilerOptions,
      },
      files: ['../alias/value.d.ts'],
    }),
    'other/value.d.ts': 'export interface V { value: number }',
  });
  symlinkSync(workspace.file('src'), workspace.file('alias'), 'junction');
  const cold = workspace.runCache();
  expectRestoredFacts(workspace.runCache());
  rmSync(workspace.file('alias'), { recursive: true });
  symlinkSync(workspace.file('other'), workspace.file('alias'), 'junction');
  const changed = workspace.runCache();
  expect(
    changed.events.some(
      (event) => event.kind === 'semanticPrograms' && event.count! > 0,
    ),
  ).toBe(true);
  expect(changed.graph.edges).toEqual(cold.graph.edges);
  const decisions = (result: GraphRunResult) =>
    result.graph.ownershipPlan.declarationContexts!.map((decision) => ({
      file: decision.file.lexicalPath,
      selection: decision.selection,
      members: decision.coverage.members.map((member) => member.configId),
    }));
  expect(decisions(changed)).toEqual(decisions(cold));
  expectRestoredFacts(workspace.runCache());
});

it.skipIf(ts.sys.useCaseSensitiveFileNames)(
  'caches and restores a consumer project with a case-variant root import across fresh processes',
  () => {
    const workspace = fixture();
    workspace.writeFiles({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          forceConsistentCasingInFileNames: false,
          ...declarationGovernanceCompilerOptions,
          outDir: 'dist',
        },
        files: ['src/index.ts', 'src/Foo.ts'],
      }),
      'src/Foo.ts': 'export const value = 1;',
      'src/index.ts':
        'import { value } from "./foo.js"; export const result = value;',
    });
    const cold = workspace.runCache();
    expect(cold.graph.edges).toEqual([]);
    const warm = expectWarmRestored(workspace, cold.graph);
    expect(cacheCount(warm, 'semanticPrograms')).toBe(0);
  },
);

it('reassesses a missing Native import without creating a Program after warm adoption', () => {
  const workspace = fixture();
  workspace.write(
    'limina.config.mjs',
    'export default {regions:{checkers:{auto:{}}}};',
  );
  rmSync(workspace.file('src/value.d.ts'));
  workspace.write(
    'src/a.ts',
    "export const value = 1; export type { Missing } from './missing.js';",
  );
  const oxc = pathToFileURL(moduleRequire.resolve('oxc-resolver')).href;
  const script = `
import { ResolverFactory } from ${JSON.stringify(oxc)};
const original = ResolverFactory.prototype.resolveFileSync;
let freshLookups = 0;
ResolverFactory.prototype.resolveFileSync = function (...args) {
  if (args[1] === './missing.js') freshLookups++;
  return original.apply(this, args);
};
const { profile, ...result } = await profileGraph();
const programs = profile.work.filter(row =>
  row.op === 'native-program-create' && ['performed', 'computed'].includes(row.end),
).length;
console.log(JSON.stringify({ ...result, programs, freshLookups }));`;
  const run = () =>
    workspace.execute<
      GraphRunResult & { programs: number; freshLookups: number }
    >(script);
  const cold = run();
  expect(cold.programs).toBeGreaterThan(0);
  expect(cold.freshLookups).toBeGreaterThan(0);
  const warm = run();
  expectRestoredFacts(warm);
  expect(warm.programs).toBe(0);
  expect(warm.freshLookups).toBeGreaterThan(0);
  expect(graphMeaning(warm.graph)).toEqual(graphMeaning(cold.graph));
});

it('restores unaffected sibling projects and runs incremental observation when a peer adds or deletes a governed file', () => {
  const workspace = fixture({
    'package-lock.json': defaultFixtureFiles['package-lock.json'],
  });
  workspace.writeFiles({
    'limina.config.mjs':
      "export default {regions:{source:{include:['packages/*/src/**/*.ts']},checkers:{tsc:{include:['packages/*/tsconfig.json']}}}};",
    'package.json': JSON.stringify({
      name: 'workspace',
      private: true,
      workspaces: ['packages/*'],
    }),
    'packages/a/src/keep.ts': 'export const keep = 1;',
    'packages/a/src/unused.ts': 'export const unused = 1;',
    'packages/b/src/b.ts': 'export const b = 1;',
  });
  for (const name of ['a', 'b']) {
    workspace.writeJson(`packages/${name}/package.json`, {
      name: `@test/${name}`,
      private: true,
    });
    workspace.writeJson(`packages/${name}/tsconfig.json`, {
      compilerOptions: {
        composite: true,
        declaration: true,
        ...declarationGovernanceCompilerOptions,
        outDir: 'dist',
      },
      include: ['src'],
    });
  }

  const seed = workspace.runCache();
  expect(cacheCount(seed, 'semanticPrograms')).toBe(2);
  const expectIncrementalStep = (expectedRestoredImporters: number) => {
    const result = workspace.runCache();
    expect(graphMeaning(result.graph)).toEqual(
      graphMeaning(workspace.runCache({ cache: false }).graph),
    );
    expect(cacheCount(result, 'semanticPrograms')).toBe(1);
    expect(cacheCount(result, 'restoredContexts')).toBe(1);
    expect(cacheCount(result, 'partialContexts')).toBe(1);
    expect(cacheCount(result, 'restoredImporters')).toBe(
      expectedRestoredImporters,
    );
  };

  // Add a governed file in packages/a without touching any tsconfig.json.
  workspace.write('packages/a/src/added.ts', 'export const added = 1;');
  expectIncrementalStep(2);

  // Delete an unreferenced governed file in packages/a without touching any tsconfig.json.
  rmSync(workspace.file('packages/a/src/unused.ts'));
  expectIncrementalStep(1);

  // Next unchanged run restores both packages with 0 Programs.
  const settled = workspace.runCache();
  expectRestoredFacts(settled);
  expect(cacheCount(settled, 'semanticPrograms')).toBe(0);
});
