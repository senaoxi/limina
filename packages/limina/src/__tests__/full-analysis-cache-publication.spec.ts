import {
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { occurrenceKey } from '../core/analysis-cache/semantic-state';
import type { NativeCompilationObligation } from '../domain/analysis/native-obligation';
import {
  readStoredAnalysisSnapshot,
  writeStoredAnalysisSnapshot,
} from './helpers/analysis-snapshot';
import {
  cacheCount,
  cleanupFullCacheRoots,
  cleanupFullCacheRunner,
  expectNoSemanticProgramsBuilt,
  expectRestoredFacts,
  expectWarmRestored,
  expectZeroSemanticProgramsEvent,
  fixture,
  prepareFullCacheRunner,
} from './helpers/full-analysis-cache';
import { graphMeaning } from './helpers/native-meaning';
import { toPortableRelativePath } from './helpers/path';

beforeAll(async () => {
  await prepareFullCacheRunner('full-cache-publication');
});

afterAll(() => {
  cleanupFullCacheRunner();
});

afterEach(() => {
  cleanupFullCacheRoots();
});

describe('persistent analysis facts and publication', () => {
  it('binds the live producer receipt separately from ordinary analysis facts', () => {
    const workspace = fixture();
    workspace.writeFiles({
      'src/a.ts': 'export const value = 1;',
      'src/globals.d.ts': [
        'Array<T>',
        'Boolean',
        'CallableFunction',
        'Function',
        'IArguments',
        'NewableFunction',
        'Number',
        'Object',
        'RegExp',
        'String',
      ]
        .map((name) => `interface ${name} {}`)
        .join('\n'),
    });
    const result = workspace.execute<{
      declared: number;
      ordinaryContexts: number;
      boundReceipt: boolean;
    }>(`
const config = await loadConfig({ configPath: ${JSON.stringify(workspace.config.configPath)} });
const builder = new LiminaPreflightManager({ config });
const seed = new LiminaPreflightManager({ config, analysisCache: true });
try {
  const {receipt} = await ensureBuilt({config, preflight:builder, cwd:${JSON.stringify(workspace.root)}, runner:createDefaultRunner({stdio:'ignore'})});
  await builder.prepareConsumerPhase(receipt);
  await seed.ensureGeneratedArtifactsMaterialized();
  await seed.publishAnalysisCache();
  const events=[];
  const ordinary = new LiminaPreflightManager({config, analysisCache:true, metrics:{record:event=>events.push(event)}});
  const consumer = new LiminaPreflightManager({config, analysisCache:true});
  try {
    await consumer.prepareConsumerPhase(receipt);
    await ordinary.ensureGeneratedGraph();
    await ordinary.publishAnalysisCache();
    const {graph} = await consumer.ensureGeneratedArtifactsMaterialized();
    console.log(JSON.stringify({
      declared: receipt.declarations.length,
      ordinaryContexts: events.find(event=>event.kind==='restoredContexts')?.count,
      boundReceipt: graph.producerBuildReceipt === receipt,
    }));
  }finally{ordinary.dispose();consumer.dispose();}
}finally{seed.dispose();builder.dispose();}
`);
    expect(result).toEqual({
      declared: 1,
      ordinaryContexts: expect.any(Number),
      boundReceipt: true,
    });
    expect(result.ordinaryContexts).toBeGreaterThan(0);
  });

  it.each([
    'changed options',
    'rebound extends',
    'new installation directory',
  ] as const)(
    'reuses the snapshot and rebuilds the affected authorities after %s',
    (change) => {
      const workspace = fixture();
      const preset = 'node_modules/fixture-preset/tsconfig.json';
      const base = '{"compilerOptions":{"strict":false}}';
      workspace.updateJson<{ include: string[] }>('tsconfig.json', (root) => {
        root.include.push('src/**/*.astro', 'src/**/*.svelte');
      });
      workspace.writeFiles({
        'limina.config.mjs': 'export default {};',
        'src/a.ts': 'export const independent = 1;',
        [preset]: base,
        'provider/tsconfig.json': JSON.stringify({
          extends: 'fixture-preset/tsconfig.json',
          compilerOptions: { noLib: true, types: [], module: 'NodeNext' },
          include: ['*.ts'],
        }),
        'provider/value.ts': 'export const provider = 1;',
        'provider/index.ts': "export {provider} from './value.js';",
      });
      if (change === 'rebound extends') {
        // Keep the installation fixed while TypeScript selects a nearer preset.
        const installed = workspace.file(
          'node_modules/fixture-host/node_modules',
        );
        mkdirSync(installed, { recursive: true });
        symlinkSync(
          installed,
          workspace.file('provider/node_modules'),
          'junction',
        );
      }
      const cold = workspace.runCache();
      expect(cold.events).toContainEqual(
        expect.objectContaining({ kind: 'ownershipResolutions', count: 2 }),
      );
      if (change === 'changed options') {
        workspace.write(preset, '{"compilerOptions":{"strict":true}}');
      } else {
        const ancestorTime = statSync(workspace.file(preset)).mtime;
        const localPreset = `provider/${preset}`;
        workspace.write(localPreset, base);
        utimesSync(workspace.file(localPreset), ancestorTime, ancestorTime);
      }
      const changed = workspace.runCache();
      expect(cacheCount(changed, 'ownershipResolutions')).toBe(2);
      expect(cacheCount(changed, 'read-block')).toBeGreaterThan(0);
      expect(cacheCount(changed, 'resolverCalls')).toBeGreaterThan(0);
      const clean = workspace.runCache({ cache: false });
      expect(changed.ambiguities).toEqual([
        {
          sourceConfigPath: workspace.file('tsconfig.json'),
          checkers: ['astro', 'svelte-check'],
        },
      ]);
      expect(changed.ambiguities).toEqual(clean.ambiguities);
      expect(graphMeaning(changed.graph)).toEqual(graphMeaning(clean.graph));
    },
  );

  it.each([
    'missing-source',
    'missing-empty-source',
    'missing-occurrences',
    'orphan-fact',
    'duplicate-occurrence',
    'shifted-range',
    'wrong-kind',
    'missing-source-and-member',
    'missing-loaded-source',
    'missing-inventory',
    'foreign-proof-request',
    'foreign-proof-context',
    'orphan-obligation-request',
    'missing-obligations',
    'foreign-obligation-target',
  ] as const)(
    'recollects %s from the real store and publishes a complete JSDoc graph for the next process',
    (corruption) => {
      const workspace = fixture();
      workspace.writeFiles({
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            composite: true,
            declaration: true,
            noLib: true,
            types: [],
            module: 'NodeNext',
            outDir: 'dist',
          },
          files: ['src/a.js', 'src/value.d.ts', 'src/empty.ts'],
        }),
        'src/a.js': '/** @type {import("./value.js").V} */\nexport let value;',
        'src/empty.ts': 'export const independent = 1;',
      });
      const cold = workspace.runCache({ check: true });
      expectWarmRestored(workspace, cold.graph, { check: true });
      const storePath = workspace.store().path;
      const snapshot = readStoredAnalysisSnapshot(storePath);
      expect(cold.graph.ownershipPlan.dependencyFacts).toHaveLength(1);
      expect(cold.graph.ownershipPlan.dependencyFacts[0]?.importRecord).toEqual(
        expect.objectContaining({ specifier: './value.js' }),
      );
      const compilerEvidence = () =>
        Object.values(snapshot.contexts).map((context) => ({
          inventory: context.native?.inventory,
          requests: context.native?.snapshot.requests,
          resolutions: context.native?.snapshot.resolutions,
          coverage: context.native?.snapshot.coverageIndexes,
        }));
      const retainedEvidence = structuredClone(compilerEvidence());
      const corruptProofs = (value: unknown): void => {
        if (typeof value !== 'object' || value === null) return;
        const entry = value as Record<string, unknown>;
        if (corruption === 'missing-obligations') {
          if (Array.isArray(entry.obligations)) entry.obligations = [];
          if ('obligation' in entry) entry.obligation = null;
          if ('referenceRequirement' in entry)
            entry.referenceRequirement = null;
        }
        if ('existence' in entry && 'requestIds' in entry) {
          const obligation = entry as unknown as NativeCompilationObligation;
          if (obligation.existence.state !== 'unknown') {
            switch (corruption) {
              case 'foreign-proof-request': {
                Object.assign(obligation.existence.proof, {
                  evidenceId: 'unbound-request',
                });
                break;
              }
              case 'foreign-proof-context': {
                Object.assign(obligation.existence.proof, {
                  contextId: 'unbound-context',
                });
                break;
              }
              case 'orphan-obligation-request': {
                Object.assign(obligation, { requestIds: ['unbound-request'] });
                break;
              }
              case 'foreign-obligation-target': {
                const targetConfigId = workspace.file('foreign/tsconfig.json');
                Object.assign(obligation, { targetConfigId });
                if ('mapping' in obligation.structure)
                  Object.assign(obligation.structure.mapping, {
                    targetConfigId,
                  });
                break;
              }
            }
          }
        }
        for (const child of Object.values(entry)) corruptProofs(child);
      };
      if (corruption.includes('obligation') || corruption.includes('proof')) {
        // Corrupt every retained copy consistently, then publish through the
        // real checksummed envelope. Copy equality cannot validate provenance.
        corruptProofs(snapshot.contexts);
        corruptProofs(snapshot.importers);
      }
      const corruptContext = (
        contextId: string,
        context: (typeof snapshot.contexts)[string],
      ): void => {
        const id = context.sources[workspace.file('src/a.js')];
        if (id == null) return;
        const importer = snapshot.importers[id];
        expect(importer.occurrences).toHaveLength(1);
        switch (corruption) {
          case 'missing-source': {
            delete context.sources[workspace.file('src/a.js')];
            return;
          }
          case 'missing-empty-source': {
            delete context.sources[workspace.file('src/empty.ts')];
            return;
          }
          case 'missing-occurrences': {
            importer.occurrences = [];
            importer.facts = {};
            return;
          }
          case 'orphan-fact': {
            importer.facts.orphan = structuredClone(
              Object.values(importer.facts)[0]!,
            );
            return;
          }
          case 'shifted-range':
          case 'wrong-kind': {
            const occurrence = importer.occurrences[0]!;
            const key = occurrenceKey(occurrence);
            const fact = importer.facts[key];
            delete importer.facts[key];
            if (corruption === 'shifted-range') {
              occurrence.locator.sourceStart += 100_000;
              occurrence.locator.sourceEnd += 100_000;
            } else occurrence.kind = 'export';
            importer.facts[occurrenceKey(occurrence)] = fact;
            return;
          }
          case 'missing-source-and-member':
          case 'missing-loaded-source': {
            const target = workspace.file('src/value.d.ts');
            expect(context.sources[target]).toBeTruthy();
            expect(context.native!.snapshot.resolutions).toContainEqual(
              expect.objectContaining({
                compilerLoad: 'loaded',
                target: expect.objectContaining({ lexicalPath: target }),
              }),
            );
            delete context.sources[target];
            snapshot.projects[contextId].members = snapshot.projects[
              contextId
            ].members.filter((member) => member !== target);
            if (corruption === 'missing-loaded-source') {
              context.native!.inventory = {
                ...context.native!.inventory,
                members: context.native!.inventory.members.filter(
                  (member) => member !== target,
                ),
              };
            }
            return;
          }
          case 'missing-inventory': {
            Reflect.deleteProperty(context.native!, 'inventory');
            return;
          }
          case 'foreign-proof-request':
          case 'foreign-proof-context':
          case 'orphan-obligation-request':
          case 'missing-obligations':
          case 'foreign-obligation-target': {
            return;
          }
          default: {
            importer.occurrences.push(
              structuredClone(importer.occurrences[0]!),
            );
          }
        }
      };
      for (const [contextId, context] of Object.entries(snapshot.contexts))
        corruptContext(contextId, context);
      if (
        corruption === 'missing-obligations' ||
        corruption === 'foreign-obligation-target'
      )
        expect(compilerEvidence()).toEqual(retainedEvidence);
      writeStoredAnalysisSnapshot(storePath, snapshot);
      const rebuilt = workspace.runCache({ check: true });
      expect(rebuilt.events).toContainEqual(
        expect.objectContaining({
          kind: 'semanticPrograms',
          count: expect.any(Number),
        }),
      );
      const rebuiltPrograms = rebuilt.events
        .filter((event) => event.kind === 'semanticPrograms')
        .reduce((sum, event) => sum + (event.count ?? 0), 0);
      expect(rebuiltPrograms).toBeGreaterThan(0);
      expect(
        rebuilt.events.some(
          (event) => event.kind === 'restoredContexts' && event.count! > 0,
        ),
      ).toBe(false);
      expect(graphMeaning(rebuilt.graph)).toEqual(graphMeaning(cold.graph));
      const repaired = readStoredAnalysisSnapshot(storePath);
      expect(rebuilt.graph.ownershipPlan.dependencyFacts).toHaveLength(1);
      expect(rebuilt.isPassed).toBe(true);
      expect(repaired.header.revision).not.toBe(snapshot.header.revision);
      const recovered = expectWarmRestored(workspace, rebuilt.graph, {
        check: true,
      });
      expectNoSemanticProgramsBuilt(recovered);
      expect(readStoredAnalysisSnapshot(storePath)).toEqual(repaired);
    },
  );

  it.each(['missing', 'extra', 'redirected'] as const)(
    'reconstructs %s generated declaration references from current policy',
    (corruption) => {
      const workspace = fixture();
      workspace.updateJson('tsconfig.json', (root) => {
        root.liminaOptions = {
          implicitRefs: [
            { path: './provider/tsconfig.json', reason: 'runtime input' },
          ],
        };
      });
      workspace.writeFiles({
        'provider/tsconfig.json': JSON.stringify({
          compilerOptions: { noLib: true, types: [], module: 'NodeNext' },
          files: ['index.ts'],
        }),
        'provider/index.ts': 'export const provider = 1;',
        'limina.config.mjs':
          'export default {regions:{checkers:{tsc:{include:["tsconfig.json", "provider/tsconfig.json"]}}}};',
      });

      const cold = workspace.runCache({ materialize: true });
      const dts = cold.graph.manifest.checkers.tsc!.sourceToDts;
      const declaration = workspace.file(dts['tsconfig.json']!);
      const bytes = readFileSync(declaration, 'utf8');
      const config = JSON.parse(bytes);
      const providerRelative = toPortableRelativePath(
        path.dirname(declaration),
        workspace.file(dts['provider/tsconfig.json']!),
      );
      expect(config.references).toEqual([{ path: `./${providerRelative}` }]);
      const foreign = { path: './foreign.dts.json' };
      if (corruption === 'extra') config.references.push(foreign);
      else config.references = corruption === 'missing' ? [] : [foreign];
      writeFileSync(declaration, JSON.stringify(config));

      const repaired = workspace.runCache({ materialize: true });
      expectRestoredFacts(repaired);
      expect(cacheCount(repaired, 'semanticPrograms')).toBe(0);
      expect(graphMeaning(repaired.graph)).toEqual(graphMeaning(cold.graph));
      expect(readFileSync(declaration, 'utf8')).toBe(bytes);
    },
  );

  function oracleSupportFixture() {
    const workspace = fixture();
    workspace.writeFiles({
      'limina.config.mjs':
        'export default {regions:{checkers:{tsc:{include:["tsconfig.json","b/tsconfig.json"]}}}};',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          allowJs: true,
          checkJs: true,
          maxNodeModuleJsDepth: 2,
        },
        files: ['src/a.ts', 'src/value.d.ts'],
      }),
      'b/tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          declaration: true,
          noLib: true,
          types: [],
        },
        files: ['index.ts'],
      }),
      'b/index.ts': 'export interface Value {n:number}',
    });
    const addOracleSupport = () =>
      workspace.writeFiles({
        'src/value.d.ts': 'import "compat";export interface V {}',
        'node_modules/compat/package.json': JSON.stringify({
          name: 'compat',
          version: '1.0.0',
          main: 'index.js',
        }),
        'node_modules/compat/index.js':
          'function use(require){return require("./nested");}export {};',
        'node_modules/compat/nested.d.ts':
          'import type {Value} from "../../b/index";export declare const value:Value;',
      });
    return { ...workspace, addOracleSupport };
  }

  it('physically stops a non-root implementation while the full Oracle loads its support', () => {
    const workspace = oracleSupportFixture();
    workspace.runCache();
    expectRestoredFacts(workspace.runCache());
    workspace.addOracleSupport();
    const compatibility = workspace.runCache();
    expect(compatibility.graph.edges).toEqual([]);
    const original = workspace.project();
    const compilerProgram = ts.createProgram({
      rootNames: [...original.fileNames],
      options: original.options,
    });
    expect(
      compilerProgram.getSourceFile(
        workspace.file('node_modules/compat/nested.d.ts'),
      ),
    ).toBeDefined();
    expect(cacheCount(compatibility, 'semanticPrograms')).toBeGreaterThan(0);
  });

  it('restores the non-root boundary and recognizes a later direct reference', () => {
    const workspace = oracleSupportFixture();
    workspace.addOracleSupport();
    const compatibility = workspace.runCache();
    expect(compatibility.graph.edges).toEqual([]);
    const restored = expectWarmRestored(workspace, compatibility.graph);
    expectZeroSemanticProgramsEvent(restored);
    workspace.write(
      'src/value.d.ts',
      'import type {Value} from "../b/index";export interface V extends Value {}',
    );
    const recovered = workspace.runCache();
    expect(recovered.graph.edges.map((edge) => edge.toConfigPath)).toEqual([
      workspace.file('b/tsconfig.json'),
    ]);
    expect(cacheCount(recovered, 'semanticPrograms')).toBeGreaterThan(0);
  });
});
